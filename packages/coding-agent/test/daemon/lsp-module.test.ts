/**
 * Contract of the daemon `lsp` module (shared language servers) and of the
 * `lsp/client.ts` connector in front of it. Each test runs a real daemon in a
 * private runtime dir and a fake stdio language server
 * (`test/fixtures/fake-language-server.ts`) that reports what it observed.
 */
import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import * as daemonClientModule from "@oh-my-pi/pi-coding-agent/daemon/client";
import { daemonClient } from "@oh-my-pi/pi-coding-agent/daemon/client";
import type { DaemonClient, DaemonTunnel } from "@oh-my-pi/pi-coding-agent/daemon/protocol";
import { encodeMessageFrame, MessageFramer } from "@oh-my-pi/pi-coding-agent/jsonrpc/message-framing";
import { getOrCreateClient, holdSharedLsp, sendRequest, shutdownAll } from "@oh-my-pi/pi-coding-agent/lsp/client";
import {
	LSP_ACQUIRE_METHOD,
	LSP_MODULE_KIND,
	LSP_UNRESERVE_METHOD,
	type LspAcquireResult,
	type LspServerParams,
	lspInstanceKey,
	MUX_DIAGNOSTIC_WAIT_METHOD,
	MUX_RESTART_METHOD,
	MUX_SERVER_EXITED_METHOD,
	muxServerKey,
} from "@oh-my-pi/pi-coding-agent/lsp/mux/protocol";
import { Process } from "@oh-my-pi/pi-natives";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

setDefaultTimeout(60_000);

const FIXTURE = path.join(import.meta.dir, "..", "fixtures", "fake-language-server.ts");
const BASE_ENV: Record<string, string> = { PATH: process.env.PATH ?? "" };
for (const name of ["HOME", "TMPDIR"]) {
	const value = process.env[name];
	if (value) BASE_ENV[name] = value;
}

interface RpcMessage {
	id?: string | number;
	method?: string;
	params?: unknown;
	result?: unknown;
	error?: unknown;
}

interface FakeState {
	pid: number;
	ppid: number;
	initializeCount: number;
	open: Record<string, string>;
	closed: string[];
	closedWhileHeld: string[];
	requestIds: Array<string | number>;
	commands: number;
	env: { mark: string | null; daemonDir: string | null };
}

interface InitializeResult {
	serverInfo: { name: string; version: string };
}

let harness: IsolatedDaemon;
let cwd = "";
const sessions: LspSession[] = [];

/** One client session on an attached `lsp` unit tunnel, speaking framed JSON-RPC. */
class LspSession {
	readonly messages: RpcMessage[] = [];
	readonly closed: Promise<void>;
	readonly #tunnel: DaemonTunnel;
	readonly #framer = new MessageFramer(Buffer.alloc(0));
	#nextId = 1;

	constructor(tunnel: DaemonTunnel) {
		this.#tunnel = tunnel;
		const closed = Promise.withResolvers<void>();
		this.closed = closed.promise;
		tunnel.start(
			chunk => {
				this.#framer.push(chunk);
				for (const text of this.#framer.drain(() => {})) this.messages.push(JSON.parse(text) as RpcMessage);
			},
			() => closed.resolve(),
		);
	}

	send(data: Uint8Array): void {
		this.#tunnel.send(data);
	}

	notify(method: string, params: unknown): void {
		this.send(encodeMessageFrame({ jsonrpc: "2.0", method, params }));
	}

	async request<T>(method: string, params: unknown, id: number = this.#nextId++): Promise<T> {
		this.send(encodeMessageFrame({ jsonrpc: "2.0", id, method, params }));
		const response = await this.response(id);
		if (response.error !== undefined) throw new Error(`${method} failed: ${JSON.stringify(response.error)}`);
		return response.result as T;
	}

	response(id: string | number): Promise<RpcMessage> {
		return waitFor(() => this.messages.find(m => m.id === id && m.method === undefined), `response ${id}`);
	}

	/** Full handshake; returns the `initialize` result this session saw. */
	async initialize(initializationOptions: unknown = {}): Promise<InitializeResult> {
		const params = { processId: process.pid, rootUri: null, capabilities: {}, initializationOptions };
		const result = await this.request<InitializeResult>("initialize", params);
		this.notify("initialized", {});
		return result;
	}

	/** The fake server's observations; its pid is killed on teardown. */
	async state(): Promise<FakeState> {
		const state = await this.request<FakeState>("fake/state", {});
		harness.track(state.pid);
		return state;
	}

	close(): void {
		this.#tunnel.close();
	}
}

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
	cwd = await fs.realpath(harness.dir);
});

