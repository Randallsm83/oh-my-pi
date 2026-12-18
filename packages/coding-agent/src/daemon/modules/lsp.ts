/**
 * `lsp` daemon module: shared language-server processes.
 *
 * One unit is one language-server process, keyed by its server identity
 * (`muxServerKey`) plus an instance index, scoped to the project of its
 * canonical cwd. Compatible TypeScript clients can share a live instance;
 * other clients reserve an exclusive instance. Each client `open`s its
 * unit and `attach`es with the token from {@link LSP_ACQUIRE_METHOD}. Each
 * tunnel speaks Content-Length-framed LSP JSON-RPC; the unit remaps request
 * ids per session, answers `initialize` from cache for later sessions,
 * replays diagnostics/registrations/progress, closes a session's documents
 * when it detaches, and forwards watched-file changes it observes itself.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type } from "@oh-my-pi/omptype";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import { encodeMessageFrame, MessageFramer } from "../../jsonrpc/message-framing";
import {
	LSP_ACQUIRE_METHOD,
	LSP_MODULE_KIND,
	LSP_MODULE_VERSION,
	LSP_STARTUP_MAX_MS,
	LSP_UNRESERVE_METHOD,
	diffServerIdentity,
	type LspAcquireResult,
	type LspIdentitySplit,
	type LspServerParams,
	lspInstanceKey,
	MUX_DIAGNOSTIC_WAIT_METHOD,
	MUX_RESTART_METHOD,
	MUX_SERVER_EXIT_STDERR_BYTES,
	MUX_SERVER_EXITED_METHOD,
	type MuxServerExit,
	muxServerKey,
} from "../../lsp/mux/protocol";
import type { LspJsonRpcId, LspJsonRpcNotification, LspJsonRpcRequest, LspJsonRpcResponse } from "../../lsp/types";
import { EquivalentUriMap, uriToFile } from "../../lsp/uri";
import { advertisesWatchedFiles, WATCHED_FILES_METHOD, WatchedFilesForwarder } from "../../lsp/watched-files";
import type {
	DaemonModule,
	ManagedChild,
	ManagedChildState,
	ModuleClient,
	ModuleContext,
	ModuleTunnel,
	ModuleUnit,
} from "../module";
import { projectScope, scopeKey, type UnitPolicy, type UnitScope } from "../protocol";

/** Grace after the last lease before an unused, initialized server is stopped. */
const SERVER_LINGER_MS = 60 * 1_000;
const SHUTDOWN_BUDGET_MS = 2_000;
const KILL_GRACE_MS = 2_000;
/** How long a tunnel told its server exited may stay open to flush before the unit closes it. */
const EXITED_LINK_CLOSE_MS = 2_000;
/** How long an acquired instance key stays reserved for the attach that follows. */
const RESERVATION_MS = 30_000;
/** How long a cancelled command the server has not answered keeps other clients' commands waiting. */
const ABANDONED_COMMAND_MS = 5_000;

const LSP_POLICY: UnitPolicy = {
	hold: "leases",
	idleMs: SERVER_LINGER_MS,
	onIdle: "stop",
	restart: "no",
	survive: "exec",
};

type RpcMessage = LspJsonRpcRequest | LspJsonRpcResponse | LspJsonRpcNotification;

interface ForwardedRequest {
	session?: Session;
	originalId?: LspJsonRpcId;
	exclusive?: boolean;
	/** A command its sender cancelled: an edit it sends late has no owner. */
	abandoned?: boolean;
	initialize?: boolean;
	resolveInternal?: () => void;
}

interface ClientRequestPending {
	relay: boolean;
	serverId?: LspJsonRpcId;
}

interface Registration {
	id: string;
	[key: string]: unknown;
}

interface RegistrationBatch {
	registrations: Registration[];
}

const TypeScriptOptions = type({
	settings: "Record<string, unknown>",
	watchFiles: "boolean",
	"languageId?": "string",
});
const ServerParams = type({
	command: "string",
	args: "string[]",
	cwd: "string",
	"env?": "Record<string, string>",
	"initializationOptions?": "unknown",
	"typescript?": TypeScriptOptions,
});
const UnitParams = type({
	command: "string",
	args: "string[]",
	cwd: "string",
	"env?": "Record<string, string>",
	"initializationOptions?": "unknown",
	"typescript?": TypeScriptOptions,
	spawnEnv: "Record<string, string>",
});
const UnreserveParams = type({ scope: { kind: "'project'", dir: "string" }, key: "string", token: "string" });
/** Every validated params value keeps its undeclared keys: messages are forwarded and replayed as received. */
const DocumentParams = type({ textDocument: { uri: "string", version: "number" } });
const UriParams = type({ textDocument: { uri: "string" } });
const FullDocument = type({ uri: "string", version: "number", languageId: "string", text: "string" });
type FullDocument = typeof FullDocument.infer;
/** The server's copy of a TypeScript document; `fence` drops reports that may predate its open. */
type ProjectedDocument = FullDocument & { fence?: number };
type ClientMessage = LspJsonRpcRequest | LspJsonRpcNotification;
const DiagnosticsParams = type({ uri: "string" });
const ProgressParams = type({ token: "string | number", "value?": "Record<string, unknown>" });
type DiagnosticsParams = typeof DiagnosticsParams.infer;
type ProgressParams = typeof ProgressParams.infer;

/** Re-exec state of one unit, from {@link LspServerUnit.snapshot}. */
interface LspUnitState {
	child: ManagedChildState;
	slot: string;
	cwd: string;
	label: string;
	typescript?: boolean;
	/** Why this unit's identity is new in its scope; see {@link LspIdentitySplit}. */
	identitySplit?: LspIdentitySplit;
	initializeResult: unknown;
	initializeCached: boolean;
	initializedSent: boolean;
	registrations: RegistrationBatch[];
	diagnostics: DiagnosticsParams[];
	progress: ProgressParams[];
	/** Documents sessions left open; closed on restore since those sessions are gone. */
	documents: string[];
	/** Workspace folders sessions added; removed on restore. */
	workspaceFolders: unknown[];
	watchFiles: boolean;
	nextId: number;
	nextClientId: number;
	stderrTail: string;
	/** Base64 of server stdout bytes not yet framed. */
	pending: string;
}

interface Reservation {
	token: string;
	connectionId: string;
	timer: NodeJS.Timeout;
	/** Identity inputs of the acquire; reservations not yet opened count as live units of the scope. */
	inputs: LspServerParams;
	/** Handed to the unit `open` starts for this reservation. */
	identitySplit?: LspIdentitySplit;
}

