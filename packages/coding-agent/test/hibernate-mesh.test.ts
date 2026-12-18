import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "../src/config/settings";
import * as daemon from "../src/daemon/client";
import type { ModuleTunnel } from "../src/daemon/module";
import { agentsModule } from "../src/daemon/modules/agents";
import type { DaemonClient } from "../src/daemon/protocol";
import { attachClient, Link, setParking } from "../src/hibernate/link";
import { initMeshClient, meshBlocker } from "../src/hibernate/mesh-client";
import { createMeshHost } from "../src/hibernate/mesh-host";
import { InternalUrlRouter } from "../src/internal-urls/router";
import { IrcBus } from "../src/irc/bus";
import type { IrcDeliveryReceipt, IrcMessage } from "../src/irc/irc-types";
import { agentMesh, bindAgentMesh, installWorkerMeshPid, meshPid } from "../src/irc/mesh";
import { isMeshDown, lineReader, type MeshPeer, type MeshUp } from "../src/irc/mesh-protocol";
import { AgentRegistry } from "../src/registry/agent-registry";
import { cfgTaskCrossInstance } from "../src/task/settings";
import { delivered, LocalModuleDaemon } from "./fixtures/local-module-daemon";

const peerPid = process.pid + 1;
const checkpoint = { id: "root", file: "root.jsonl", cwd: process.cwd(), leaf: null };

function unexpected(): never {
	throw new Error("Mesh touched an unrelated daemon service");
}

class MeshDaemon extends LocalModuleDaemon implements DaemonClient {
	request = unexpected;
	call = unexpected;
	onCompletion = unexpected;
	onNotify = unexpected;
	onUnit = unexpected;
	close = unexpected;
}

/** Another process on the real daemon switchboard, outside the supervisor/child link. */
function peerTunnel(acknowledgeAs?: string) {
	let write: (data: Uint8Array) => void;
	const encoder = new TextEncoder();
	const emit = (message: MeshUp) => write(encoder.encode(`${JSON.stringify(message)}\n`));
	const receipts = new Map<string, PromiseWithResolvers<IrcDeliveryReceipt>>();
	const published = Promise.withResolvers<MeshPeer>();
	let self: MeshPeer | undefined;
	const received: string[] = [];
	const read = lineReader(message => {
		if (!isMeshDown(message)) return;
		if (message.t === "peer") {
			self = message.peer;
			published.resolve(message.peer);
		} else if (message.t === "roster") self = message.peers.find(peer => peer.pid === process.pid);
		else if (message.t === "receipt") receipts.get(message.id)?.resolve(message.receipt);
		else {
			received.push(`${message.fromPid}/${message.from}: ${message.body}`);
			emit({ t: "receipt", id: message.id, receipt: { to: acknowledgeAs ?? message.to, outcome: "woken" } });
		}
	});
	const tunnel: ModuleTunnel = {
		client: { pid: peerPid, connectionId: "peer", build: "test" },
		start(onData) {
			write = onData;
		},
		send(data) {
			read(typeof data === "string" ? encoder.encode(data) : data);
			return true;
		},
		close() {},
		drained: () => Promise.resolve(),
	};
	return {
		tunnel,
		published: published.promise,
		received,
		get self() {
			return self;
		},
		advertise(project: string, title: string) {
			emit({ t: "state", state: { project, title, status: "idle", sessionFile: null, agents: [] } });
		},
		async send(body: string, progress = false, to = "Main") {
			const id = crypto.randomUUID();
			const receipt = Promise.withResolvers<IrcDeliveryReceipt>();
			receipts.set(id, receipt);
			emit({ t: "send", id, toPid: process.pid, from: "Writer", to, body, progress });
			try {
				return await receipt.promise;
			} finally {
				receipts.delete(id);
			}
		},
	};
}

