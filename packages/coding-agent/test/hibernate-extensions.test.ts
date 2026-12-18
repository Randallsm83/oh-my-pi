import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import { createAutoresearchExtension } from "@oh-my-pi/pi-coding-agent/autoresearch";
import { ExtensionRuntime, loadExtensionFromFactory } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/loader";
import type { ExtensionHibernationStatus } from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import {
	bindExtensionIdle,
	bindExtensionSession,
	extensionsBlocker,
	initExtensionsClient,
	prepareExtensions,
} from "@oh-my-pi/pi-coding-agent/hibernate/extensions-client";
import { createExtensionsHost } from "@oh-my-pi/pi-coding-agent/hibernate/extensions-host";
import { attachClient, Link, setParking } from "@oh-my-pi/pi-coding-agent/hibernate/link";
import { createWarpEventBridgeExtension } from "@oh-my-pi/pi-coding-agent/modes/warp-events";
import { EventBus } from "@oh-my-pi/pi-coding-agent/utils/event-bus";
import { TempDir } from "@oh-my-pi/pi-utils";

afterEach(() => {
	attachClient(undefined, undefined);
	vi.useRealTimers();
});

describe("extension hibernation", () => {
	it("allows bundled bridges but vetoes busy, throwing and newly loaded unknown inline extensions", async () => {
		const runtime = new ExtensionRuntime();
		const bus = new EventBus();
		const cwd = process.cwd();
		const client: Link = new Link(frame => void host.receive(frame));
		const host: Link = new Link(frame => void client.receive(frame));
		attachClient(client, undefined);
		initExtensionsClient(client);
		let busy = true;
		let throwing = false;
		const extensions = [
			await loadExtensionFromFactory(createAutoresearchExtension, cwd, bus, runtime, "<inline-0>"),
			await loadExtensionFromFactory(createWarpEventBridgeExtension(), cwd, bus, runtime, "<inline-1>"),
			await loadExtensionFromFactory(
				api => {
					api.registerHibernation?.({
						blocker() {
							if (throwing) throw new Error("cannot inspect job");
							return busy ? "writing" : undefined;
						},
					});
				},
				cwd,
				bus,
				runtime,
				"worker",
			),
		];
		bindExtensionSession(() => ({ extensions, sessionId: "session", busy: false }));
		await host.call("extensions.ready");
		expect(extensionsBlocker()).toContain("writing");
		busy = false;
		throwing = true;
		expect(extensionsBlocker()).toContain("worker");
		throwing = false;
		expect(extensionsBlocker()).toBeUndefined();
		extensions.push(await loadExtensionFromFactory(() => {}, cwd, bus, runtime, "<inline-2>"));
		expect(extensionsBlocker()).toContain("<inline-2>");
	});

	it("lets an unregistered extension park only when the user vouched for its path, and names it otherwise", async () => {
		const runtime = new ExtensionRuntime();
		const bus = new EventBus();
		const client: Link = new Link(frame => void host.receive(frame));
		const host: Link = new Link(frame => void client.receive(frame));
		attachClient(client, undefined);
		initExtensionsClient(client);
		const vendor = "C:\\Users\\me\\.omp\\plugins\\cache\\plugins\\pack___pack___1.2.3\\pi-extension\\index.js";
		const extensions = [await loadExtensionFromFactory(() => {}, process.cwd(), bus, runtime, vendor)];
		bindExtensionSession(() => ({ extensions, sessionId: "session", busy: false }));
		await host.call("extensions.ready");
		const saved = process.env.OMP_HIBERNATE_SAFE_EXTENSIONS;
		try {
			delete process.env.OMP_HIBERNATE_SAFE_EXTENSIONS;
			expect(extensionsBlocker()).toContain("pack___pack___1.2.3/pi-extension/index.js");
			process.env.OMP_HIBERNATE_SAFE_EXTENSIONS = "**/other___*/**;**/pack___pack___*/hooks/index.js";
			expect(extensionsBlocker()).toContain("hibernation not supported");
			process.env.OMP_HIBERNATE_SAFE_EXTENSIONS =
				"**/other___*/**; **/plugins/pack___pack___*/pi-extension/index.js";
			expect(extensionsBlocker()).toBeUndefined();
		} finally {
			if (saved === undefined) delete process.env.OMP_HIBERNATE_SAFE_EXTENSIONS;
			else process.env.OMP_HIBERNATE_SAFE_EXTENSIONS = saved;
		}
	});

	it("holds delivery across commit, resumes once after a veto, and rejects a stale snapshot", async () => {
		const runtime = new ExtensionRuntime();
		const bus = new EventBus();
		const cwd = process.cwd();
		const part = createExtensionsHost(async op => host.call(op));
		const client: Link = new Link(frame => void host.receive(frame));
		const host: Link = new Link(frame => void client.receive(frame), part.handle);
		let status: ExtensionHibernationStatus | undefined;
		let activations = 0;
		let sessionId = "old";
		const load = () =>
			loadExtensionFromFactory(
				api => {
					status = api.registerHibernation?.({ onReady: () => activations++ });
				},
				cwd,
				bus,
				runtime,
			);
		await load();
		expect(status).toBeUndefined();
		attachClient(client, undefined);
		initExtensionsClient(client);
		const extensions = [await load()];
		bindExtensionSession(() => ({ extensions, sessionId, busy: false }));
		expect(status?.isActive()).toBe(false);
		await host.call("extensions.ready");
		expect(status?.isActive()).toBe(true);
		expect(status?.isSettled()).toBe(false);
		let submitted = true;
		bindExtensionIdle(() => !submitted);
		expect(status?.isSettled()).toBe(false);
		submitted = false;
		expect(status?.isSettled()).toBe(true);
		await prepareExtensions();
		expect(status?.isActive()).toBe(false);
		expect(status?.isSettled()).toBe(false);
		sessionId = "new";
		expect(extensionsBlocker()).toBeDefined();
		await host.call("extensions.ready");
		await host.call("extensions.wake");
		expect(activations).toBe(2);
		expect(status?.isActive()).toBe(true);
		setParking(true);
		expect(status?.isActive()).toBe(false);
		await part.close();
	});

	it("keeps a parked lease fresh and coalesces wakeups without consuming inbox files", async () => {
		using dir = TempDir.createSync("omp-extension-wake-");
		const directory = dir.join("queue");
		const file = dir.join("owner.json");
		const source = { directory, suffix: ".letter", pollMs: 250, heartbeat: { file, intervalMs: 500 } };
		const operations: string[] = [];
		const waking = Promise.withResolvers<void>();
		const part = createExtensionsHost(async op => {
			operations.push(op);
			if (op === "extensions.wake") await waking.promise;
		});
		fs.writeFileSync(file, JSON.stringify({ pid: 42, updatedAt: 1, name: "tab" }));
		vi.useFakeTimers();
		try {
			await part.handle("extensions.prepare", { sessionId: "s", pid: 42, sources: [source] });
			await part.parked?.();
			const first = await Bun.file(file).json();
			expect(first).toMatchObject({ pid: process.pid, name: "tab" });
			fs.mkdirSync(directory);
			fs.writeFileSync(dir.join("queue", "1.letter.tmp"), "pending");
			vi.advanceTimersByTime(500);
			expect((await Bun.file(file).json()).updatedAt).toBeGreaterThan(first.updatedAt);
			expect(operations).toEqual([]);
			fs.renameSync(dir.join("queue", "1.letter.tmp"), dir.join("queue", "1.letter"));
			fs.writeFileSync(dir.join("queue", "2.letter"), "second");
			vi.advanceTimersByTime(1_000);
			expect(operations).toEqual(["extensions.wake"]);
			expect(await Bun.file(dir.join("queue", "1.letter")).text()).toBe("pending");
			expect(await Bun.file(dir.join("queue", "2.letter")).text()).toBe("second");
			part.resumed?.();
			fs.writeFileSync(file, JSON.stringify({ pid: 43, updatedAt: 2 }));
			vi.advanceTimersByTime(1_000);
		} finally {
			waking.resolve();
			await part.close();
		}
		expect(await Bun.file(file).json()).toEqual({ pid: 43, updatedAt: 2 });
	});

	it("refuses a foreign heartbeat and removes only its own parked presence on final exit", async () => {
		using dir = TempDir.createSync("omp-extension-owner-");
		const file = dir.join("owner.json");
		const source = { directory: dir.path(), suffix: ".letter", pollMs: 250, heartbeat: { file, intervalMs: 500 } };
		const part = createExtensionsHost(async () => {});
		fs.writeFileSync(file, JSON.stringify({ pid: 42, updatedAt: 1 }));
		const payload = { sessionId: "s", pid: 43, sources: [source] };
		try {
			await expect(part.handle("extensions.prepare", payload)).rejects.toThrow(/owner/i);
			expect(await Bun.file(file).json()).toEqual({ pid: 42, updatedAt: 1 });
			await part.handle("extensions.prepare", { ...payload, pid: 42 });
			expect(() => part.check({ id: "other", file: "other.jsonl", cwd: dir.path(), leaf: null })).toThrow(
				/session/i,
			);
			await part.parked?.();
			expect((await Bun.file(file).json()).pid).toBe(process.pid);
		} finally {
			await part.close();
		}
		expect(await Bun.file(file).exists()).toBe(false);
	});
});