/** Instance keys handed out by `acquire` and not yet attached, by {@link slotKey}. */
const reservations = new Map<string, Reservation>();

/**
 * Identity inputs of each live unit opened by this daemon process, by {@link slotKey}.
 * Memory only: `env` and initialization options can hold credentials, so they are
 * never persisted; units restored after a re-exec have no entry.
 */
const unitInputs = new Map<string, LspServerParams>();

/** The identity inputs of `params`, without anything else the client sent (`spawnEnv`). */
function identityInputs(params: LspServerParams): LspServerParams {
	return {
		command: params.command,
		args: params.args,
		cwd: params.cwd,
		env: params.env,
		initializationOptions: params.initializationOptions,
		typescript: params.typescript,
	};
}

/**
 * Diff `server`'s inputs against the scope's live and reserved units of the same
 * command; the closest one names the split.
 */
function findIdentitySplit(scope: UnitScope, server: LspServerParams): LspIdentitySplit | undefined {
	const prefix = `${scopeKey(scope)}\0`;
	let closest: LspIdentitySplit | undefined;
	const candidates: Array<[string, LspServerParams]> = [...unitInputs];
	for (const [slot, reservation] of reservations) {
		if (!unitInputs.has(slot)) candidates.push([slot, reservation.inputs]);
	}
	for (const [slot, inputs] of candidates) {
		if (!slot.startsWith(prefix) || inputs.command !== server.command) continue;
		const { fields, keys } = diffServerIdentity(inputs, server);
		if (fields.length === 0) continue;
		if (!closest || fields.length + keys.length < closest.fields.length + closest.keys.length) {
			closest = { differsFrom: slot.slice(prefix.length), fields, keys };
		}
	}
	return closest;
}

/** Acquires still resolving their cwd, by connection id; `disconnected` marks them gone so they reserve nothing. */
const pendingAcquires = new Map<string, Set<{ gone: boolean }>>();

function slotKey(scope: UnitScope, key: string): string {
	return `${scopeKey(scope)}\0${key}`;
}

function releaseReservation(slot: string, token?: string, connectionId?: string): void {
	const reservation = reservations.get(slot);
	if (!reservation || (token !== undefined && reservation.token !== token)) return;
	if (connectionId !== undefined && reservation.connectionId !== connectionId) return;
	clearTimeout(reservation.timer);
	reservations.delete(slot);
}

class Session {
	readonly tunnel: ModuleTunnel;
	readonly framer = new MessageFramer(Buffer.alloc(0));
	/** Full text is retained only for TypeScript, to restore a session's view between requests. */
	readonly documents = new EquivalentUriMap<FullDocument>();
	/** Workspace folders this session added; removed from the server when the session leaves. */
	readonly workspaceFolders = new Map<string, unknown>();
	readonly forwardedIds = new Map<LspJsonRpcId, LspJsonRpcId>();
	readonly pendingClientRequests = new Map<string, ClientRequestPending>();
	diagnosticWaits = 0;
	initialized = false;
	closed = false;
	lastActivity = Date.now();

	constructor(tunnel: ModuleTunnel) {
		this.tunnel = tunnel;
	}

	send(message: RpcMessage): void {
		if (!this.closed) this.tunnel.send(encodeMessageFrame(message));
	}
}

function hasMethod(message: RpcMessage): message is LspJsonRpcRequest | LspJsonRpcNotification {
	return "method" in message && typeof message.method === "string";
}

function hasRequestId(message: LspJsonRpcRequest | LspJsonRpcNotification): message is LspJsonRpcRequest {
	return "id" in message && (typeof message.id === "number" || typeof message.id === "string");
}

function rpcResult(id: LspJsonRpcId, result: unknown): LspJsonRpcResponse {
	return { jsonrpc: "2.0", id, result };
}

function rpcError(id: LspJsonRpcId, code: number, message: string): LspJsonRpcResponse {
	return { jsonrpc: "2.0", id, error: { code, message } };
}

function parseRpc(text: string): RpcMessage {
	const parsed: unknown = JSON.parse(text);
	if (!isRecord(parsed) || parsed.jsonrpc !== "2.0") throw new Error("invalid JSON-RPC message");
	return parsed as unknown as RpcMessage;
}

async function canonicalDir(dir: string): Promise<string> {
	const resolved = path.resolve(dir);
	try {
		return await fs.realpath(resolved);
	} catch {
		return resolved;
	}
}

interface LspServerUnitOptions {
	child: ManagedChild;
	slot: string;
	cwd: string;
	label: string;
	identitySplit?: LspIdentitySplit;
	typescript: boolean;
	restored?: LspUnitState;
}

/** One shared language-server process and the sessions attached to it. */
class LspServerUnit implements ModuleUnit {
	readonly label: string;
	readonly identitySplit?: LspIdentitySplit;
	readonly ready = Promise.resolve();
	readonly exited: Promise<{ exitCode?: number; reason?: string }>;
	readonly #child: ManagedChild;
	readonly #slot: string;
	/** The server's working directory; plain relative watch globs resolve against it. */
	readonly #cwd: string;
	readonly #sessions = new Set<Session>();
	readonly #typescript: boolean;
	#active?: Session;
	readonly #waiting = new Map<Session, ClientMessage[]>();
	/** TypeScript documents as the server holds them: the union of every session's view. */
	readonly #projected = new EquivalentUriMap<ProjectedDocument>();
	#retired = false;
	/** Current server versions; two clients can send different text with the same version. */
	readonly #documents = new Map<string, number>();
	readonly #diagnostics = new EquivalentUriMap<DiagnosticsParams>();
	#registrations: RegistrationBatch[] = [];
	readonly #progress = new Map<string | number, ProgressParams>();
	readonly #pending = new Map<LspJsonRpcId, ForwardedRequest>();
	readonly #initializeWaiters = new Map<Session, LspJsonRpcId>();
	readonly #framer: MessageFramer;
	#initializeResult: unknown = undefined;
	#initializeCached = false;
	#initializeInFlight = false;
	#initializedSent = false;
	#startupTimer?: NodeJS.Timeout;
	#nextId = 1;
	#nextClientId = 1;
	#stopping = false;
	#gone = false;
	#stopReason?: string;
	#stderrTail = "";
	/** Frame announcing the server's exit; set once it exited. */
	#exitFrame?: Buffer;
	/**
	 * Watches for the server's `workspace/didChangeWatchedFiles` registrations, for every
	 * attached session at once; created when the initialize asked the server to hand watching over.
	 */
	#watchedFiles?: WatchedFilesForwarder;

