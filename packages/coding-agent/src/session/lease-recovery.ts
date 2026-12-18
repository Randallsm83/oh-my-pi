import * as fs from "node:fs";
import * as path from "node:path";
import { FileLock } from "@oh-my-pi/pi-natives";
import { isEnoent } from "@oh-my-pi/pi-utils";
import { moduleStateDir } from "../daemon/paths";
import { SESSION_LEASES_KIND } from "./move-control";

// Only digests reach disk, never the recovery credential, journal paths or owner metadata.
function digest(value: string): string {
	return new Bun.CryptoHasher("sha256").update(value).digest("hex");
}

function ownerLockPath(dir: string, owner: string): string {
	// The Windows pipe folds case after resolving the directory, but FileLock hashes the spelling verbatim.
	const file = `${owner}.lock`;
	return process.platform === "win32" ? path.resolve(dir, file).toLowerCase() : path.join(dir, file);
}

export function leaseOwnerPath(dir: string, secret: string): string {
	return ownerLockPath(dir, digest(secret));
}

const GRANT = /^([a-f0-9]{64})\.([a-f0-9]{64})\.([a-f0-9]{64})$/;

// Probe by acquisition, not enumeration: a missed live lock must never authorize a second writer.
function ownerAlive(dir: string, owner: string): boolean {
	const file = ownerLockPath(dir, owner);
	const lock = FileLock.tryAcquire(file);
	if (!lock.acquired) return true;
	lock.release();
	if (process.platform !== "win32") fs.rmSync(file, { force: true });
	return false;
}

/** A missing socket is not permission to start writing offline during a handoff. */
export function hasLeaseReservations(): boolean {
	try {
		const dir = moduleStateDir(SESSION_LEASES_KIND);
		return fs.readdirSync(dir).some(name => {
			const grant = GRANT.exec(name);
			return grant && ownerAlive(dir, grant[3]);
		});
	} catch (error) {
		if (isEnoent(error)) return false;
		throw error;
	}
}

/** The daemon publishes a marker before granting each key. The writer holds one lock across daemon lifetimes. */
export class LeaseReservations {
	readonly #dir: string;
	readonly #pending = new Map<string, string>();

	constructor(dir: string) {
		this.#dir = dir;
		for (const name of fs.readdirSync(dir)) {
			const grant = GRANT.exec(name);
			if (grant) this.#pending.set(grant[1], name);
		}
	}

	#remove(key: string, name: string): void {
		fs.rmSync(path.join(this.#dir, name), { force: true });
		this.#pending.delete(key);
	}

	get waiting(): boolean {
		for (const [key, name] of this.#pending) {
			if (ownerAlive(this.#dir, name.slice(-64))) return true;
			this.#remove(key, name);
		}
		return false;
	}

	has(key: string): boolean {
		if (!this.#pending.size) return false;
		const hash = digest(key);
		const name = this.#pending.get(hash);
		if (!name) return false;
		if (ownerAlive(this.#dir, name.slice(-64))) return true;
		this.#remove(hash, name);
		return false;
	}

	grant(key: string, profile: string, owner: string): void {
		const name = `${digest(key)}.${digest(profile)}.${owner}`;
		fs.writeFileSync(path.join(this.#dir, name), "", { flag: "wx", mode: 0o600 });
	}

	/** Neither key is ever absent, even if the daemon dies between the two renames. */
	transfer(key: string, publish: string, profile: string, from: string, to: string): void {
		if (from === to || !ownerAlive(this.#dir, to)) throw new Error("Invalid journal recovery owner");
		const suffix = digest(profile);
		const journal = path.join(this.#dir, `${digest(key)}.${suffix}.`);
		const writer = path.join(this.#dir, `${digest(publish)}.${suffix}.`);
		fs.renameSync(journal + from, journal + to);
		try {
			fs.renameSync(writer + from, writer + to);
		} catch (error) {
			fs.renameSync(journal + to, journal + from);
			throw error;
		}
	}

	release(key: string, profile: string, owner: string): void {
		const hash = digest(key);
		this.#remove(hash, `${hash}.${digest(profile)}.${owner}`);
	}

	disconnected(key: string, profile: string, owner: string): void {
		const hash = digest(key);
		this.#pending.set(hash, `${hash}.${digest(profile)}.${owner}`);
	}

	/** Validate the entire set before consuming any reservation. Unanswered grants were never used by the caller. */
	resume(secret: string, claims: ReadonlyMap<string, { profile: string }>): string {
		const owner = digest(secret);
		if (!ownerAlive(this.#dir, owner)) throw new Error("Session lease recovery owner is no longer live");
		const retained = new Set<string>();
		for (const [key, { profile }] of claims) {
			const hash = digest(key);
			if (this.#pending.get(hash) !== `${hash}.${digest(profile)}.${owner}`) {
				throw new Error(`Cannot recover session lease ${key}`);
			}
			retained.add(hash);
		}
		for (const [hash, name] of this.#pending) {
			if (!name.endsWith(owner)) continue;
			if (retained.has(hash)) this.#pending.delete(hash);
			else this.#remove(hash, name);
		}
		return owner;
	}
}
