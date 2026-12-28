import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { getSessionsDir } from "@oh-my-pi/pi-utils";
import { closeDaemonClient, daemonClient } from "../src/daemon/client";
import {
	cancelJournal,
	commitJournal,
	initJournalClient,
	prepareJournal,
	verifyJournal,
} from "../src/hibernate/journal-client";
import { createJournalHost } from "../src/hibernate/journal-host";
import { attachClient, type Checkpoint, Link, setParking } from "../src/hibernate/link";
import { SESSION_LEASES_KIND } from "../src/session/move-control";
import { IsolatedDaemon, isAlive, waitFor } from "./fixtures/daemon-harness";
import { useTempAgentDir } from "./helpers/session-dirs-3";

describe("hibernating a live journal", () => {
	const dirs = useTempAgentDir("omp-park-journal-");
	afterEach(() => attachClient(undefined, undefined));

	async function journal() {
		const manager = SessionManager.create(dirs.cwd);
		await manager.ensureOnDisk();
		const leaf = manager.appendMessage({ role: "user", content: "before park", timestamp: 1 });
		await manager.flush();
		const checkpoint: Checkpoint = {
			id: manager.getSessionId(),
			file: manager.getSessionFile()!,
			cwd: dirs.cwd,
			leaf,
		};
		let inbound: Link;
		const host = createJournalHost();
		const connect = (wake?: Checkpoint) => {
			const client = new Link(frame => void inbound.receive(frame));
			inbound = new Link(frame => void client.receive(frame), host.handle);
			attachClient(client, wake);
			initJournalClient(client);
		};
		connect();
		return {
			manager,
			checkpoint,
			host,
			connect,
			async park() {
				await prepareJournal(manager);
				host.check(checkpoint);
				setParking(true);
				await host.parked?.();
				commitJournal();
				manager.appendCustomEntry("late-cleanup", "must not persist");
				await manager.close();
				setParking(false);
			},
			async [Symbol.asyncDispose]() {
				setParking(false);
				cancelJournal();
				await host.close();
				await manager.close();
			},
		};
	}

	it("excludes other writers and moves through teardown, then appends on the same branch after wake", async () => {
		await using _daemon = await IsolatedDaemon.running();
		await using tab = await journal();
		const { checkpoint, host } = tab;
		const { id, file, leaf } = checkpoint;
		const before = await Bun.file(file).text();
		const peer = await daemonClient();
		const profile = getSessionsDir();
		const claim = (key: string) => peer.call(SESSION_LEASES_KIND, "claim", { profile, key });
		await tab.park();
		expect(await Bun.file(file).text()).toBe(before);
		expect(await claim(`session:${id}`)).toBe(false);
		expect(await claim(`publish:${file}`)).toBe(false);
		await expect(peer.call(SESSION_LEASES_KIND, "beginMove", { profile })).rejects.toThrow(/move/i);
		host.check(checkpoint);
		tab.connect(checkpoint);
		const restored = await SessionManager.open(file, undefined, undefined, { throwIfMissing: true });
		try {
			await verifyJournal(restored);
			expect(host.transferring()).toBe(true);
			host.resumed?.();
			expect(await claim(`session:${id}`)).toBe(false);
			expect(await claim(`publish:${file}`)).toBe(false);
			const next = restored.appendMessage({ role: "user", content: "after wake", timestamp: 2 });
			await restored.flush();
			expect(restored.getSessionFile()).toBe(file);
			expect(restored.getSessionId()).toBe(id);
			expect(restored.getEntry(next)?.parentId).toBe(leaf);
			expect(await Bun.file(file).text()).toContain("after wake");
		} finally {
			await restored.close();
		}
		expect(await claim(`session:${id}`)).toBe(true);
		expect(await claim(`publish:${file}`)).toBe(true);
	}, 30_000);

	it("cancels an armed transfer without losing ownership and refuses an unreplayable branch", async () => {
		await using _daemon = await IsolatedDaemon.running();
		await using tab = await journal();
		const { manager, checkpoint, host } = tab;
		await prepareJournal(manager);
		expect(() => manager.appendCustomEntry("race", "not while frozen")).toThrow(/frozen/i);
		expect(() => host.check({ ...checkpoint, leaf: null })).toThrow(/checkpoint/i);
		cancelJournal();
		host.resumed?.();
		manager.appendMessage({ role: "user", content: "after cancel", timestamp: 2 });
		await manager.flush();
		expect(await Bun.file(checkpoint.file).text()).toContain("after cancel");
		manager.branch(checkpoint.leaf!);
		await expect(prepareJournal(manager)).rejects.toThrow(/branch/i);
		const peer = await daemonClient();
		const profile = getSessionsDir();
		const move = await peer.call(SESSION_LEASES_KIND, "beginMove", { profile });
		try {
			manager.appendMessage({ role: "user", content: "new branch", timestamp: 3 });
			await manager.flush();
			await expect(prepareJournal(manager)).rejects.toThrow(/move/i);
		} finally {
			await peer.call(SESSION_LEASES_KIND, "endMove", move);
		}
	}, 30_000);

	it("refuses to redirect a journal whose lease another writer claimed", async () => {
		await using _daemon = await IsolatedDaemon.running();
		await using tab = await journal();
		const { manager, checkpoint } = tab;
		await manager.close();
		const peer = await daemonClient();
		const key = `session:${checkpoint.id}`;
		expect(await peer.call(SESSION_LEASES_KIND, "claim", { profile: getSessionsDir(), key })).toBe(true);
		await expect(prepareJournal(manager)).rejects.toThrow(/another writer/i);
		expect(manager.getSessionId()).toBe(checkpoint.id);
		expect(manager.getSessionFile()).toBe(checkpoint.file);
	}, 30_000);

	it("refuses changed identity, stale leaf and externally modified bytes rather than silently forking", async () => {
		await using _daemon = await IsolatedDaemon.running();
		await using tab = await journal();
		await tab.park();
		const { checkpoint, host } = tab;
		const displaced = `${checkpoint.file}.moved`;
		fs.renameSync(checkpoint.file, displaced);
		try {
			expect(() => host.check(checkpoint)).toThrow(/ENOENT/);
			expect(host.transferring()).toBe(false);
		} finally {
			fs.renameSync(displaced, checkpoint.file);
		}
		host.check(checkpoint);
		const restored = await SessionManager.open(checkpoint.file);
		try {
			for (const change of [{ id: "other" }, { file: "other" }, { cwd: "other" }, { leaf: null }]) {
				tab.connect({ ...checkpoint, ...change });
				await expect(verifyJournal(restored)).rejects.toThrow(/checkpoint/i);
			}
			tab.connect(checkpoint);
			fs.appendFileSync(checkpoint.file, "\n");
			expect(() => host.check(checkpoint)).toThrow(/changed/i);
			await expect(verifyJournal(restored)).rejects.toThrow(/changed/i);
			expect(restored.getSessionFile()).toBe(checkpoint.file);
		} finally {
			await restored.close();
		}
	}, 30_000);

	it("keeps both reservations after daemon loss but refuses to wake on a replacement daemon", async () => {
		await using daemon = await IsolatedDaemon.running();
		await using tab = await journal();
		await tab.park();
		const { checkpoint, host } = tab;
		const first = await daemonClient();
		const pid = first.welcome.daemon.pid;
		await first.request({ op: "shutdown" });
		await closeDaemonClient();
		await waitFor(() => !isAlive(pid), "isolated daemon shutdown");
		await waitFor(() => host.blocker(), "parked daemon loss");
		expect(() => host.check(checkpoint)).toThrow(/daemon/i);
		const peer = await daemonClient();
		daemon.track(peer.welcome.daemon.pid);
		for (const key of [`session:${checkpoint.id}`, `publish:${checkpoint.file}`]) {
			expect(await peer.call(SESSION_LEASES_KIND, "claim", { profile: getSessionsDir(), key })).toBe(false);
		}
	}, 30_000);

	it("does not park a locally writable but offline journal", async () => {
		await using _daemon = await IsolatedDaemon.create();
		await using tab = await journal();
		await expect(prepareJournal(tab.manager)).rejects.toThrow(/daemon/i);
		tab.manager.appendMessage({ role: "user", content: "still active", timestamp: 2 });
		await tab.manager.flush();
		expect(await Bun.file(tab.checkpoint.file).text()).toContain("still active");
	}, 15_000);
});

