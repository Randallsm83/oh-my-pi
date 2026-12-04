/**
 * Persistent state of the daemon: one sqlite database (WAL) under the daemon
 * dir. Rows are written on unit state transitions only, never per output
 * chunk. Launch environments (often the whole client env) are stored once per
 * distinct content in `envs` and referenced by hash.
 *
 * Launch environments and the state of modules that cross a re-exec carry
 * credentials (a session's API keys, an MCP server's resolved configuration),
 * so both are written sealed with AES-256-GCM. The key exists only in the
 * daemon's memory and reaches the image a re-exec starts through
 * `DAEMON_SEAL_KEY_ENV`. A daemon started any other way, and an offline
 * reader, cannot open them.
 *
 * Uses `node:crypto`: the store is synchronous and WebCrypto is not.
 */
import { Database } from "bun:sqlite";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { logger } from "@oh-my-pi/pi-utils";
import {
	type DaemonCompletionEvent,
	type ProcSpec,
	scopeKey,
	type UnitPolicy,
	type UnitScope,
	type UnitSnapshot,
} from "./protocol";

const SCHEMA_VERSION = 2;
const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** Daemon-owned fds a `survive: "exec"` unit needs after an in-place re-exec. */
export type StoredChildFds =
	| { kind: "pipe"; stdin: number; stdout: number; stderr: number }
	| { kind: "pty"; master: number };

/** Completion bookkeeping of a unit's owner. */
export interface StoredCompletionState {
	capable: boolean;
	subscriptionId?: string;
}

/** One unit as persisted. */
export interface StoredUnit {
	id: string;
	kind: string;
	scope: UnitScope;
	key: string;
	label: string;
	policy: UnitPolicy;
	proc?: ProcSpec;
	/**
	 * The launch environment could not be opened: a daemon that is gone sealed
	 * it. `proc.env` is empty, and the unit must not be launched from it.
	 */
	envUnavailable?: boolean;
	snapshot: UnitSnapshot;
	pid?: number;
	/** `Process.startTime()` of `pid`; guards re-adoption against pid reuse. */
	pidStartedAt?: number;
	childFds?: StoredChildFds;
	/** `ModuleUnit.snapshot()` captured before a re-exec. */
	moduleState?: unknown;
	/** Bytes of the unit log already read (detached units). */
	outputOffset: number;
	owner?: string;
	completion: StoredCompletionState;
	pendingCompletions: DaemonCompletionEvent[];
}

interface UnitRow {
	id: string;
	kind: string;
	scope: string;
	key: string;
	label: string;
	policy: string;
	proc: string | null;
	env_hash: string | null;
	snapshot: string;
	pid: number | null;
	pid_started_at: number | null;
	child_fds: string | null;
	module_state: string | null;
	output_offset: number;
	owner: string | null;
	completion: string;
	pending_completions: string;
}

interface EnvRow {
	hash: string;
	env: string;
}

/**
 * Seal every value these columns hold in the clear and return how many there
 * were. A version 1 store has them, and so does any store a daemon image
 * without sealing has written to since. A JSON string is sealed already.
 */
function sealPlaintextRows(db: Database, key: Buffer): number {
	const envs = db.query<EnvRow, []>(`SELECT hash, env FROM envs WHERE env NOT LIKE '"%'`).all();
	const setEnv = db.query("UPDATE envs SET env = ? WHERE hash = ?");
	for (const row of envs) setEnv.run(seal(row.env, key), row.hash);
	const states = db
		.query<{ id: string; module_state: string }, []>(
			`SELECT id, module_state FROM units
				WHERE module_state NOT LIKE '"%' AND json_extract(policy, '$.survive') IS NOT 'detached'`,
		)
		.all();
	const setState = db.query("UPDATE units SET module_state = ? WHERE id = ?");
	for (const row of states) setState.run(seal(row.module_state, key), row.id);
	return envs.length + states.length;
}