afterEach(async () => {
	await shutdownAll();
	vi.restoreAllMocks();
	for (const session of sessions.splice(0)) session.close();
	await harness.dispose();
});

async function daemon(): Promise<DaemonClient> {
	const client = await daemonClient();
	harness.track(client.welcome.daemon.pid);
	return client;
}

function serverParams(overrides: Partial<LspServerParams> = {}): LspServerParams {
	return { command: process.execPath, args: ["run", FIXTURE], cwd, ...overrides };
}

function acquire(client: DaemonClient, server: LspServerParams): Promise<LspAcquireResult> {
	return client.call<LspAcquireResult>(LSP_MODULE_KIND, LSP_ACQUIRE_METHOD, server);
}

/** Acquire instance 0 of `server` once the daemon noticed the previous session detached; unreserve others. */
async function acquireIdle(client: DaemonClient, server: LspServerParams): Promise<LspAcquireResult> {
	const first = lspInstanceKey(muxServerKey(server), 0);
	return waitFor(async () => {
		const reservation = await acquire(client, server);
		if (reservation.key === first) return reservation;
		await client.call(LSP_MODULE_KIND, LSP_UNRESERVE_METHOD, reservation);
		return undefined;
	}, `idle instance of ${first}`);
}

/** Acquire (unless given a reservation), open and attach a session to `server`. */
async function connect(
	client: DaemonClient,
	server: LspServerParams,
	options: { reservation?: LspAcquireResult; spawnEnv?: Record<string, string> } = {},
): Promise<LspSession> {
	const reservation = options.reservation ?? (await acquire(client, server));
	const spawnEnv = options.spawnEnv ?? { ...BASE_ENV, ...server.env };
	const { scope, key } = reservation;
	const opened = await client.open({ kind: LSP_MODULE_KIND, scope, key, params: { ...server, spawnEnv } });
	const session = new LspSession(await client.attach(opened.unit.id, reservation.token));
	sessions.push(session);
	return session;
}