function setup(acknowledgeAs?: string) {
	const peer = peerTunnel(acknowledgeAs);
	const broker = new MeshDaemon({
		...agentsModule,
		async open(context, request) {
			const room = await agentsModule.open(context, request);
			await room.attach(peer.tunnel, undefined);
			return room;
		},
	});
	vi.spyOn(daemon, "daemonClient").mockResolvedValue(broker);
	const registry = new AgentRegistry();
	registry.register({ id: "Main", displayName: "Main", kind: "main", session: null, status: "idle" });
	vi.spyOn(AgentRegistry, "global").mockReturnValue(registry);
	const previous = IrcBus.existing();
	const bus = new IrcBus(registry);
	IrcBus.installGlobal(bus);
	let child: Link | undefined;
	let server: Link | undefined;
	let dispose: (() => void) | undefined;
	let failWake = false;
	let wakes = 0;
	const host = createMeshHost(async (op, payload) => {
		if (op === "mesh.deliver" && !server) {
			wakes++;
			if (failWake) {
				// A replacement can bind its settings but fail before declaring readiness.
				start(true);
				disconnect();
				throw new Error("Journal unavailable");
			}
			start(true);
			host.resumed?.();
		}
		if (!server) throw new Error("No child");
		return server.call(op, payload);
	});
	function start(enabled: boolean) {
		const up = new Link(frame => void down.receive(frame));
		const down: Link = new Link(frame => void up.receive(frame), host.handle);
		child = up;
		server = down;
		attachClient(up, wakes ? checkpoint : undefined);
		initMeshClient(up);
		const settings = Settings.isolated({ "task.crossInstance": enabled });
		const subscribe = () => () => {};
		dispose = bindAgentMesh(checkpoint.cwd, settings, {
			hydratePersistedSubagents: unexpected,
			registerSessionChangeCallback: subscribe,
			sessionManager: {
				onLocationChanged: subscribe,
				onSessionNameChanged: subscribe,
				getCwd: () => checkpoint.cwd,
				getSessionFile: () => checkpoint.file,
				getSessionId: () => checkpoint.id,
				getSessionName: () => "Workspace",
			},
		});
		return settings;
	}
	function disconnect() {
		dispose?.();
		dispose = undefined;
		child?.disconnect();
		server?.disconnect();
		child = server = undefined;
		attachClient(undefined, undefined);
	}
	return {
		bus,
		registry,
		peer,
		host,
		broker,
		start,
		get wakes() {
			return wakes;
		},
		async park(fail = false) {
			failWake = fail;
			await host.parked?.();
			setParking(true);
			disconnect();
		},
		async [Symbol.asyncDispose]() {
			disconnect();
			await host.close();
			await broker.stop();
			if (previous) IrcBus.installGlobal(previous);
			else IrcBus.resetGlobalForTests();
		},
	};
}

afterEach(() => vi.restoreAllMocks());

it("reports the supervisor address to agent:// in a worker with no direct channel", async () => {
	const router = new InternalUrlRouter();
	const settings = Settings.isolated({ "task.crossInstance": true });
	const prior = meshPid();
	try {
		installWorkerMeshPid(peerPid);
		const view = await router.resolve("agent://peers?json", { settings });
		expect(view.notes).toEqual([`This instance: ${peerPid}`]);
	} finally {
		installWorkerMeshPid(prior);
	}
});

it("keeps one address and restores peer updates without waking for roster traffic", async () => {
	await using tab = setup();
	tab.start(true);
	const self = await tab.peer.published;
	expect(self).toMatchObject({ pid: process.pid, title: "Workspace", sessionId: "root" });
	tab.peer.advertise(self.project, "Before");
	await delivered();
	expect(meshPid()).toBe(self.pid);
	expect(
		agentMesh()
			?.peers()
			.map(peer => peer.title),
	).toEqual(["Before"]);
	expect(await tab.bus.send({ from: "Main", to: String(peerPid), body: "hello" })).toEqual({
		to: String(peerPid),
		outcome: "woken",
	});
	expect(tab.peer.received).toEqual([`${self.pid}/Main: hello`]);
	await tab.park();
	tab.peer.advertise(self.project, "After");
	await delivered();
	expect(tab.wakes).toBe(0);
	expect(tab.peer.self?.status).toBe("parked");
	const inbox: IrcMessage[] = [];
	tab.bus.attachReceiver("Main", message => {
		inbox.push(message);
	});
	expect(await tab.peer.send("wake now", true)).toEqual({ to: "Main", outcome: "injected" });
	expect(tab.wakes).toBe(1);
	expect(inbox).toMatchObject([
		{ body: "wake now", from: `${peerPid}/Writer`, fromLabel: "After/Writer", progress: true },
	]);
	expect(agentMesh()?.label({ pid: peerPid })).toBe("After");
	expect(tab.broker.tunnels).toHaveLength(1);
});

it("does not turn a receipt for a different recipient into success", async () => {
	await using tab = setup("Other");
	tab.start(true);
	const self = await tab.peer.published;
	tab.peer.advertise(self.project, "Writer");
	await delivered();
	const to = `${peerPid}/Writer`;
	expect(await tab.bus.send({ from: "Main", to, body: "write" })).toMatchObject({ to, outcome: "failed" });
});