/** Rewrite the file without its freed pages and empty the write-ahead log. False when a reader or the disk prevents it. */
function compact(db: Database): boolean {
	try {
		db.run("VACUUM");
		const checkpoint = db.query<{ busy: number }, []>("PRAGMA wal_checkpoint(TRUNCATE)").get();
		if (!checkpoint?.busy) return true;
		logger.warn("Daemon store is being read; its write-ahead log still holds the pages just replaced");
	} catch (error) {
		logger.warn("Daemon store could not be compacted", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
	return false;
}

function migrate(db: Database, key: Buffer): void {
	const version = db.query<{ user_version: number }, []>("PRAGMA user_version").get()?.user_version ?? 0;
	let plaintext = 0;
	db.transaction(() => {
		if (version >= 1) plaintext = sealPlaintextRows(db, key);
		if (version < 1) {
			db.run(`CREATE TABLE IF NOT EXISTS envs (hash TEXT PRIMARY KEY, env TEXT NOT NULL)`);
			db.run(`CREATE TABLE IF NOT EXISTS units (
				id TEXT PRIMARY KEY,
				kind TEXT NOT NULL,
				scope TEXT NOT NULL,
				scope_key TEXT NOT NULL,
				key TEXT NOT NULL,
				label TEXT NOT NULL,
				policy TEXT NOT NULL,
				proc TEXT,
				env_hash TEXT REFERENCES envs(hash),
				snapshot TEXT NOT NULL,
				pid INTEGER,
				pid_started_at INTEGER,
				child_fds TEXT,
				module_state TEXT,
				output_offset INTEGER NOT NULL DEFAULT 0,
				owner TEXT,
				completion TEXT NOT NULL DEFAULT '{"capable":false}',
				pending_completions TEXT NOT NULL DEFAULT '[]',
				updated_at INTEGER NOT NULL
			)`);
			db.run(`CREATE INDEX IF NOT EXISTS units_identity ON units(kind, scope_key, key)`);
			db.run(`CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
		}
	})();
	// Sealing a row leaves its plaintext in the pages it occupied, and a version 1 store has more in
	// pages freed long before. Failing to clear them does not fail the open: the rows are sealed under
	// this image's key, so it serves from them, and a store left at version 1 is compacted by the next one.
	if ((version === 1 || plaintext > 0) && !compact(db)) db.run("PRAGMA user_version = 1");
	else if (version < SCHEMA_VERSION) db.run(`PRAGMA user_version = ${SCHEMA_VERSION}`);
}

function serializeEnv(env: Record<string, string>): string {
	const sorted: Record<string, string> = {};
	for (const name of Object.keys(env).sort()) sorted[name] = env[name];
	return JSON.stringify(sorted);
}

/** `text` sealed under `key`, as a JSON string: nothing else these columns hold is one. */
function seal(text: string, key: Buffer): string {
	const nonce = randomBytes(NONCE_BYTES);
	const cipher = createCipheriv("aes-256-gcm", key, nonce);
	const sealed = Buffer.concat([nonce, cipher.update(text, "utf8"), cipher.final(), cipher.getAuthTag()]);
	return JSON.stringify(sealed.toString("base64"));
}

/** The JSON value sealed into `text`, or undefined when `key` is not the one that sealed it. */
function unseal(text: string, key: Buffer | undefined): unknown {
	if (!key) return undefined;
	try {
		const sealed = Buffer.from(JSON.parse(text) as string, "base64");
		const decipher = createDecipheriv("aes-256-gcm", key, sealed.subarray(0, NONCE_BYTES));
		decipher.setAuthTag(sealed.subarray(sealed.length - TAG_BYTES));
		const body = sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES);
		return JSON.parse(Buffer.concat([decipher.update(body), decipher.final()]).toString("utf8"));
	} catch {
		// Sealed by a daemon that has exited; its key went with it.
		return undefined;
	}
}

function decodeRow(row: UnitRow, env: Record<string, string> | undefined, key: Buffer | undefined): StoredUnit {
	const procBase = row.proc === null ? undefined : (JSON.parse(row.proc) as Omit<ProcSpec, "env">);
	const policy = JSON.parse(row.policy) as UnitPolicy;
	let moduleState: unknown;
	if (row.module_state !== null) {
		// A detached module is re-adopted by a daemon without the key, so its state is never sealed.
		moduleState = policy.survive === "detached" ? JSON.parse(row.module_state) : unseal(row.module_state, key);
	}
	return {
		id: row.id,
		kind: row.kind,
		scope: JSON.parse(row.scope) as UnitScope,
		key: row.key,
		label: row.label,
		policy,
		proc: procBase ? { ...procBase, env: env ?? {} } : undefined,
		envUnavailable: procBase !== undefined && env === undefined,
		snapshot: JSON.parse(row.snapshot) as UnitSnapshot,
		pid: row.pid ?? undefined,
		pidStartedAt: row.pid_started_at ?? undefined,
		childFds: row.child_fds === null ? undefined : (JSON.parse(row.child_fds) as StoredChildFds),
		moduleState,
		outputOffset: row.output_offset,
		owner: row.owner ?? undefined,
		completion: JSON.parse(row.completion) as StoredCompletionState,
		pendingCompletions: JSON.parse(row.pending_completions) as DaemonCompletionEvent[],
	};
}

function readUnits(db: Database, key: Buffer | undefined): StoredUnit[] {
	const envs = new Map<string, Record<string, string>>();
	for (const row of db.query<EnvRow, []>("SELECT hash, env FROM envs").all()) {
		const env = unseal(row.env, key);
		if (env !== undefined) envs.set(row.hash, env as Record<string, string>);
	}
	const units: StoredUnit[] = [];
	for (const row of db.query<UnitRow, []>("SELECT * FROM units").all()) {
		try {
			units.push(decodeRow(row, row.env_hash === null ? undefined : envs.get(row.env_hash), key));
		} catch (error) {
			logger.warn("Skipping malformed daemon unit row", {
				id: row.id,
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
	return units;
}

/** Read/write handle on the daemon store; only the daemon process opens it writable. */
export class DaemonStore {
	/**
	 * The key sealed columns are written under, base64. A re-exec hands it to
	 * the next image, which passes it to {@link open}.
	 */
	readonly sealKey: string;
	readonly #path: string;
	readonly #key: Buffer;
	#db: Database;
	/** Last serialized row per unit; an unchanged row is not rewritten. */
	readonly #written = new Map<string, string>();

	private constructor(dbPath: string, db: Database, key: Buffer) {
		this.#path = dbPath;
		this.#db = db;
		this.#key = key;
		this.sealKey = key.toString("base64");
	}

	/** Open the store; without the `sealKey` of the image this one replaced, a fresh key is made. */
	static open(dbPath: string, sealKey?: string): DaemonStore {
		const key = sealKey === undefined ? randomBytes(KEY_BYTES) : Buffer.from(sealKey, "base64");
		// A short key opens nothing and fails every write, which the unit table only logs.
		if (key.length !== KEY_BYTES) throw new Error(`Daemon seal key must be ${KEY_BYTES} bytes`);
		return new DaemonStore(dbPath, DaemonStore.#openDatabase(dbPath, key), key);
	}

	static #openDatabase(dbPath: string, key: Buffer): Database {
		fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
		const db = new Database(dbPath, { create: true });
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA synchronous = NORMAL");
		db.run("PRAGMA busy_timeout = 2000");
		db.run("PRAGMA foreign_keys = ON");
		migrate(db, key);
		try {
			fs.chmodSync(dbPath, 0o600);
		} catch {
			// Best effort: the daemon dir is already 0700.
		}
		return db;
	}

	/** Open the database again after {@link close}, when a re-exec failed and this image keeps serving. */
	reopen(): void {
		this.#db = DaemonStore.#openDatabase(this.#path, this.#key);
	}

	/** Every persisted unit. */
	loadUnits(): StoredUnit[] {
		return readUnits(this.#db, this.#key);
	}

	/** Insert or update one unit; a no-op when nothing changed since the last write. */
	saveUnit(unit: StoredUnit): void {
		let hash: string | null = null;
		let proc: string | null = null;
		let envText: string | undefined;
		if (unit.proc) {
			const { env, ...rest } = unit.proc;
			proc = JSON.stringify(rest);
			if (!unit.envUnavailable) {
				envText = serializeEnv(env);
				// Keyed, so the file holds no digest of the plaintext either.
				hash = new Bun.CryptoHasher("sha256", this.#key).update(envText).digest("hex");
			}
		}
		const moduleState = unit.moduleState === undefined ? null : JSON.stringify(unit.moduleState);
		const values = {
			$id: unit.id,
			$kind: unit.kind,
			$scope: JSON.stringify(unit.scope),
			$scope_key: scopeKey(unit.scope),
			$key: unit.key,
			$label: unit.label,
			$policy: JSON.stringify(unit.policy),
			$proc: proc,
			$env_hash: hash,
			$snapshot: JSON.stringify(unit.snapshot),
			$pid: unit.pid ?? null,
			$pid_started_at: unit.pidStartedAt ?? null,
			$child_fds: unit.childFds === undefined ? null : JSON.stringify(unit.childFds),
			$module_state: moduleState,
			$output_offset: unit.outputOffset,
			$owner: unit.owner ?? null,
			$completion: JSON.stringify(unit.completion),
			$pending_completions: JSON.stringify(unit.pendingCompletions),
		};
		const serialized = JSON.stringify(values);
		if (this.#written.get(unit.id) === serialized) return;
		// Sealed after the comparison: two seals of one text differ.
		const sealedState =
			moduleState !== null && unit.policy.survive !== "detached" ? seal(moduleState, this.#key) : moduleState;
		this.#db.transaction(() => {
			if (hash !== null && envText !== undefined) {
				this.#db.query("INSERT OR IGNORE INTO envs (hash, env) VALUES (?, ?)").run(hash, seal(envText, this.#key));
			}
			this.#db
				.query(
					`INSERT INTO units (id, kind, scope, scope_key, key, label, policy, proc, env_hash, snapshot, pid,
						pid_started_at, child_fds, module_state, output_offset, owner, completion, pending_completions, updated_at)
					VALUES ($id, $kind, $scope, $scope_key, $key, $label, $policy, $proc, $env_hash, $snapshot, $pid,
						$pid_started_at, $child_fds, $module_state, $output_offset, $owner, $completion, $pending_completions, $updated_at)
					ON CONFLICT(id) DO UPDATE SET kind = excluded.kind, scope = excluded.scope, scope_key = excluded.scope_key,
						key = excluded.key, label = excluded.label, policy = excluded.policy, proc = excluded.proc,
						env_hash = excluded.env_hash, snapshot = excluded.snapshot, pid = excluded.pid,
						pid_started_at = excluded.pid_started_at, child_fds = excluded.child_fds,
						module_state = excluded.module_state, output_offset = excluded.output_offset, owner = excluded.owner,
						completion = excluded.completion, pending_completions = excluded.pending_completions,
						updated_at = excluded.updated_at`,
				)
				.run({ ...values, $module_state: sealedState, $updated_at: Date.now() });
			this.#collectEnvs();
		})();
		this.#written.set(unit.id, serialized);
	}

	deleteUnit(id: string): void {
		this.#db.transaction(() => {
			this.#db.query("DELETE FROM units WHERE id = ?").run(id);
			this.#collectEnvs();
		})();
		this.#written.delete(id);
	}

	getMeta(key: string): string | undefined {
		return this.#db.query<{ value: string }, [string]>("SELECT value FROM meta WHERE key = ?").get(key)?.value;
	}

	setMeta(key: string, value: string): void {
		this.#db
			.query("INSERT INTO meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
			.run(key, value);
	}

	/** Finalize every statement and release the connection's fds now; throws when SQLite cannot close it. */
	close(): void {
		this.#db.close(true);
	}

	#collectEnvs(): void {
		this.#db.run("DELETE FROM envs WHERE hash NOT IN (SELECT env_hash FROM units WHERE env_hash IS NOT NULL)");
	}
}

/**
 * Read the persisted units without opening the store for writing (offline `omp ps`). Empty when absent.
 * Sealed columns stay closed: no unit has its launch environment or module state.
 */
export function readStoredUnits(dbPath: string): StoredUnit[] {
	if (!fs.existsSync(dbPath)) return [];
	const db = new Database(dbPath, { readonly: true });
	try {
		return readUnits(db, undefined);
	} catch (error) {
		logger.debug("Daemon store is unreadable", { error: error instanceof Error ? error.message : String(error) });
		return [];
	} finally {
		db.close();
	}
}