describe("daemon lsp module", () => {
	test("a sequential session reuses the idle server: cached initialize, departed session's documents and late answers cleaned up", async () => {
		const client = await daemon();
		const server = serverParams();
		const uri = `file://${path.join(cwd, "a.ts")}`;
		const first = await connect(client, server);
		const firstInit = await first.initialize();
		first.notify("textDocument/didOpen", {
			textDocument: { uri, languageId: "typescript", version: 1, text: "let a = 1;\n" },
		});
		first.send(
			encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "fake/echo", params: { value: "first", hold: true } }),
		);
		const firstState = await first.state();
		expect(firstState.open).toEqual({ [uri]: "let a = 1;\n" });
		first.close();

		const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
		// No second initialize reaches the server.
		expect(await second.initialize()).toEqual(firstInit);
		expect(await second.request("fake/echo", { value: "second" }, 50)).toEqual({ value: "second" });
		// Release the departed session's held request, then wait until the server answered it.
		second.notify("fake/release", {});
		await second.request("fake/drain", {});
		const state = await second.state();

		expect(state).toMatchObject({ pid: firstState.pid, initializeCount: 1, closed: [uri] });
		expect(state.open).toEqual({});
		const answers = second.messages.filter(m => m.id === 50 && m.method === undefined);
		expect(answers.map(m => m.result)).toEqual([{ value: "second" }]);
		expect(new Set(state.requestIds).size).toBe(state.requestIds.length);
	});

	test("concurrent non-TypeScript sessions with the same identity get separate server processes", async () => {
		const client = await daemon();
		const server = serverParams();
		const firstReservation = await acquire(client, server);
		const secondReservation = await acquire(client, server);
		expect(secondReservation.key).not.toBe(firstReservation.key);

		const first = await connect(client, server, { reservation: firstReservation });
		const second = await connect(client, server, { reservation: secondReservation });
		await Promise.all([first.initialize(), second.initialize()]);
		const [a, b] = await Promise.all([first.state(), second.state()]);
		expect(a.pid).not.toBe(b.pid);
		expect([a.initializeCount, b.initializeCount]).toEqual([1, 1]);
	});

	test("cold TypeScript reservations share one process and isolate same-URI edits across requests", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const [a, b] = await Promise.all([acquire(client, server), acquire(client, server)]);
		const [first, second] = await Promise.all([
			connect(client, server, { reservation: a }),
			connect(client, server, { reservation: b }),
		]);
		const [firstInit, secondInit] = await Promise.all([first.initialize(), second.initialize()]);
		const uri = "file:///shared.ts";
		const document = { uri, languageId: "typescript", version: 1 };
		first.notify("textDocument/didOpen", { textDocument: { ...document, text: "let a = 1;" } });
		second.notify("textDocument/didOpen", { textDocument: { ...document, text: "let a = 2;" } });

		// Both requests use id 2, but their replies must describe different buffers.
		const [left, right] = await Promise.all([first.state(), second.state()]);
		expect(firstInit.serverInfo.version).toBe(String(left.pid));
		expect(secondInit).toEqual(firstInit);
		expect(left.initializeCount).toBe(1);
		expect(right).toMatchObject({ pid: left.pid, initializeCount: 1 });
		expect(left.open).toEqual({ [uri]: "let a = 1;" });
		expect(right.open).toEqual({ [uri]: "let a = 2;" });

		first.notify("textDocument/didChange", {
			textDocument: { uri, version: 2 },
			contentChanges: [{ text: "let a = 3;" }],
		});
		expect((await first.state()).open).toEqual({ [uri]: "let a = 3;" });
		expect((await second.state()).open).toEqual({ [uri]: "let a = 2;" });
		expect((await first.state()).open).toEqual({ [uri]: "let a = 3;" });
		first.notify("textDocument/didClose", { textDocument: { uri } });
		expect((await first.state()).open).toEqual({});
		expect((await second.state()).open).toEqual({ [uri]: "let a = 2;" });
	});

	test("a diagnostics wait allows matching reads and two overlapping refreshes can both finish", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const second = await connect(client, server);
		await Promise.all([first.initialize(), second.initialize()]);
		const uri = "file:///shared.ts";
		const document = { uri, languageId: "typescript", version: 1, text: "original" };
		first.notify("textDocument/didOpen", { textDocument: document });
		first.notify(MUX_DIAGNOSTIC_WAIT_METHOD, { active: true });
		const { pid } = await first.state();
		await first.request("fake/publish", { textDocument: { uri } });
		second.notify("textDocument/didOpen", { textDocument: document });
		second.notify(MUX_DIAGNOSTIC_WAIT_METHOD, { active: true });
		expect(await second.state()).toMatchObject({ pid, open: { [uri]: "original" }, closed: [] });
		expect(second.messages.find(m => m.method === "textDocument/publishDiagnostics")?.params).toMatchObject({
			diagnostics: [{ message: "original" }],
		});

		for (const [session, text] of [
			[first, "left"],
			[second, "right"],
		] as const) {
			session.notify("textDocument/didChange", {
				textDocument: { uri, version: 2 },
				contentChanges: [{ text }],
			});
		}
		first.notify(MUX_DIAGNOSTIC_WAIT_METHOD, { active: false });
		second.notify(MUX_DIAGNOSTIC_WAIT_METHOD, { active: false });
		const [left, right] = await Promise.all([first.state(), second.state()]);
		expect(left.open).toEqual({ [uri]: "left" });
		expect(right.open).toEqual({ [uri]: "right" });
	});

	test("a late diagnostic from a different buffer at the same client version is discarded", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const second = await connect(client, server);
		await Promise.all([first.initialize(), second.initialize()]);
		const uri = "file:///overlap.ts";
		const document = { uri, languageId: "typescript", version: 1 };
		first.notify("textDocument/didOpen", { textDocument: { ...document, text: "stale" } });
		await first.request("fake/publish", { textDocument: { uri }, hold: true });
		second.notify("textDocument/didOpen", { textDocument: { ...document, text: "current" } });
		second.notify("fake/release", {});
		await second.request("fake/publish", { textDocument: { uri } });
		const reports = second.messages.filter(m => m.method === "textDocument/publishDiagnostics");
		expect(reports.map(m => m.params)).toEqual([{ uri, version: 1, diagnostics: [{ message: "current" }] }]);
		expect(first.messages.some(m => m.method === "textDocument/publishDiagnostics")).toBe(false);
	});

	test("a view switch discards unversioned close reports but accepts the server's encoded file URI", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const second = await connect(client, server);
		await Promise.all([first.initialize(), second.initialize()]);
		const uri = "file:///project/main.ts";
		const document = { uri, languageId: "typescript", version: 1 };
		first.notify("textDocument/didOpen", { textDocument: { ...document, text: "first" } });
		await first.state();
		second.notify("textDocument/didOpen", { textDocument: { ...document, text: "second" } });
		await second.request("fake/publish", { textDocument: { uri }, reportUri: "file:///project/%6Dain.ts" });
		const reports = second.messages.filter(m => m.method === "textDocument/publishDiagnostics");
		expect(reports.map(m => m.params)).toEqual([
			{ uri: "file:///project/%6Dain.ts", diagnostics: [{ message: "second" }] },
		]);
	});

	test("a shared TypeScript reload gets a new process without breaking the peer", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const peer = await connect(client, server);
		await Promise.all([first.initialize(), peer.initialize()]);
		const { pid } = await first.state();
		first.notify(MUX_RESTART_METHOD, {});
		await first.closed;
		const fresh = await connect(client, server);
		await fresh.initialize();
		expect((await fresh.state()).pid).not.toBe(pid);
		expect((await peer.state()).pid).toBe(pid);
	});

	test("a cancelled command cannot send its late workspace edit to another client", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const peer = await connect(client, server);
		await Promise.all([first.initialize(), peer.initialize()]);
		first.send(encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "workspace/executeCommand", params: {} }));
		await first.state();
		first.notify("$/cancelRequest", { id: 50 });
		await peer.state();
		expect(peer.messages.some(m => m.method === "workspace/applyEdit")).toBe(false);
		expect(first.messages.some(m => m.method === "workspace/applyEdit")).toBe(false);
	});

	test("cancelling a hung request lets a peer query its conflicting view before the late answer", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const second = await connect(client, server);
		await Promise.all([first.initialize(), second.initialize()]);
		const uri = "file:///cancel.ts";
		const document = { uri, languageId: "typescript", version: 1 };
		first.notify("textDocument/didOpen", { textDocument: { ...document, text: "left" } });
		first.send(encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "fake/echo", params: { hold: true } }));
		const { pid } = await first.state();
		second.notify("textDocument/didOpen", { textDocument: { ...document, text: "right" } });
		const pending = second.state();
		first.notify("$/cancelRequest", { id: 50 });
		expect(await pending).toMatchObject({ pid, open: { [uri]: "right" } });
		second.notify("fake/release", {});
		await second.request("fake/drain", {});
		expect((await first.state()).open).toEqual({ [uri]: "left" });
		expect(first.messages.some(m => m.id === 50)).toBe(false);
	});

	test("a cancelled command the server never answers stops holding back other clients' commands", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const peer = await connect(client, server);
		await Promise.all([first.initialize(), peer.initialize()]);
		first.send(
			encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "workspace/executeCommand", params: { hold: true } }),
		);
		await first.state();
		first.notify("$/cancelRequest", { id: 50 });
		peer.send(encodeMessageFrame({ jsonrpc: "2.0", id: 60, method: "workspace/executeCommand", params: {} }));
		// The peer's request queues behind its command, and is answered once the command went out.
		expect((await peer.state()).commands).toBe(2);
	});

	test("opening a file a peer holds asks the server again once the cached report is gone", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const second = await connect(client, server);
		await Promise.all([first.initialize(), second.initialize()]);
		const uri = "file:///held.ts";
		const document = { uri, languageId: "typescript", version: 1, text: "same" };
		const other = "file:///other.ts";
		first.notify("textDocument/didOpen", { textDocument: document });
		first.notify("textDocument/didOpen", { textDocument: { ...document, uri: other, text: "before" } });
		await first.request("fake/publish", { textDocument: { uri } });
		first.notify("textDocument/didChange", {
			textDocument: { uri: other, version: 2 },
			contentChanges: [{ text: "after" }],
		});
		await first.state();
		second.notify("textDocument/didOpen", { textDocument: document });
		// typescript-language-server reports a clean file only when it is opened.
		expect(await second.state()).toMatchObject({ open: { [uri]: "same" }, closed: [uri] });
	});

	test("a report reaches a session whose queued change is for another file", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const session = await connect(client, server);
		const peer = await connect(client, server);
		await Promise.all([session.initialize(), peer.initialize()]);
		const shared = { uri: "file:///shared.ts", languageId: "typescript", version: 1, text: "same" };
		const own = "file:///own.ts";
		peer.notify("textDocument/didOpen", { textDocument: shared });
		session.notify("textDocument/didOpen", { textDocument: shared });
		session.notify("textDocument/didOpen", { textDocument: { ...shared, uri: own, text: "before" } });
		await session.state();
		peer.notify(MUX_DIAGNOSTIC_WAIT_METHOD, { active: true });
		await peer.state();
		session.notify("textDocument/didChange", {
			textDocument: { uri: own, version: 2 },
			contentChanges: [{ text: "after" }],
		});
		// Held back: the peer's wait reads the shared file's current text.
		session.notify("textDocument/didChange", {
			textDocument: { uri: shared.uri, version: 2 },
			contentChanges: [{ text: "mine" }],
		});
		await waitFor(async () => (await peer.state()).open[own] === "after", "the session's first change");
		await peer.request("fake/publish", { textDocument: { uri: own } });
		const report = await waitFor(
			() => session.messages.find(m => m.method === "textDocument/publishDiagnostics"),
			"the report for the session's own file",
		);
		expect(report.params).toMatchObject({ uri: own, diagnostics: [{ message: "after" }] });
		peer.notify(MUX_DIAGNOSTIC_WAIT_METHOD, { active: false });
		expect((await session.state()).open[shared.uri]).toBe("mine");
	});

	test("a queued save does not withhold the report for the saved file", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const session = await connect(client, server);
		const peer = await connect(client, server);
		await Promise.all([session.initialize(), peer.initialize()]);
		const uri = "file:///saved.ts";
		session.notify("textDocument/didOpen", {
			textDocument: { uri, languageId: "typescript", version: 1, text: "saved" },
		});
		await session.state();
		peer.send(
			encodeMessageFrame({ jsonrpc: "2.0", id: 70, method: "workspace/executeCommand", params: { hold: true } }),
		);
		await peer.state();
		// Queued behind the peer's running command; a save does not change the text.
		session.notify("textDocument/didSave", { textDocument: { uri } });
		await peer.request("fake/publish", { textDocument: { uri } });
		const report = await waitFor(
			() => session.messages.find(m => m.method === "textDocument/publishDiagnostics"),
			"the report for the saved file",
		);
		expect(report.params).toMatchObject({ uri, diagnostics: [{ message: "saved" }] });
	});

	test("reopening a peer-held file for its report waits for the peer's running request", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const second = await connect(client, server);
		await Promise.all([first.initialize(), second.initialize()]);
		const uri = "file:///pinned.ts";
		const document = { uri, languageId: "typescript", version: 1, text: "same" };
		first.notify("textDocument/didOpen", { textDocument: document });
		first.send(encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "fake/echo", params: { hold: true } }));
		await first.state();
		second.notify("textDocument/didOpen", { textDocument: document });
		// The first session's request may still read the file.
		expect((await first.state()).closedWhileHeld).toEqual([]);
		first.notify("fake/release", {});
		expect(await second.state()).toMatchObject({ open: { [uri]: "same" }, closed: [uri], closedWhileHeld: [] });
	});

	test("a peer's diagnostics wait does not hold back reopening a file for its report", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		const second = await connect(client, server);
		await Promise.all([first.initialize(), second.initialize()]);
		const uri = "file:///waited.ts";
		const document = { uri, languageId: "typescript", version: 1, text: "same" };
		first.notify("textDocument/didOpen", { textDocument: document });
		first.notify(MUX_DIAGNOSTIC_WAIT_METHOD, { active: true });
		await first.state();
		second.notify("textDocument/didOpen", { textDocument: document });
		// No request in flight: the reopen goes ahead, and its report also reaches the waiter.
		expect(await second.state()).toMatchObject({ open: { [uri]: "same" }, closed: [uri] });
		first.notify(MUX_DIAGNOSTIC_WAIT_METHOD, { active: false });
	});

	test("a TypeScript session disconnecting mid-request frees the server and drops its late reply", async () => {
		const client = await daemon();
		const server = serverParams({ typescript: { settings: {}, watchFiles: true } });
		const first = await connect(client, server);
		await first.initialize();
		const { pid } = await first.state();
		const second = await connect(client, server);
		await second.initialize();
		expect(await second.state()).toMatchObject({ pid, initializeCount: 1 });

		first.send(
			encodeMessageFrame({ jsonrpc: "2.0", id: 50, method: "fake/echo", params: { value: "first", hold: true } }),
		);
		await first.state(); // The server has received the held request.
		const pending = second.request("fake/echo", { value: "second" }, 50);
		first.close();
		expect(await pending).toEqual({ value: "second" });
		second.notify("fake/release", {});
		await second.request("fake/drain", {});
		expect(second.messages.filter(m => m.id === 50).map(m => m.result)).toEqual([{ value: "second" }]);
		const state = await second.state();
		expect(state.pid).toBe(pid);
		expect(new Set(state.requestIds).size).toBe(state.requestIds.length);
	});

	test.each<{ name: string; a: Partial<LspServerParams>; b: Partial<LspServerParams> }>([
		{ name: "env overlay", a: { env: { FAKE_LS_FLAVOR: "a" } }, b: { env: { FAKE_LS_FLAVOR: "b" } } },
		{ name: "initializationOptions", a: { initializationOptions: { a: 1 } }, b: { initializationOptions: { b: 1 } } },
		{
			name: "TypeScript settings",
			a: { typescript: { settings: { format: true }, watchFiles: true } },
			b: { typescript: { settings: { format: false }, watchFiles: true } },
		},
	])("a different $name never reuses an idle server started with another", async ({ a, b }) => {
		const client = await daemon();
		const first = await connect(client, serverParams(a));
		await first.initialize(a.initializationOptions);
		const firstState = await first.state();
		first.close();

		const second = await connect(client, serverParams(b));
		await second.initialize(b.initializationOptions);
		const secondState = await second.state();
		expect(secondState.pid).not.toBe(firstState.pid);
		expect(secondState.initializeCount).toBe(1);
	});

	test("a server exit delivers omp/muxServerExited with the exit code and the next acquire starts a fresh server", async () => {
		const client = await daemon();
		const server = serverParams();
		const first = await connect(client, server);
		await first.initialize();
		const firstState = await first.state();
		first.notify("fake/exit", { code: 3 });

		const exited = await waitFor(
			() => first.messages.find(m => m.method === MUX_SERVER_EXITED_METHOD),
			"exit notification",
		);
		expect(exited.params).toMatchObject({ code: 3 });
		await first.closed;

		const second = await connect(client, server, { reservation: await acquireIdle(client, server) });
		const secondInit = await second.initialize();
		const secondState = await second.state();
		expect(secondState.pid).not.toBe(firstState.pid);
		expect(secondInit.serverInfo.version).toBe(String(secondState.pid));
		expect(secondState.initializeCount).toBe(1);
	});

	test("the server runs with the client-supplied env and reassembles frames split across chunks both ways", async () => {
		const client = await daemon();
		const spawnEnv = { ...BASE_ENV, FAKE_LS_MARK: "from-client" };
		const session = await connect(client, serverParams(), { spawnEnv });
		await session.initialize();
		const state = await session.state();
		expect(state.ppid).toBe(client.welcome.daemon.pid);
		expect(state.env).toEqual({ mark: "from-client", daemonDir: null });

		const echo = (id: number, value: string) =>
			encodeMessageFrame({ jsonrpc: "2.0", id, method: "fake/echo", params: { value } });
		const whole = echo(70, "whole");
		const splitHeader = echo(71, "split in header");
		const splitBody = echo(72, "split in body");
		const cut = splitBody.indexOf("\r\n\r\n") + 7;
		// Each send completes one request and starts the next. Its answer proves the daemon read that chunk, so the
		// rest of the started frame arrives in a later one.
		session.send(Buffer.concat([whole, splitHeader.subarray(0, 9)]));
		expect((await session.response(70)).result).toEqual({ value: "whole" });
		session.send(Buffer.concat([splitHeader.subarray(9), splitBody.subarray(0, cut)]));
		expect((await session.response(71)).result).toEqual({ value: "split in header" });
		session.send(splitBody.subarray(cut));
		expect((await session.response(72)).result).toEqual({ value: "split in body" });
		expect(await session.request("fake/split", { value: "server-split" })).toEqual({ value: "server-split" });
	});
});

