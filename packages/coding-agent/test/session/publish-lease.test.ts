import { expect, it } from "bun:test";
import * as fs from "node:fs";
import { FileSessionStorage, SessionLockError } from "@oh-my-pi/pi-coding-agent/session/session-storage";
import { getSessionsDir, TempDir } from "@oh-my-pi/pi-utils";
import { closeDaemonClient, daemonClient } from "../../src/daemon/client";
import { moduleStateDir } from "../../src/daemon/paths";
import { SESSION_LEASES_KIND } from "../../src/session/move-control";
import { IsolatedDaemon, isAlive, waitFor } from "../fixtures/daemon-harness";

it("excludes rewrites and raw appends while a different daemon connection owns the publish key", async () => {
	await using _daemon = await IsolatedDaemon.running();
	using dir = TempDir.createSync("omp-publish-lease-");
	const storage = new FileSessionStorage();
	const file = dir.join("session.jsonl");
	const params = { profile: getSessionsDir(), key: `publish:${file}` };
	storage.writeTextSync(file, "original\n");
	const writer = storage.openWriter(file);
	const peer = await daemonClient();
	expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
	try {
		expect(() => writer.appendSync!("lost\n")).toThrow(SessionLockError);
		await expect(storage.writeTextAtomic(file, "overwritten\n")).rejects.toBeInstanceOf(SessionLockError);
		await expect(writer.close()).rejects.toBeInstanceOf(SessionLockError);
		expect(fs.readFileSync(file, "utf8")).toBe("original\n");
	} finally {
		await peer.call(SESSION_LEASES_KIND, "release", params);
	}
	const managed = storage.openWriter(file, { managed: true });
	try {
		expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(false);
		managed.appendSync!("next\n");
		expect(fs.readFileSync(file, "utf8")).toBe("original\nnext\n");
	} finally {
		await managed.close();
	}
	expect(await peer.call(SESSION_LEASES_KIND, "claim", params)).toBe(true);
	await peer.call(SESSION_LEASES_KIND, "release", params);
	expect(fs.readdirSync(dir.path())).toEqual(["session.jsonl"]);
}, 15_000);

it("stops a managed descriptor instead of writing through a missing reservation after restart", async () => {
	await using daemon = await IsolatedDaemon.running();
	using dir = TempDir.createSync("omp-missing-grant-");
	const storage = new FileSessionStorage();
	const file = dir.join("journal.jsonl");
	storage.writeTextSync(file, "saved\n");
	const writer = storage.openWriter(file, { managed: true });
	const first = await daemonClient();
	const pid = first.welcome.daemon.pid;
	const claim = { profile: getSessionsDir(), key: `publish:${file}` };
	expect(await first.call(SESSION_LEASES_KIND, "claim", claim)).toBe(false);
	// Simulate lost runtime state without modifying the journal or the client's cached claim.
	const state = moduleStateDir(SESSION_LEASES_KIND);
	fs.renameSync(state, `${state}.lost`);
	await first.request({ op: "shutdown" });
	await closeDaemonClient();
	await waitFor(() => !isAlive(pid), "isolated daemon shutdown");
	const next = await daemonClient();
	daemon.track(next.welcome.daemon.pid);
	expect(await next.call(SESSION_LEASES_KIND, "claim", claim)).toBe(true);
	try {
		expect(() => writer.appendSync!("must not persist\n")).toThrow(/lease daemon connection was lost/);
		expect(fs.readFileSync(file, "utf8")).toBe("saved\n");
	} finally {
		await next.call(SESSION_LEASES_KIND, "release", claim);
		await expect(writer.close()).rejects.toThrow(/lease daemon connection was lost/);
	}
}, 30_000);