// The retiring runtime puts back the console mode it started under, where Ctrl+C kills every process in the tab.
describe.skipIf(process.platform !== "win32")("hibernating in a Windows console", () => {
	const dirs = useTempAgentDir("omp-park-console-");

	it("delivers Ctrl+C to the woken session instead of killing the tab", async () => {
		await using _daemon = await IsolatedDaemon.running();
		let output = "";
		const proc = Bun.spawn({
			cmd: [process.execPath, path.join(import.meta.dir, "fixtures/hibernate-console.ts"), "supervisor", dirs.cwd],
			cwd: path.join(import.meta.dir, ".."),
			env: { ...process.env, PI_CODING_AGENT_DIR: dirs.dir },
			terminal: {
				cols: 100,
				rows: 30,
				data(_terminal, bytes) {
					output += Buffer.from(bytes).toString("utf8");
				},
			},
		});
		const shows = (text: string) => waitFor(() => output.includes(text) || proc.exitCode !== null, text);
		try {
			await shows("Type to resume");
			proc.terminal!.write("a");
			await shows("awake");
			await shows("input 61");
			proc.terminal!.write("\x03");
			await shows("input 03");

			expect(output).toContain("input 03");
			expect(await proc.exited, output).toBe(0);
		} finally {
			if (proc.exitCode === null) proc.kill();
			await proc.exited;
			proc.terminal!.close();
		}
	}, 60_000);
});