describe("lsp client shared-server connector", () => {
	let hold: { set(enabled: boolean): void; release(): void } | undefined;
	const fixtureConfig = { command: process.execPath, args: ["run", FIXTURE], fileTypes: [".ts"], rootMarkers: [] };

	beforeEach(() => {
		hold = holdSharedLsp(true);
	});

	afterEach(() => {
		hold?.release();
		hold = undefined;
	});

	async function fixtureServerParent(): Promise<number> {
		const lsp = await getOrCreateClient(fixtureConfig, cwd, 20_000);
		const state = (await sendRequest(lsp, "fake/state", {}, undefined, 10_000)) as FakeState;
		harness.track(state.pid);
		return state.ppid;
	}

	test("with the lsp module the server runs under the daemon; a failed open releases its reservation", async () => {
		const client = await daemon();
		expect(await fixtureServerParent()).toBe(client.welcome.daemon.pid);

		const missing = path.join(cwd, "no-such-language-server");
		await expect(getOrCreateClient({ ...fixtureConfig, command: missing, args: [] }, cwd, 20_000)).rejects.toThrow();
		// The connector keys the server exactly like this: no lspmux env, `{}` initialization options.
		const server: LspServerParams = { command: missing, args: [], cwd, initializationOptions: {} };
		expect((await acquireIdle(client, server)).key).toBe(muxServerKey(server));
	});

	test("a startup cancelled while attaching to the shared server does not fail later acquisitions", async () => {
		const client = await daemon();
		const cancelled = new AbortController();
		cancelled.abort(new Error("cancelled by caller"));
		await expect(getOrCreateClient(fixtureConfig, cwd, 20_000, cancelled.signal)).rejects.toBe(
			cancelled.signal.reason,
		);

		expect(await fixtureServerParent()).toBe(client.welcome.daemon.pid);
	});

	test("a resolved TypeScript connector joins an already attached server with matching settings", async () => {
		const client = await daemon();
		const typescript = { settings: { format: true }, watchFiles: false, languageId: "typescript" };
		const first = await connect(client, serverParams({ initializationOptions: {}, typescript }));
		await first.initialize();
		const { pid } = await first.state();
		const config = {
			...fixtureConfig,
			...typescript,
			command: "typescript-language-server",
			resolvedCommand: process.execPath,
		};
		const lsp = await getOrCreateClient(config, cwd, 20_000);
		const state = (await sendRequest(lsp, "fake/state", {}, undefined, 10_000)) as FakeState;
		harness.track(state.pid);
		expect(state).toMatchObject({ pid, initializeCount: 1 });
	});

	test.each([true, false])("a timed-out LSP startup (shared: %p) reaps its launcher and descendant", async shared => {
		hold?.set(shared);
		const owner = shared ? (await daemon()).welcome.daemon.pid : process.pid;
		const marker = path.join(cwd, "launcher.json");
		const launcher = `
			const child = Bun.spawn([process.execPath, "-e", "await Bun.sleep(60000)"], {
				stdin: "ignore", stdout: "inherit", stderr: "inherit"
			});
			await Bun.write(${JSON.stringify(marker)}, JSON.stringify({ pid: process.pid, ppid: process.ppid, child: child.pid }));
			await child.exited;
		`;
		const config = {
			...fixtureConfig,
			command: "broken-launcher",
			resolvedCommand: process.execPath,
			args: ["-e", launcher],
		};
		// The real launcher and daemon run in other processes; fake clocks cannot drive their exits.
		const result = (
			shared
				? getOrCreateClient(config, cwd, 2_000)
				: getOrCreateClient(config, cwd, undefined, AbortSignal.timeout(2_000))
		).catch((error: unknown) => error);
		const record = await waitFor(async () => {
			const file = Bun.file(marker);
			const text = (await file.exists()) ? await file.text() : "";
			return text.endsWith("}") ? (JSON.parse(text) as { pid: number; ppid: number; child: number }) : undefined;
		}, "launcher PID record");
		harness.track(record.pid, record.child);
		expect(record.ppid).toBe(owner);
		const error = await result;
		if (!(error instanceof Error)) throw new Error("Expected the startup to fail");
		expect(error.message).toContain(process.execPath);
		expect(error.message).toMatch(/timed out/i);

		await waitFor(
			() => [record.pid, record.child].every(pid => Process.fromPid(pid)?.status() !== "running"),
			"launcher and descendant to exit",
			3_000,
		);
	});

	test("a daemon without the lsp capability makes the client spawn the server itself instead of acquiring", async () => {
		const calls: string[] = [];
		const stub = {
			welcome: { v: 1, daemon: { pid: 1, build: "stub", startedAt: 0 }, caps: {} },
			call: async (module: string, method: string) => {
				calls.push(`${module}.${method}`);
				throw new Error("stub daemon has no lsp module");
			},
		} as unknown as DaemonClient;
		vi.spyOn(daemonClientModule, "daemonClient").mockResolvedValue(stub);

		expect(await fixtureServerParent()).toBe(process.pid);
		expect(calls).toEqual([]);
	});
});
