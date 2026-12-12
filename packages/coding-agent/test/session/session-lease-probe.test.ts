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
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { moduleStateDir } from "../../src/daemon/paths";
import { SESSION_LEASES_KIND, type SessionOwnerInfo } from "../../src/session/move-control";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";
import { useTempAgentDir } from "../helpers/session-dirs-3";

const STORAGE = path.join(import.meta.dir, "../../src/session/session-storage.ts");
const CLI = path.join(import.meta.dir, "../../src/cli.ts");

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

describe("session lease bridge", () => {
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