	constructor(options: LspServerUnitOptions) {
		this.#child = options.child;
		this.#slot = options.slot;
		this.#cwd = options.cwd;
		this.label = options.label;
		this.identitySplit = options.identitySplit;
		this.#typescript = options.typescript;
		const restored = options.restored;
		this.#framer = new MessageFramer(restored ? Buffer.from(restored.pending, "base64") : Buffer.alloc(0));
		if (restored) this.#restoreState(restored);
		this.#child.onStdout(chunk => this.#fromServerBytes(chunk));
		this.#child.onStderr(chunk => {
			this.#stderrTail = (this.#stderrTail + Buffer.from(chunk).toString("utf-8")).slice(
				-MUX_SERVER_EXIT_STDERR_BYTES,
			);
		});
		this.exited = this.#child.exited.then(
			exit => {
				const code = exit.exitCode ?? -1;
				this.#serverExited(code);
				return {
					exitCode: exit.exitCode,
					reason: this.#stopReason ?? (exit.signal !== undefined ? `signal ${exit.signal}` : undefined),
				};
			},
			error => {
				this.#serverExited(-1);
				return { reason: String(error) };
			},
		);
		if (!this.#initializedSent) this.#armStartupDeadline(this.#child.state().startedAt);
	}

	#armStartupDeadline(startedAt: number): void {
		this.#startupTimer = setTimeout(
			() => {
				const reason = `initialize timed out after ${LSP_STARTUP_MAX_MS}ms`;
				for (const [session, id] of this.#initializeWaiters) session.send(rpcError(id, -32000, reason));
				this.#initializeWaiters.clear();
				this.#stopReason ??= reason;
				this.#killServer();
			},
			Math.max(0, LSP_STARTUP_MAX_MS - (Date.now() - startedAt)),
		).unref();
	}

	/** Concurrent TypeScript tunnels can join even while the first client is initializing. */
	get available(): boolean {
		return (this.#typescript || this.#sessions.size === 0) && !this.#retired && !this.#stopping && !this.#gone;
	}

	pids(): number[] {
		return [this.#child.pid];
	}

	busy(reason?: "upgrade"): boolean {
		if (reason !== "upgrade") return this.#sessions.size > 0;
		if (!this.#initializedSent || this.#waiting.size > 0 || this.#retired) return true;
		// Count live clients' requests, not abandoned requests awaiting a cancellation response.
		for (const session of this.#sessions) {
			if (
				!session.initialized ||
				session.framer.hasPending ||
				session.diagnosticWaits > 0 ||
				session.forwardedIds.size > 0 ||
				session.pendingClientRequests.size > 0
			) {
				return true;
			}
		}
		return false;
	}

	attach(tunnel: ModuleTunnel, channel: string | undefined): void {
		releaseReservation(this.#slot, channel);
		const session = new Session(tunnel);
		if (this.#gone) {
			tunnel.start(
				() => {},
				() => {},
			);
			if (this.#exitFrame) tunnel.send(this.#exitFrame);
			tunnel.close();
			return;
		}
		this.#sessions.add(session);
		tunnel.start(
			chunk => this.#fromSessionBytes(session, chunk),
			() => this.#closeSession(session),
		);
	}

	async stop(reason: string): Promise<void> {
		this.#stopReason ??= reason;
		if (!this.#gone && !this.#stopping && this.#initializedSent) {
			this.#stopping = true;
			await this.#shutdownGracefully();
		}
		this.#killServer();
		const timer = setTimeout(() => {
			if (!this.#gone) this.#child.kill("SIGKILL");
		}, KILL_GRACE_MS);
		try {
			await this.exited;
		} finally {
			clearTimeout(timer);
		}
	}

	snapshot(): LspUnitState {
		const folders = new Map<string, unknown>();
		for (const session of this.#sessions) {
			for (const [uri, folder] of session.workspaceFolders) folders.set(uri, folder);
		}
		const workspaceFolders = [...folders.values()];
		return {
			child: this.#child.state(),
			slot: this.#slot,
			cwd: this.#cwd,
			label: this.label,
			typescript: this.#typescript,
			identitySplit: this.identitySplit,
			initializeResult: this.#initializeResult,
			initializeCached: this.#initializeCached,
			initializedSent: this.#initializedSent,
			registrations: this.#registrations,
			diagnostics: this.#typescript ? [] : [...this.#diagnostics.values()],
			progress: [...this.#progress.values()],
			documents: [...this.#documents.keys()],
			workspaceFolders,
			watchFiles: this.#watchedFiles !== undefined,
			nextId: this.#nextId,
			nextClientId: this.#nextClientId,
			stderrTail: this.#stderrTail,
			pending: this.#framer.remainder().toString("base64"),
		};
	}

	/** Adopt re-exec state; the sessions it belonged to are gone, so their documents and folders are released. */
	#restoreState(state: LspUnitState): void {
		this.#initializeResult = state.initializeResult;
		this.#initializeCached = state.initializeCached;
		this.#initializedSent = state.initializedSent;
		this.#registrations = state.registrations;
		for (const params of state.diagnostics) this.#diagnostics.set(params.uri, params);
		for (const params of state.progress) this.#progress.set(params.token, params);
		this.#nextId = state.nextId;
		this.#nextClientId = state.nextClientId;
		this.#stderrTail = state.stderrTail;
		if (state.watchFiles) {
			this.#watchedFiles = this.#createWatchedFiles();
			for (const batch of this.#registrations) {
				for (const registration of batch.registrations) {
					if (registration.method === WATCHED_FILES_METHOD) {
						void this.#watchedFiles.register(registration.id, registration.registerOptions);
					}
				}
			}
		}
		for (const uri of state.documents) {
			this.#writeServer({ jsonrpc: "2.0", method: "textDocument/didClose", params: { textDocument: { uri } } });
		}
		if (state.workspaceFolders.length > 0) {
			this.#writeServer({
				jsonrpc: "2.0",
				method: "workspace/didChangeWorkspaceFolders",
				params: { event: { added: [], removed: state.workspaceFolders } },
			});
		}
	}

	#muxId(): number {
		return this.#nextId++;
	}

	#clientId(): string {
		return `mux:${this.#nextClientId++}`;
	}

	#fromSessionBytes(session: Session, chunk: Uint8Array): void {
		try {
			session.framer.push(chunk);
			for (const text of session.framer.drain(header => {
				logger.warn("LSP client framing resync", { header: header.slice(0, 200) });
			})) {
				let message: RpcMessage;
				try {
					message = parseRpc(text);
				} catch (error) {
					logger.warn("LSP client sent malformed JSON", { error: String(error) });
					continue;
				}
				try {
					this.#fromSession(session, message);
				} catch (error) {
					logger.warn("LSP client message handling failed", { error: String(error) });
				}
			}
		} catch (error) {
			logger.warn("LSP client framing failed", { error: String(error) });
			session.tunnel.close();
			this.#closeSession(session);
		}
	}

	/** The server holds this session's text for the document. */
	#current(document: FullDocument): boolean {
		const projected = this.#projected.get(document.uri);
		return projected?.languageId === document.languageId && projected.text === document.text;
	}

	/** Another session relies on the server's present copy of `uri`. */
	#sharedDocument(session: Session, uri: string): boolean {
		for (const peer of this.#sessions) {
			const document = peer === session ? undefined : peer.documents.get(uri);
			if (document && this.#current(document)) return true;
		}
		return false;
	}

	#closeDocument(uri: string): void {
		const projected = this.#projected.get(uri);
		if (!projected) return;
		this.#projected.delete(uri);
		this.#documents.delete(projected.uri);
		this.#diagnostics.clear();
		this.#writeServer({
			jsonrpc: "2.0",
			method: "textDocument/didClose",
			params: { textDocument: { uri: projected.uri } },
		});
	}

	#openDocument(document: FullDocument): void {
		// typescript-language-server answers a close with an unversioned empty report. The
		// reply to this unknown request arrives after it, and before any report for the open.
		const fence = this.#muxId();
		this.#writeServer({ jsonrpc: "2.0", id: fence, method: "$/omp/viewBarrier", params: {} });
		// Use the same monotone counter as requests: it also survives a daemon re-exec.
		const version = this.#muxId();
		this.#documents.set(document.uri, version);
		this.#projected.set(document.uri, { ...document, version, fence });
		this.#diagnostics.clear();
		this.#writeServer({
			jsonrpc: "2.0",
			method: "textDocument/didOpen",
			params: { textDocument: { ...document, version } },
		});
	}

	/**
	 * Give the server this session's text for each of its documents. Documents only a peer
	 * holds stay open: tsserver unloads a project once none of its files is open, and
	 * reloading it on every switch between two sessions costs more than the shared process saves.
	 */
	#project(session: Session): void {
		this.#active = session;
		for (const document of session.documents.values()) {
			if (this.#current(document)) continue;
			// Reopen each document at once: a project with no open file is dropped at the next open.
			this.#closeDocument(document.uri);
			this.#openDocument(document);
		}
	}

	/**
	 * Dispatching `message` would replace text a peer's running request or diagnostics wait reads.
	 * `requesting`: a peer has a request in flight, which a same-text close and reopen could also disturb.
	 */
	#conflicts(session: Session, message: ClientMessage, requesting: boolean): boolean {
		for (const document of session.documents.values()) {
			if (this.#projected.has(document.uri) && !this.#current(document)) return true;
		}
		if (hasRequestId(message) || !isRecord(message.params)) return false;
		const { textDocument } = message.params;
		if (message.method === "textDocument/didOpen") {
			const document = FullDocument(textDocument);
			if (document instanceof type.errors) return false;
			if (!this.#projected.has(document.uri)) return false;
			// With no report to replay, the open closes and reopens the file: a running request could read it closed.
			return !this.#current(document) || (requesting && !this.#diagnostics.has(document.uri));
		}
		if (message.method !== "textDocument/didChange" || !isRecord(textDocument)) return false;
		return typeof textDocument.uri === "string" && this.#sharedDocument(session, textDocument.uri);
	}

	#canDispatch(session: Session, message: ClientMessage): boolean {
		// A command's workspace/applyEdit belongs to its sender. Once that sender cancelled, only
		// another command has to wait: its edits could not be told from the abandoned one's.
		for (const pending of this.#pending.values()) {
			if (!pending.exclusive || pending.session === session) continue;
			if (pending.session || message.method === "workspace/executeCommand") return false;
		}
		if (this.#sessions.size > 1) {
			let pinned = false;
			let requesting = false;
			for (const peer of this.#sessions) {
				if (peer === session) continue;
				for (const request of peer.pendingClientRequests.values()) if (request.relay) return false;
				if (peer.forwardedIds.size) requesting = true;
				// A waiter blocked on its own next edit must yield, or two simultaneous refreshes deadlock.
				if (peer.diagnosticWaits && !this.#waiting.has(peer)) pinned = true;
			}
			pinned ||= requesting;
			if (
				pinned &&
				(message.method === "workspace/executeCommand" || this.#conflicts(session, message, requesting))
			) {
				return false;
			}
		}
		this.#project(session);
		return true;
	}

	#drainWaiting(): void {
		for (const [session, messages] of this.#waiting) {
			let count = 0;
			while (count < messages.length && this.#canDispatch(session, messages[count])) {
				this.#dispatch(session, messages[count++]);
			}
			if (count === messages.length) this.#waiting.delete(session);
			else if (count) messages.splice(0, count);
		}
	}

	#fromSession(session: Session, message: RpcMessage): void {
		if (session.closed) return;
		session.lastActivity = Date.now();
		if (!hasMethod(message)) {
			this.#handleClientResponse(session, message);
			this.#drainWaiting();
			return;
		}
		if (this.#typescript) {
			// The end of a wait must never queue behind the document change it was waiting for.
			if (
				message.method === MUX_DIAGNOSTIC_WAIT_METHOD &&
				isRecord(message.params) &&
				message.params.active === false
			) {
				const queue = this.#waiting.get(session);
				const start = queue?.findLastIndex(item => item.method === MUX_DIAGNOSTIC_WAIT_METHOD);
				if (queue && start !== undefined && start >= 0) queue.splice(start, 1);
				else if (session.diagnosticWaits) session.diagnosticWaits--;
				this.#drainWaiting();
				return;
			}
			switch (message.method) {
				case "initialize":
				case "initialized":
				case "shutdown":
				case "exit":
				case MUX_RESTART_METHOD:
				case "$/cancelRequest":
				case "workspace/didChangeConfiguration":
					break;
				default: {
					const queue = this.#waiting.get(session);
					if (queue) {
						queue.push(message);
						return;
					}
					if (!this.#canDispatch(session, message)) {
						this.#waiting.set(session, [message]);
						this.#drainWaiting();
						return;
					}
				}
			}
		}
		this.#dispatch(session, message);
		this.#drainWaiting();
	}

	#dispatch(session: Session, message: ClientMessage): void {
		const request = hasRequestId(message);
		switch (message.method) {
			case MUX_DIAGNOSTIC_WAIT_METHOD:
				if (!request) {
					if (!isRecord(message.params)) return;
					if (message.params.active === true) session.diagnosticWaits++;
					else if (message.params.active === false && session.diagnosticWaits > 0) session.diagnosticWaits--;
					return;
				}
				break;
			case MUX_RESTART_METHOD:
				if (!request) {
					if (this.#sessions.size > 1) {
						this.#retired = true;
						this.#closeSession(session);
						session.tunnel.close();
						return;
					}
					this.#stopReason ??= "restart requested";
					this.#killServer();
					return;
				}
				break;
			case "initialize":
				if (request) {
					this.#initialize(session, message);
					return;
				}
				break;
			case "initialized":
				if (!request) {
					if (!this.#initializedSent) {
						this.#initializedSent = true;
						clearTimeout(this.#startupTimer);
						this.#writeServer(message);
					} else {
						this.#replayState(session);
					}
					session.initialized = true;
					return;
				}
				break;
			case "shutdown":
				// A session's shutdown leaves the process running for reuse.
				if (request) {
					session.send(rpcResult(message.id, null));
					return;
				}
				break;
			case "exit":
				if (!request) {
					session.tunnel.close();
					this.#closeSession(session);
					return;
				}
				break;
			case "textDocument/didOpen":
				if (!request) {
					const params = DocumentParams(message.params);
					if (params instanceof type.errors) return;
					if (this.#typescript) {
						const document = FullDocument(params.textDocument);
						if (document instanceof type.errors) return;
						session.documents.set(document.uri, document);
						const report = this.#current(document) ? this.#diagnostics.get(document.uri) : undefined;
						if (report) {
							this.#sendDiagnostics(session, document, report);
						} else {
							// Different text, or nothing to replay: the server reports a clean file only when it is opened.
							this.#closeDocument(document.uri);
							this.#openDocument(document);
						}
						return;
					}
					this.#documents.set(params.textDocument.uri, params.textDocument.version);
					this.#writeServer(message);
					return;
				}
				break;
			case "textDocument/didChange":
				if (!request && this.#typescript) {
					const params = DocumentParams(message.params);
					if (params instanceof type.errors || !isRecord(message.params)) return;
					const document = session.documents.get(params.textDocument.uri);
					const changes = message.params.contentChanges;
					// OMP sends a single full-text replacement, including for pending disk writes.
					const change = Array.isArray(changes) && changes.length === 1 ? changes[0] : undefined;
					const projected = document && this.#projected.get(document.uri);
					if (!projected || !isRecord(change) || typeof change.text !== "string" || change.range) return;
					document.version = params.textDocument.version;
					document.text = change.text;
					this.#diagnostics.clear();
					projected.text = change.text;
					projected.version = this.#muxId();
					this.#documents.set(projected.uri, projected.version);
					this.#writeServer({
						...message,
						params: { ...message.params, textDocument: { uri: projected.uri, version: projected.version } },
					});
					return;
				}
				break;
			case "textDocument/didClose":
				if (!request) {
					const params = UriParams(message.params);
					if (params instanceof type.errors) return;
					const { uri } = params.textDocument;
					if (!this.#typescript) {
						this.#documents.delete(uri);
						this.#writeServer(message);
						return;
					}
					session.documents.delete(uri);
					if (!this.#sharedDocument(session, uri)) this.#closeDocument(uri);
					return;
				}
				break;
			case "workspace/didChangeWorkspaceFolders":
				if (!request) {
					const event = this.#trackWorkspaceFolders(session, message);
					void this.#watchedFiles?.refresh();
					if (!this.#typescript) {
						this.#writeServer(message);
					} else if (event.added.length || event.removed.length) {
						this.#diagnostics.clear();
						this.#writeServer({ ...message, params: { event } });
					}
					return;
				}
				break;
			case WATCHED_FILES_METHOD:
				if (!request) {
					// A client reporting its own writes: the unit's watcher skips echoing them.
					this.#watchedFiles?.announced(message.params);
					this.#writeServer(message);
					if (this.#typescript) this.#diagnostics.clear();
					return;
				}
				break;
			case "$/cancelRequest":
				if (!request) {
					if (!isRecord(message.params)) return;
					const originalId = message.params.id;
					if (typeof originalId !== "string" && typeof originalId !== "number") return;
					const muxId = session.forwardedIds.get(originalId);
					if (muxId !== undefined) {
						session.forwardedIds.delete(originalId);
						this.#cancelRequest(muxId);
					} else {
						const queue = this.#waiting.get(session);
						const index = queue?.findIndex(item => hasRequestId(item) && item.id === originalId);
						if (queue && index !== undefined && index >= 0) queue.splice(index, 1);
					}
					return;
				}
				break;
		}
		if (request) {
			const muxId = this.#muxId();
			this.#pending.set(muxId, {
				session,
				originalId: message.id,
				exclusive: this.#typescript && message.method === "workspace/executeCommand",
			});
			session.forwardedIds.set(message.id, muxId);
			this.#writeServer({ ...message, id: muxId });
			return;
		}
		this.#writeServer(message);
	}

	#cancelRequest(id: LspJsonRpcId): void {
		this.#writeServer({ jsonrpc: "2.0", method: "$/cancelRequest", params: { id } });
		if (!this.#pending.get(id)?.exclusive) {
			this.#pending.delete(id);
			return;
		}
		// A late reply is dropped either way; a command's entry stays to disown its late edits.
		const abandoned: ForwardedRequest = { exclusive: true, abandoned: true };
		this.#pending.set(id, abandoned);
		// tsserver may never answer. After the grace only the edits stay disowned.
		setTimeout(() => {
			if (this.#pending.get(id) !== abandoned) return;
			abandoned.exclusive = false;
			this.#drainWaiting();
		}, ABANDONED_COMMAND_MS).unref();
	}

	#initialize(session: Session, message: LspJsonRpcRequest): void {
		if (this.#initializeCached) {
			session.send(rpcResult(message.id, this.#initializeResult));
			return;
		}
		this.#initializeWaiters.set(session, message.id);
		if (this.#initializeInFlight) return;
		this.#initializeInFlight = true;
		const muxId = this.#muxId();
		this.#pending.set(muxId, { initialize: true });
		// Language servers commonly self-terminate with their advertised client pid; the
		// daemon keeps its pid across re-execs, so it outlives every session.
		const params = isRecord(message.params)
			? { ...message.params, processId: process.pid }
			: { processId: process.pid };
		// The server hands watching to the client only when asked to, so the unit
		// (the server's process owner) watches only then.
		if (advertisesWatchedFiles(params)) this.#watchedFiles ??= this.#createWatchedFiles();
		this.#writeServer({ ...message, id: muxId, params });
	}

	#createWatchedFiles(): WatchedFilesForwarder {
		return new WatchedFilesForwarder({
			roots: () => [
				this.#cwd,
				...[...this.#sessions].flatMap(session =>
					[...session.workspaceFolders.keys()].map(folderUri => uriToFile(folderUri)),
				),
			],
			send: changes => {
				this.#writeServer({ jsonrpc: "2.0", method: WATCHED_FILES_METHOD, params: { changes } });
				if (this.#typescript) this.#diagnostics.clear();
			},
		});
	}

	#folderHeldByPeer(session: Session, uri: string): boolean {
		for (const peer of this.#sessions) {
			if (peer !== session && peer.workspaceFolders.has(uri)) return true;
		}
		return false;
	}

	/** Record a session's folder change; returns the part no other session's folders cover. */
	#trackWorkspaceFolders(session: Session, message: LspJsonRpcNotification): { added: unknown[]; removed: unknown[] } {
		const added: unknown[] = [];
		const removed: unknown[] = [];
		const event = isRecord(message.params) ? message.params.event : undefined;
		if (!isRecord(event)) return { added, removed };
		const folders = (value: unknown): Array<{ uri: string } & Record<string, unknown>> =>
			Array.isArray(value)
				? value.filter((folder): folder is { uri: string } => isRecord(folder) && typeof folder.uri === "string")
				: [];
		for (const folder of folders(event.removed)) {
			if (session.workspaceFolders.delete(folder.uri) && !this.#folderHeldByPeer(session, folder.uri)) {
				removed.push(folder);
			}
		}
		for (const folder of folders(event.added)) {
			if (!session.workspaceFolders.has(folder.uri) && !this.#folderHeldByPeer(session, folder.uri)) {
				added.push(folder);
			}
			session.workspaceFolders.set(folder.uri, folder);
		}
		return { added, removed };
	}

	#fromServerBytes(chunk: Uint8Array): void {
		try {
			this.#framer.push(chunk);
			for (const text of this.#framer.drain(header => {
				logger.warn("LSP server framing resync", { server: this.#slot, header: header.slice(0, 200) });
			})) {
				try {
					this.#fromServer(parseRpc(text));
				} catch (error) {
					logger.warn("LSP server message handling failed", { server: this.#slot, error: String(error) });
				}
			}
		} catch (error) {
			logger.warn("LSP server reader failed", { server: this.#slot, error: String(error) });
			this.#stopReason ??= "server output unreadable";
			this.#killServer();
		}
	}

	#sendDiagnostics(session: Session, target: FullDocument, params: DiagnosticsParams): void {
		const version = "version" in params ? params.version : undefined;
		session.send({
			jsonrpc: "2.0",
			method: "textDocument/publishDiagnostics",
			params:
				typeof version === "number" && version !== target.version ? { ...params, version: target.version } : params,
		});
	}

	#fromServer(message: RpcMessage): void {
		if (!hasMethod(message)) {
			this.#handleServerResponse(message);
			return;
		}
		if (hasRequestId(message)) {
			this.#handleServerRequest(message);
			return;
		}
		if (message.method === "textDocument/publishDiagnostics") {
			const params = DiagnosticsParams(message.params);
			if (params instanceof type.errors) return;
			if (this.#typescript) {
				const source = this.#projected.get(params.uri);
				if (!source || !isRecord(message.params)) return;
				const version = message.params.version;
				if (typeof version === "number" ? version !== source.version : source.fence !== undefined) return;
				this.#diagnostics.set(source.uri, params);
				for (const session of this.#sessions) {
					const target = session.documents.get(source.uri);
					if (!target || !this.#current(target)) continue;
					// A queued text change for this document means the client moved past the reported text.
					const queued = this.#waiting
						.get(session)
						?.some(
							item =>
								(item.method === "textDocument/didChange" ||
									item.method === "textDocument/didClose" ||
									item.method === "textDocument/didOpen") &&
								isRecord(item.params) &&
								isRecord(item.params.textDocument) &&
								typeof item.params.textDocument.uri === "string" &&
								session.documents.get(item.params.textDocument.uri) === target,
						);
					if (queued) continue;
					this.#sendDiagnostics(session, target, params);
				}
				return;
			}
			// Freshly parsed and never mutated: stored as-is for replay to later sessions.
			this.#diagnostics.set(params.uri, params);
			this.#broadcast({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params });
			return;
		}
		if (message.method === "$/progress") {
			const params = ProgressParams(message.params);
			if (!(params instanceof type.errors)) {
				if (params.value?.kind === "begin") this.#progress.set(params.token, params);
				else if (params.value?.kind === "end") this.#progress.delete(params.token);
			}
		}
		this.#broadcast(message);
	}

	#handleServerResponse(message: LspJsonRpcResponse): void {
		if (message.id === undefined) return;
		const pending = this.#pending.get(message.id);
		if (!pending) {
			for (const document of this.#projected.values()) {
				if (document.fence === message.id) document.fence = undefined;
			}
			return;
		}
		this.#pending.delete(message.id);
		if (pending.resolveInternal) {
			pending.resolveInternal();
			return;
		}
		if (pending.initialize) {
			this.#initializeInFlight = false;
			if (message.error) {
				for (const [session, id] of this.#initializeWaiters) session.send({ ...message, id });
				this.#initializeWaiters.clear();
				this.#stopReason ??= "initialize failed";
				this.#killServer();
				return;
			}
			this.#initializeResult = message.result;
			this.#initializeCached = true;
			for (const [session, id] of this.#initializeWaiters) session.send(rpcResult(id, message.result));
			this.#initializeWaiters.clear();
			return;
		}
		const session = pending.session;
		if (!session) {
			if (pending.exclusive) this.#drainWaiting();
			return;
		}
		if (session.closed || pending.originalId === undefined) return;
		session.forwardedIds.delete(pending.originalId);
		session.send({ ...message, id: pending.originalId });
		this.#drainWaiting();
	}

	#handleServerRequest(message: LspJsonRpcRequest): void {
		if (
			message.method === "client/registerCapability" ||
			message.method === "client/unregisterCapability" ||
			message.method === "window/workDoneProgress/create"
		) {
			if (message.method === "client/registerCapability" && isRecord(message.params)) {
				const registrations = message.params.registrations;
				if (Array.isArray(registrations)) {
					const valid = registrations.filter(
						(registration): registration is Registration =>
							isRecord(registration) && typeof registration.id === "string",
					);
					this.#registrations.push({ registrations: valid });
					for (const registration of valid) {
						if (registration.method === WATCHED_FILES_METHOD) {
							void this.#watchedFiles?.register(registration.id, registration.registerOptions);
						}
					}
				}
			} else if (message.method === "client/unregisterCapability" && isRecord(message.params)) {
				const raw = message.params.unregisterations ?? message.params.unregistrations;
				if (Array.isArray(raw)) {
					const ids = new Set(
						raw.flatMap(item => (isRecord(item) && typeof item.id === "string" ? [item.id] : [])),
					);
					for (const batch of this.#registrations)
						batch.registrations = batch.registrations.filter(item => !ids.has(item.id));
					for (const id of ids) void this.#watchedFiles?.unregister(id);
				}
			}
			this.#writeServer(rpcResult(message.id, null));
			for (const session of this.#sessions) {
				if (session.initialized) this.#forwardNoRelay(session, message);
			}
			return;
		}
		if (message.method === "workspace/applyEdit" && this.#typescript) {
			let abandoned = false;
			let owned = false;
			for (const pending of this.#pending.values()) {
				if (pending.abandoned) abandoned = true;
				else if (pending.exclusive) owned = true;
			}
			// With no running command, the edit can only come from one its sender gave up on.
			if (abandoned && !owned) {
				this.#writeServer(rpcError(message.id, -32800, "command cancelled"));
				return;
			}
		}
		// A queued client isn't the owner of a server-initiated edit.
		let focus = this.#active;
		if (!focus) {
			for (const session of this.#sessions) {
				if (!focus || session.lastActivity > focus.lastActivity) focus = session;
			}
		}
		if (!focus) {
			this.#writeServer(rpcError(message.id, -32601, "no client attached"));
			return;
		}
		const id = this.#clientId();
		focus.pendingClientRequests.set(id, { relay: true, serverId: message.id });
		focus.send({ ...message, id });
	}

	#forwardNoRelay(session: Session, message: LspJsonRpcRequest): void {
		const id = this.#clientId();
		session.pendingClientRequests.set(id, { relay: false });
		session.send({ ...message, id });
	}

	#handleClientResponse(session: Session, message: LspJsonRpcResponse): void {
		if (typeof message.id !== "string") return;
		const pending = session.pendingClientRequests.get(message.id);
		if (!pending) return;
		session.pendingClientRequests.delete(message.id);
		if (!pending.relay || pending.serverId === undefined) return;
		this.#writeServer({ ...message, id: pending.serverId });
	}

	#replayState(session: Session): void {
		for (const batch of this.#registrations) {
			if (batch.registrations.length === 0) continue;
			this.#forwardNoRelay(session, {
				jsonrpc: "2.0",
				id: "replaced",
				method: "client/registerCapability",
				params: batch,
			});
		}
		if (!this.#typescript) {
			for (const params of this.#diagnostics.values()) {
				session.send({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params });
			}
		}
		for (const params of this.#progress.values()) {
			session.send({ jsonrpc: "2.0", method: "$/progress", params });
		}
	}

	/** Serialize a server notification once and write the same frame to every initialized session. */
	#broadcast(message: RpcMessage): void {
		let data: Buffer | undefined;
		for (const session of this.#sessions) {
			if (!session.initialized || session.closed) continue;
			data ??= encodeMessageFrame(message);
			session.tunnel.send(data);
		}
	}

	/** Queue one frame on the server's stdin; a dead server drops it. */
	#writeServer(message: RpcMessage): void {
		if (this.#gone) return;
		try {
			this.#child.write(encodeMessageFrame(message));
		} catch (error) {
			logger.warn("LSP server write failed", { server: this.#slot, error: String(error) });
		}
	}

	#closeSession(session: Session): void {
		if (session.closed) return;
		session.closed = true;
		this.#initializeWaiters.delete(session);
		if (!this.#sessions.delete(session)) return;
		if (this.#sessions.size === 0 && !this.#initializedSent) {
			this.#stopReason ??= "client disconnected before initialization completed";
			this.#killServer();
			return;
		}
		this.#waiting.delete(session);
		if (this.#active === session) this.#active = undefined;
		if (this.#typescript) {
			for (const document of session.documents.values()) {
				if (!this.#sharedDocument(session, document.uri)) this.#closeDocument(document.uri);
			}
		} else {
			for (const uri of this.#documents.keys()) {
				this.#writeServer({ jsonrpc: "2.0", method: "textDocument/didClose", params: { textDocument: { uri } } });
			}
			this.#documents.clear();
		}
		for (const request of session.pendingClientRequests.values()) {
			if (request.relay && request.serverId !== undefined) {
				this.#writeServer(rpcError(request.serverId, -32800, "client disconnected"));
			}
		}
		for (const [muxId, pending] of this.#pending) {
			if (pending.session !== session) continue;
			this.#cancelRequest(muxId);
		}
		const removed: unknown[] = [];
		for (const [uri, folder] of session.workspaceFolders) {
			if (!this.#folderHeldByPeer(session, uri)) removed.push(folder);
		}
		if (removed.length > 0) {
			this.#writeServer({
				jsonrpc: "2.0",
				method: "workspace/didChangeWorkspaceFolders",
				params: { event: { added: [], removed } },
			});
		}
		void this.#watchedFiles?.refresh();
		if (this.#retired && this.#sessions.size === 0) this.#killServer();
		this.#drainWaiting();
	}

	#serverExited(code: number): void {
		if (this.#gone) return;
		clearTimeout(this.#startupTimer);
		this.#gone = true;
		this.#stopping = true;
		this.#watchedFiles?.close();
		this.#pending.clear();
		// A bare close reads as a clean exit on the client; tell each tunnel the real code and
		// stderr first, then close it once that last frame is flushed.
		const exit: MuxServerExit = { code, stderr: this.#stderrTail };
		const frame = encodeMessageFrame({ jsonrpc: "2.0", method: MUX_SERVER_EXITED_METHOD, params: exit });
		this.#exitFrame = frame;
		for (const session of this.#sessions) {
			session.closed = true;
			const { tunnel } = session;
			tunnel.send(frame);
			void Promise.race([tunnel.drained(), Bun.sleep(EXITED_LINK_CLOSE_MS)]).then(() => tunnel.close());
		}
		this.#sessions.clear();
		this.#waiting.clear();
		this.#active = undefined;
	}

	async #shutdownGracefully(): Promise<void> {
		const id = this.#muxId();
		const { promise, resolve } = Promise.withResolvers<void>();
		this.#pending.set(id, { resolveInternal: resolve });
		this.#writeServer({ jsonrpc: "2.0", id, method: "shutdown", params: null });
		const timer = setTimeout(resolve, SHUTDOWN_BUDGET_MS);
		try {
			await Promise.race([promise, this.exited]);
		} finally {
			clearTimeout(timer);
		}
		this.#writeServer({ jsonrpc: "2.0", method: "exit" });
	}

	#killServer(): void {
		clearTimeout(this.#startupTimer);
		this.#stopping = true;
		if (this.#gone) return;
		try {
			// Startup has no protocol-level shutdown, and killing only the launcher
			// politely can leave its descendants running after it exits.
			this.#child.kill(this.#initializedSent ? "SIGTERM" : "SIGKILL");
		} catch {
			this.#serverExited(-1);
		}
	}
}

/** TypeScript clients share a slot. Other clients need a free, exclusive instance. */
async function acquire(context: ModuleContext, params: unknown, client: ModuleClient): Promise<LspAcquireResult> {
	const server = ServerParams(params);
	if (server instanceof type.errors) throw new Error(`invalid lsp acquire params: ${server.summary}`);
	const pending = { gone: false };
	let connectionAcquires = pendingAcquires.get(client.connectionId);
	if (!connectionAcquires) {
		connectionAcquires = new Set();
		pendingAcquires.set(client.connectionId, connectionAcquires);
	}
	connectionAcquires.add(pending);
	let dir: string;
	try {
		dir = await canonicalDir(server.cwd);
	} finally {
		connectionAcquires.delete(pending);
		if (connectionAcquires.size === 0 && pendingAcquires.get(client.connectionId) === connectionAcquires) {
			pendingAcquires.delete(client.connectionId);
		}
	}
	// `disconnected` already ran for this client: a reservation now would hold the key until it expires.
	if (pending.gone) throw new Error("lsp acquire: client disconnected");
	const scope = projectScope(dir);
	const identity = muxServerKey(server);
	// Synchronous from here: concurrent acquires each see the previous one's reservation.
	for (let index = 0; ; index++) {
		const key = lspInstanceKey(identity, index);
		const slot = slotKey(scope, key);
		if (!server.typescript && reservations.has(slot)) continue;
		const unit = context.unit(scope, key);
		if (unit && !(unit instanceof LspServerUnit && unit.available)) continue;
		const token = Bun.randomUUIDv7();
		// The identity's first unit in a scope where the same command already runs: one
		// server split into several identities. Name the inputs that differ.
		const inputs = identityInputs(server);
		const identitySplit =
			index === 0 && !unit && !reservations.has(slot) ? findIdentitySplit(scope, inputs) : undefined;
		if (identitySplit) {
			logger.debug("Shared LSP server identity split", {
				command: path.basename(server.command),
				scope: dir,
				identity,
				...identitySplit,
			});
		}
		// Only exclusive slots need to block another acquire. Keep the first reservation
		// for identity-split reporting until the shared unit opens.
		if (!reservations.has(slot)) {
			const timer = setTimeout(() => releaseReservation(slot, token), RESERVATION_MS);
			timer.unref();
			reservations.set(slot, { token, connectionId: client.connectionId, timer, inputs, identitySplit });
		}
		return identitySplit ? { scope, key, token, identitySplit } : { scope, key, token };
	}
}

function serverLabel(command: string, key: string): string {
	const hash = key.indexOf("#");
	const name = path.basename(command);
	return hash < 0 ? name : `${name} ${key.slice(hash)}`;
}

/** Shared language servers, one unit per server process. */
export const lspModule: DaemonModule = {
	kind: LSP_MODULE_KIND,
	version: LSP_MODULE_VERSION,
	policy: () => ({ ...LSP_POLICY }),
	open(context, request) {
		const params = UnitParams(request.params);
		if (params instanceof type.errors) throw new Error(`invalid lsp unit params: ${params.summary}`);
		const child = context.spawn({
			application: params.command,
			args: params.args,
			env: params.spawnEnv,
			cwd: params.cwd,
		});
		const slot = slotKey(request.scope, request.key);
		const inputs = identityInputs(params);
		const unit = new LspServerUnit({
			child,
			slot,
			cwd: params.cwd,
			label: serverLabel(params.command, request.key),
			typescript: params.typescript !== undefined,
			identitySplit: reservations.get(slot)?.identitySplit,
		});
		unitInputs.set(slot, inputs);
		void unit.exited.then(() => {
			if (unitInputs.get(slot) === inputs) unitInputs.delete(slot);
		});
		return unit;
	},
	async call(context, method, params, client) {
		if (method === LSP_ACQUIRE_METHOD) return acquire(context, params, client);
		if (method === LSP_UNRESERVE_METHOD) {
			const reservation = UnreserveParams(params);
			if (reservation instanceof type.errors)
				throw new Error(`invalid lsp unreserve params: ${reservation.summary}`);
			releaseReservation(
				slotKey(projectScope(reservation.scope.dir), reservation.key),
				reservation.token,
				client.connectionId,
			);
			return null;
		}
		throw new Error(`unknown lsp method: ${method}`);
	},
	async restore(context, _request, state) {
		const restored = state as LspUnitState;
		const child = context.adoptChild(restored.child);
		if (!child) return undefined;
		return new LspServerUnit({
			child,
			slot: restored.slot,
			cwd: restored.cwd,
			label: restored.label,
			identitySplit: restored.identitySplit,
			typescript: restored.typescript === true,
			restored,
		});
	},
	disconnected(client) {
		for (const pending of pendingAcquires.get(client.connectionId) ?? []) pending.gone = true;
		pendingAcquires.delete(client.connectionId);
		for (const [slot, reservation] of reservations) {
			if (reservation.connectionId === client.connectionId) releaseReservation(slot);
		}
	},
	async dispose() {
		for (const slot of reservations.keys()) releaseReservation(slot);
	},
};