it("refuses a stale journal or a disconnected enabled mesh at park admission", async () => {
	await using tab = setup();
	tab.start(true);
	await tab.peer.published;
	await delivered();
	expect(tab.host.blocker()).toBeUndefined();
	expect(() => tab.host.check({ ...checkpoint, id: "other" })).toThrow(/session/);
	expect(() => tab.host.check({ ...checkpoint, cwd: "different" })).toThrow(/session/);
	tab.broker.tunnels[0].close();
	expect(tab.host.blocker()).toMatch(/unavailable/i);
	expect((await tab.peer.send("after drop")).outcome).toBe("failed");
});

it("never acknowledges an unavailable wake or a refused local hand-off as delivered", async () => {
	await using tab = setup();
	tab.start(true);
	await tab.peer.published;
	await tab.park(true);
	expect(await tab.peer.send("lost")).toMatchObject({ outcome: "failed", error: "Journal unavailable" });
	expect(tab.bus.unreadCount("Main")).toBe(0);
	tab.start(true);
	tab.host.resumed?.();
	const handoff = Promise.withResolvers<void>();
	const entered = Promise.withResolvers<void>();
	tab.bus.attachReceiver("Main", () => {
		entered.resolve();
		return handoff.promise;
	});
	const retry = tab.peer.send("retry");
	await entered.promise;
	expect(tab.host.blocker()).toMatch(/in flight/i);
	handoff.reject(new Error("refused here"));
	expect(await retry).toMatchObject({ outcome: "failed", error: "refused here" });
	expect(tab.host.blocker()).toBeUndefined();
	expect(tab.broker.tunnels).toHaveLength(1);
});

it("keeps the unattended wake budget across child replacement and honors user attendance", async () => {
	await using tab = setup();
	tab.start(true);
	const self = await tab.peer.published;
	tab.peer.advertise(self.project, "Writer");
	const detach = tab.bus.attachReceiver("Main", () => {});
	for (let n = 0; n < 20; n++) expect((await tab.peer.send("ask")).outcome).toBe("injected");
	await tab.bus.send({ from: "Main", to: String(peerPid), body: "answer" });
	detach();
	await tab.park();
	expect((await tab.peer.send("over budget")).outcome).toBe("failed");
	expect(tab.wakes).toBe(0);
	tab.start(true);
	tab.host.resumed?.();
	tab.bus.attachReceiver("Main", () => {});
	// A budget reset by the replacement would inject this; the supervisor's retained budget still refuses it.
	const kept = await tab.peer.send("still over budget");
	expect(kept.outcome).toBe("failed");
	expect(kept.error).toMatch(/until its user types/);
	agentMesh()?.noteUserInput();
	expect((await tab.peer.send("attended")).outcome).toBe("injected");
});

it("leaves the room if the replacement disables messaging", async () => {
	await using tab = setup();
	tab.start(true);
	await tab.peer.published;
	await tab.park();
	tab.start(false);
	tab.host.resumed?.();
	await delivered();
	expect(tab.peer.self).toBeUndefined();
	expect((await tab.peer.send("disabled")).outcome).toBe("failed");
	expect(tab.wakes).toBe(0);
});

it("does not join when disabled and follows changes to the live setting", async () => {
	await using tab = setup();
	const settings = tab.start(false);
	await delivered();
	expect(tab.broker.tunnels).toHaveLength(0);
	cfgTaskCrossInstance.override(settings, true);
	await tab.peer.published;
	cfgTaskCrossInstance.override(settings, false);
	await delivered();
	expect(tab.peer.self).toBeUndefined();
	expect((await tab.peer.send("switched off")).outcome).toBe("failed");
});

it("blocks even a mesh-disabled park while mail or a running subagent needs the process", async () => {
	await using tab = setup();
	tab.start(false);
	await delivered();
	expect(meshBlocker()).toBeUndefined();
	tab.bus.park({ from: "Writer", to: "Main", body: "save me" });
	expect(meshBlocker()).toMatch(/mail/i);
	expect(tab.bus.take("Main")?.body).toBe("save me");
	expect(meshBlocker()).toBeUndefined();
	tab.registry.register({ id: "Writer", kind: "sub", displayName: "Writer", session: null, status: "running" });
	expect(meshBlocker()).toMatch(/subagent/i);
});
