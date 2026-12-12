import { describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { loadEntriesFromFile } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	FileSessionStorage,
	isSessionLeaseHeld,
	probeSessionLeases,
	tryAcquireSessionLease,
} from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { daemonBuildId } from "../../src/daemon/build";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { daemonEndpoint, moduleStateDir } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { useTempAgentDir } from "../helpers/session-dirs-3";

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");
const NATIVES = Bun.resolveSync("@oh-my-pi/pi-natives", import.meta.dir);

/** A separate realm holding a draft claim, with no journal on disk, until stdin closes or it crashes. */
async function owner(id: string, dir: TempDir) {
	const file = dir.join("draft.jsonl");
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { FileSessionStorage } from ${JSON.stringify(STORAGE)};
const [id, file, cwd] = process.argv.slice(-3);
const release = new FileSessionStorage().claimSession(id, file, { draftCwd: cwd, draftDirectories: [cwd] });
process.stdout.write(release ? "held" : "refused");
for await (const _ of console) {}
release?.();`,
			id,
			file,
			dir.path(),
		],
		{ env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "held") {
		child.stdin.end();
		throw new Error(`Could not claim draft: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

/**
 * A stand-in for a daemon on its way out on this runtime dir's endpoint, until killed: it welcomes
 * clients and refuses every request as restarting, refuses every hello as shutting down, or drops
 * the connection on the first request after the hello. It runs in its own process because a
 * synchronous lease claim blocks this thread while it waits.
 */
async function exitingDaemon(refuse: "request" | "hello" | "drop") {
	const welcome: DaemonWelcome = {
		v: DAEMON_PROTOCOL_VERSION,
		daemon: { pid: process.pid, build: daemonBuildId(), startedAt: Date.now() },
		caps: { [SESSION_LEASES_KIND]: SESSION_LEASES_CAPABILITY.version },
	};
	const child = Bun.spawn(
		[
			process.execPath,
			"-e",
			`
import { IpcServer } from ${JSON.stringify(NATIVES)};
const [endpoint, refuse, welcome] = process.argv.slice(-3);
await IpcServer.listen(endpoint, { framing: "lines" }, conn => {
	let welcomed = false;
	conn.start(line => {
		if (refuse === "hello") {
			conn.send(JSON.stringify({ error: "Daemon is shutting down" }));
			conn.end();
		} else if (welcomed && refuse === "drop") {
			conn.end();
		} else if (welcomed) {
			conn.send(JSON.stringify({ id: JSON.parse(line).id, ok: false, error: "Daemon is restarting" }));
		} else {
			welcomed = true;
			conn.send(welcome);
		}
	}, () => {});
});
process.stdout.write("ready");
for await (const _ of console) {}`,
			daemonEndpoint(),
			refuse,
			JSON.stringify(welcome),
		],
		{ stdin: "pipe", stdout: "pipe", stderr: "pipe" },
	);
	const { value } = await child.stdout.getReader().read();
	if (new TextDecoder().decode(value) !== "ready") {
		child.kill();
		throw new Error(`Stand-in daemon did not start: ${await new Response(child.stderr).text()}`);
	}
	return child;
}

describe("session lease bridge", () => {
	it.each(["request", "hello", "drop"] as const)(
		"handles an exiting daemon (%s) promptly and claims with the successor",
		async refuse => {
			await using daemon = await IsolatedDaemon.create();
			const id = Bun.randomUUIDv7();
			const exiting = await exitingDaemon(refuse);
			const started = performance.now();
			let lease = await Promise.try(() => {
				// A refused hello found no daemon or reservations. Once welcomed, never turn
				// a failed listener request into permission to write offline.
				if (refuse === "hello") return tryAcquireSessionLease(id);
				const reason = refuse === "request" ? "Daemon is restarting" : /Daemon (?:client|connection) closed/;
				expect(() => tryAcquireSessionLease(id)).toThrow(reason);
			}).finally(() => {
				exiting.kill("SIGKILL");
				return exiting.exited;
			});
			try {
				expect(performance.now() - started).toBeLessThan(5_000);
				const peer = await daemonClient();
				daemon.track(peer.welcome.daemon.pid);
				if (refuse !== "hello") lease = tryAcquireSessionLease(id);
				expect(lease).not.toBeNull();
				const params = { profile: getSessionsDir(), ids: [id] };
				await waitFor(
					async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
					"lease registration with the successor",
				);
				lease!.assertHeld();
			} finally {
				lease?.release();
			}
		},
		30_000,
	);

	it("keeps same-realm claims refcounted but takes no cross-process lock offline", async () => {
		await using _daemon = await IsolatedDaemon.create(); // Deliberately never started.
		using dir = TempDir.createSync("omp-lease-offline-");
		const storage = new FileSessionStorage();
		const id = Bun.randomUUIDv7();
		const child = await owner(id, dir);
		try {
			expect(isSessionLeaseHeld(id)).toBe(false);
			const first = storage.claimSession(id, dir.join("draft.jsonl"), { draftCwd: dir.path() });
			const second = storage.claimSession(id, dir.join("draft.jsonl"));
			expect(first).not.toBeNull();
			expect(second).not.toBeNull();
			first!();
			expect(tryAcquireSessionLease(id)).toBeNull();
			second!();
			expect(isSessionLeaseHeld(id)).toBe(false);
			expect(fs.readdirSync(dir.path())).toEqual([]);
		} finally {
			child.stdin.end();
			await child.exited;
		}
	}, 15_000);

	it("enrolls an already-open idle draft when its daemon starts later", async () => {
		await using daemon = await IsolatedDaemon.create();
		using dir = TempDir.createSync("omp-lease-late-daemon-");
		const id = Bun.randomUUIDv7();
		const storage = new FileSessionStorage();
		const file = dir.join("draft.jsonl");
		const release = storage.claimSession(id, file, { draftCwd: dir.path() });
		expect(release).not.toBeNull();
		try {
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"offline draft enrollment",
			);
			const newCwd = dir.join("new");
			storage.updateSessionOwner(id, file, { draftCwd: newCwd, draftDirectories: [] });
			const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: params.profile },
			);
			try {
				expect(owners).toContainEqual({ id, file, cwd: newCwd, directories: [] });
				expect(() =>
					storage.updateSessionOwner(id, file, { draftCwd: dir.path(), draftDirectories: [] }),
				).toThrow();
			} finally {
				await peer.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			release!();
		}
	}, 15_000);

	it("exposes draft owners, refuses contention and fenced claims, and reclaims a crashed owner's lease", async () => {
		await using _daemon = await IsolatedDaemon.running();
		using dir = TempDir.createSync("omp-lease-broker-");
		const id = "held with spaces/../x";
		const child = await owner(id, dir);
		try {
			expect(probeSessionLeases(["", "free", id])).toEqual({ held: [id], unknown: [] });
			expect(tryAcquireSessionLease(id)).toBeNull();
			const result = Bun.spawnSync([process.execPath, CLI, "session", "lease", "--json", "--", id, "free"], {
				env: process.env,
			});
			expect(result.exitCode, result.stderr.toString()).toBe(0);
			expect(JSON.parse(result.stdout.toString())).toEqual({ held: [id], unknown: [] });
			const client = await daemonClient();
			const { token, owners } = await client.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile: getSessionsDir() },
			);
			try {
				expect(owners).toContainEqual({
					id,
					file: dir.join("draft.jsonl"),
					cwd: dir.path(),
					directories: [dir.path()],
				});
				expect(() => tryAcquireSessionLease("fenced")).toThrow();
				// The draft claim is a bare storage owner, not a movable SessionManager.
				// Its realm must receive the freeze and return that refusal over the control connection.
				await expect(client.call(SESSION_LEASES_KIND, "freeze", { token, ids: [id] })).rejects.toThrow(
					"uncooperative session holder",
				);
			} finally {
				await client.call(SESSION_LEASES_KIND, "endMove", { token });
			}
		} finally {
			child.kill("SIGKILL");
			await child.exited;
		}
		await waitFor(() => isSessionLeaseHeld(id) === false, "crashed draft lease release");
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);

	it("retains a live claim across daemon replacement and releases it on the successor", async () => {
		await using daemon = await IsolatedDaemon.running();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		try {
			process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
			await closeDaemonClient();
			const peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			const params = { profile: getSessionsDir(), ids: [id] };
			await waitFor(
				async () => (await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", params))[0],
				"the claim on the next daemon",
			);
			lease!.assertHeld();
		} finally {
			lease!.release();
		}
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);

	it("releases a lost claim locally but fences writes when daemon reservations are gone", async () => {
		await using _daemon = await IsolatedDaemon.running();
		const id = Bun.randomUUIDv7();
		const lease = tryAcquireSessionLease(id);
		expect(lease).not.toBeNull();
		// Killing the daemon alone is recoverable. Remove its reservations to force terminal loss.
		const state = moduleStateDir(SESSION_LEASES_KIND);
		fs.renameSync(state, `${state}.lost`);
		process.kill((await daemonClient()).welcome.daemon.pid, "SIGKILL");
		await waitFor(() => {
			try {
				lease!.assertHeld();
				return false;
			} catch (error) {
				return error instanceof Error && error.message.includes("connection was lost");
			}
		}, "lease connection loss");
		// The daemon dropped the claim with the connection; a session close must not fail on it (#22618).
		lease!.release();
		const next = tryAcquireSessionLease(id);
		expect(next).not.toBeNull();
		next!.release();
	}, 30_000);
});

