/**
 * A lease taken by a connection that closed while its `open` was still waiting for the unit to be created
 * is dropped as a lost connection's, instead of pinning the unit forever.
 */
import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { DaemonModule, ModuleUnit } from "../../src/daemon/module";
import { lspModule } from "../../src/daemon/modules/lsp";
import { DAEMON_DIR_ENV, GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";
import { encodeMessageFrame } from "../../src/jsonrpc/message-framing";
import { waitForDiagnostics, waitForRebuiltDiagnostics } from "../../src/lsp/diagnostics";
import type { LspClient } from "../../src/lsp/types";

const KIND = "gated";
const LEASE_GRACE_MS = 60_000;
const OPEN = { kind: KIND, scope: GLOBAL_SCOPE, key: "k" };

const cleanups: (() => Promise<void> | void)[] = [];

afterEach(async () => {
	for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A unit table whose one module's `open` waits for `finishOpen()`; `released` lists the clients its unit released. */
async function startTable(busy: ModuleUnit["busy"] = () => false, ...modules: DaemonModule[]) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daemon-open-lease-"));
	const previousDir = process.env[DAEMON_DIR_ENV];
	process.env[DAEMON_DIR_ENV] = dir;
	cleanups.push(() => {
		if (previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
		else process.env[DAEMON_DIR_ENV] = previousDir;
	});
	const store = DaemonStore.open(path.join(dir, "daemon.db"));
	const gate = Promise.withResolvers<void>();
	const released: string[] = [];
	const module: DaemonModule = {
		kind: KIND,
		version: 1,
		// No idle delay of its own, so an idle timer that waits longer shows the reconnect grace.
		policy: () => ({ hold: "leases", idleMs: 0, onIdle: "stop", restart: "no", survive: "none" }),
		async open(): Promise<ModuleUnit> {
			await gate.promise;
			const exited = Promise.withResolvers<{ reason?: string }>();
			return {
				label: "gated",
				pids: () => [],
				ready: Promise.resolve(),
				busy,
				attach() {},
				released: client => void released.push(client.connectionId),
				async stop(reason: string) {
					exited.resolve({ reason });
				},
				exited: exited.promise,
			};
		},
	};
	const table = new UnitTable({
		store,
		modules: [module, ...modules],
		resumed: false,
		leaseGraceMs: LEASE_GRACE_MS,
		onLivenessChange() {},
	});
	await table.start();
	cleanups.push(
		() => fs.rmSync(dir, { recursive: true, force: true }),
		() => store.close(),
		() => table.shutdown(),
	);
	const unit = () => table.list({ op: "list", kind: KIND }).units[0];
	/** Close `client`'s connection; returns when, for the idle-timer bound. */
	const disconnect = (client: UnitConnection & { closed: boolean }) => {
		client.closed = true;
		table.disconnected(client);
		return Date.now();
	};
	return { table, module, dir, finishOpen: () => gate.resolve(), released, unit, disconnect };
}

function connection(): UnitConnection & { closed: boolean } {
	return { client: { connectionId: crypto.randomUUID(), pid: 0, build: "" }, closed: false, send() {} };
}

describe("daemon open after its connection closed", () => {
	it("drops the lease of a connection that closed while its open created the unit", async () => {
		const { table, finishOpen, released, unit, disconnect } = await startTable();
		const client = connection();

		const opening = table.open(client, OPEN);
		const closedAt = disconnect(client);
		finishOpen();
		await opening;

		expect(unit().leases).toBe(0);
		// The idle timer is armed again, after the reconnect grace: the unit is no longer pinned.
		expect(unit().idleAt).toBeGreaterThanOrEqual(closedAt + LEASE_GRACE_MS);
		expect(released).toEqual([client.client.connectionId]);
	});

	it("drops the lease of a connection that closed while its open waited for another client's creation", async () => {
		const { table, finishOpen, released, unit, disconnect } = await startTable();
		const [creator, waiter] = [connection(), connection()];

		const creating = table.open(creator, OPEN);
		const waiting = table.open(waiter, OPEN);
		const closedAt = disconnect(waiter);
		finishOpen();
		const created = await creating;
		await waiting;

		expect(unit().leases).toBe(1);
		expect(released).toEqual([waiter.client.connectionId]);
		table.release(creator, created.lease!);
		expect(unit().leases).toBe(0);
		expect(unit().idleAt).toBeGreaterThanOrEqual(closedAt + LEASE_GRACE_MS);
	});
});

describe("daemon upgrade deferral", () => {
	it("waits for creation and busy work, not an idle client's open lease or watch", async () => {
		let busy = false;
		const { table, module, finishOpen } = await startTable(() => busy);
		const client = connection();
		table.watch(client);
		const opening = table.open(client, OPEN);
		expect(table.upgradeBlocker()).toBeDefined();
		finishOpen();
		await opening;
		expect(table.upgradeBlocker()).toBeUndefined();
		busy = true;
		expect(table.upgradeBlocker()).toBeDefined();
		busy = false;
		module.upgradeBlocker = () => "live state";
		expect(table.upgradeBlocker()).toEqual({ module: KIND, reason: "live state" });
	});

	it("does not interrupt a module whose busy check fails", async () => {
		const { table, finishOpen } = await startTable(() => {
			throw new Error("activity unavailable");
		});
		finishOpen();
		await table.open(connection(), OPEN);
		expect(table.upgradeBlocker()).toBeDefined();
	});

	it("waits for both targeted and module-wide RPCs, including a rejected call", async () => {
		const { table, module, finishOpen } = await startTable();
		const client = connection();
		finishOpen();
		const { unit } = await table.open(client, OPEN);
		const targeted = Promise.withResolvers<void>();
		const global = Promise.withResolvers<void>();
		module.call = (_context, method) => (method === "targeted" ? targeted : global).promise;
		const first = table.call(client, { op: "call", module: KIND, method: "targeted", unit: unit.id });
		expect(table.upgradeBlocker()).toBeDefined();
		const second = table.call(client, { op: "call", module: KIND, method: "global" });
		targeted.resolve();
		await first;
		expect(table.upgradeBlocker()).toBeDefined();
		global.reject(new Error("call failed"));
		await expect(second).rejects.toThrow("call failed");
		expect(table.upgradeBlocker()).toBeUndefined();
	});

	it("allows an idle LSP tunnel but waits for initialization, framed requests and push diagnostics", async () => {
		const { table, dir } = await startTable(undefined, lspModule);
		const client = connection();
		const { unit } = await table.open(client, {
			kind: lspModule.kind,
			scope: { kind: "project", dir },
			key: "test",
			params: {
				command: process.execPath,
				args: ["run", path.join(import.meta.dir, "../fixtures/fake-language-server.ts")],
				cwd: dir,
				spawnEnv: { PATH: process.env.PATH ?? "" },
			},
		});
		let send!: (chunk: Uint8Array) => void;
		let close!: () => void;
		let reply = Promise.withResolvers<string>();
		await table.attach(unit.id, undefined, {
			client: client.client,
			start(onData, onClose) {
				send = onData;
				close = onClose;
			},
			send(data) {
				reply.resolve(typeof data === "string" ? data : new TextDecoder().decode(data));
				return true;
			},
			async drained() {},
			close: () => close(),
		});
		send(encodeMessageFrame({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
		expect(table.upgradeBlocker()).toBeDefined();
		expect(await reply.promise).toContain("fake-language-server");
		expect(table.upgradeBlocker()).toBeDefined();
		send(encodeMessageFrame({ jsonrpc: "2.0", method: "initialized", params: {} }));
		expect(table.upgradeBlocker()).toBeUndefined();

		reply = Promise.withResolvers<string>();
		const frame = encodeMessageFrame({
			jsonrpc: "2.0",
			id: 2,
			method: "fake/echo",
			params: { value: "finished", hold: true },
		});
		send(frame.subarray(0, -1));
		expect(table.upgradeBlocker()).toBeDefined();
		send(frame.subarray(-1));
		expect(table.upgradeBlocker()).toBeDefined();
		send(encodeMessageFrame({ jsonrpc: "2.0", method: "fake/release" }));
		expect(await reply.promise).toContain("finished");
		expect(table.upgradeBlocker()).toBeUndefined();

		// Push-only servers leave no outstanding request while the tool waits for a report.
		const lsp = {
			proc: {
				sharedMux: true,
				stdin: {
					write(data: Uint8Array) {
						send(data);
						return data.byteLength;
					},
					flush() {},
				},
			},
			writeQueue: Promise.resolve(),
			diagnostics: new Map(),
			diagnosticsVersion: 0,
		} as unknown as LspClient;
		const uri = "file:///test.ts";
		const report = waitForDiagnostics(lsp, uri, { expectedDocumentVersion: 1 });
		await lsp.writeQueue;
		expect(table.upgradeBlocker()).toBeDefined();

		const cancel = new AbortController();
		const rebuild = waitForRebuiltDiagnostics(lsp, uri, {
			version: 1,
			sinceSeq: 0,
			timeoutMs: 5_000,
			signal: cancel.signal,
		});
		lsp.diagnostics.set(uri, { diagnostics: [], version: 1 });
		expect(await report).toEqual([]);
		await lsp.writeQueue;
		expect(table.upgradeBlocker()).toBeDefined();
		cancel.abort();
		await expect(rebuild).rejects.toThrow();
		await lsp.writeQueue;
		expect(table.upgradeBlocker()).toBeUndefined();
		close();
	});

	it("protects a running session process but honors passive service survival across a Unix re-exec", async () => {
		const { table, dir } = await startTable();
		const { unit } = await table.open(connection(), {
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "job",
			proc: { application: process.execPath, args: ["-e", "await Bun.stdin.text()"], env: {}, cwd: dir, pty: false },
			policy: { survive: "exec" },
		});
		expect(unit.state).toBe("running");
		expect(table.upgradeBlocker()).toBeDefined();
		await table.mode({ op: "mode", unit: unit.id, mode: "persist" });
		expect(table.upgradeBlocker() !== undefined).toBe(process.platform === "win32");
		await table.stop({ op: "stop", unit: unit.id, timeoutMs: 1_000 });
		expect(table.upgradeBlocker()).toBeUndefined();
	});
});