describe("managed session writer", () => {
	const dirs = useTempAgentDir("omp-lease-restart-");

	it("refuses appends and rewrites when a fresh bridge cannot recover the cached session claims", async () => {
		await using daemon = await IsolatedDaemon.running();
		const first = await daemonClient();
		const profile = getSessionsDir();
		const appender = SessionManager.create(dirs.cwd);
		const rewriter = SessionManager.create(dirs.cwd);
		const journals = [appender, rewriter];
		for (const journal of journals) {
			await journal.ensureOnDisk();
			const key = `session:${journal.getSessionId()}`;
			expect(await first.call(SESSION_LEASES_KIND, "claim", { profile, key })).toBe(false);
		}
		const file = appender.getSessionFile()!;
		const saved = fs.readFileSync(file, "utf8");
		// Lose only the daemon's reservations. Neither manager has opened an append descriptor.
		const state = moduleStateDir(SESSION_LEASES_KIND);
		fs.renameSync(state, `${state}.lost`);
		await first.request({ op: "shutdown" });
		await closeDaemonClient();
		await waitFor(() => !isAlive(first.welcome.daemon.pid), "isolated daemon shutdown");
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		for (const journal of journals) {
			const id = journal.getSessionId();
			const session = { id, file: journal.getSessionFile()! };
			expect(await peer.call(SESSION_LEASES_KIND, "claim", { profile, key: `session:${id}`, session })).toBe(true);
		}
		// A failing old bridge would reject even an unguarded publish. Wait for a working replacement.
		const marker = Bun.randomUUIDv7();
		await peer.call(SESSION_LEASES_KIND, "claim", { profile, key: `session:${marker}` });
		await waitFor(() => isSessionLeaseHeld(marker) === true, "fresh lease bridge");
		const lost = /lease daemon connection was lost/;
		try {
			appender.appendMessage({ role: "user", content: "not ours", timestamp: 1 });
			await expect(appender.flush()).rejects.toThrow(lost);
			// The retry takes the synchronous full-rewrite path.
			appender.appendMessage({ role: "user", content: "still not ours", timestamp: 2 });
			await expect(appender.flush()).rejects.toThrow(lost);
			expect(fs.readFileSync(file, "utf8")).toBe(saved);
			await expect(rewriter.rewriteEntries()).rejects.toThrow(lost);
		} finally {
			for (const journal of journals) await expect(journal.close()).rejects.toThrow(lost);
		}
	}, 30_000);

	it("keeps writing, excludes other owners and honors move freezes after daemon replacement", async () => {
		await using daemon = await IsolatedDaemon.running();
		let peer = await daemonClient();
		const firstPid = peer.welcome.daemon.pid;
		const journal = SessionManager.create(dirs.cwd);
		const id = journal.getSessionId();
		const file = journal.getSessionFile()!;
		const profile = getSessionsDir();
		const claims = [
			{ profile, key: `session:${id}` },
			{ profile, key: `publish:${file}` },
		];
		const append = (content: string, timestamp: number) => {
			journal.appendMessage({ role: "user", content, timestamp });
		};
		try {
			await journal.ensureOnDisk();
			append("before restart", 1);
			await journal.flush();
			// Both the session and its open append descriptor must already belong to the worker.
			for (const claim of claims) expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(false);

			const closingId = Bun.randomUUIDv7();
			const closing = tryAcquireSessionLease(closingId);
			expect(closing).not.toBeNull();
			process.kill(firstPid, "SIGKILL");
			await closeDaemonClient();
			await waitFor(() => !isAlive(firstPid), "private session daemon exit", 5_000);
			closing!.release();
			peer = await daemonClient();
			daemon.track(peer.welcome.daemon.pid);
			expect(peer.welcome.daemon.pid).not.toBe(firstPid);
			const released = { profile, key: `session:${closingId}` };
			expect(await peer.call(SESSION_LEASES_KIND, "claim", released)).toBe(true);
			await peer.call(SESSION_LEASES_KIND, "release", released);

			append("after restart", 2);
			await journal.flush();
			for (const claim of claims) expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(false);

			const { token, owners } = await peer.call<{ token: string; owners: SessionOwnerInfo[] }>(
				SESSION_LEASES_KIND,
				"beginMove",
				{ profile },
			);
			try {
				expect(owners).toContainEqual({ id, file, cwd: dirs.cwd, directories: [] });
				const signal = AbortSignal.timeout(5_000);
				await peer.call(SESSION_LEASES_KIND, "freeze", { token, ids: [id] }, { signal });
				expect(() => append("blocked", 3)).toThrow("frozen");
			} finally {
				await peer.call(SESSION_LEASES_KIND, "endMove", { token }, { signal: AbortSignal.timeout(5_000) });
			}
			append("after thaw", 4);
		} finally {
			await journal.close();
		}
		const entries = await loadEntriesFromFile(file);
		const turns = entries.flatMap(entry =>
			entry.type === "message" && entry.message.role === "user" ? [entry.message.content] : [],
		);
		expect(turns).toEqual(["before restart", "after restart", "after thaw"]);
		for (const claim of claims) {
			expect(await peer.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
			await peer.call(SESSION_LEASES_KIND, "release", claim);
		}
	}, 30_000);
});
