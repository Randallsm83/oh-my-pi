/**
 * Instance side of the agent mesh (see `mesh-protocol.ts`): joins the
 * daemon's global room, mirrors its roster, sends messages to agents of other
 * omp instances (any project) and hands theirs to the local {@link IrcBus}.
 *
 * Bound to the interactive or RPC main session's settings by {@link bindAgentMesh};
 * without a daemon (or one lacking the `agents` module) the mesh stays empty
 * and every remote send fails with a clear receipt.
 */
import type { IrcDeliveryReceipt } from "./irc-types";
import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import { canonicalProjectDir, daemonClient } from "../daemon/client";
import { type DaemonClient, type DaemonTunnel, GLOBAL_SCOPE } from "../daemon/protocol";
import { MAIN_AGENT_ID } from "../registry/agent-hub-types";
import {
	AGENT_MESH_KIND,
	AGENT_MESH_ROOM_KEY,
	AGENT_MESH_VERSION,
	type DeliverMeshMessage,
	formatPeerAddress,
	lineReader,
	type MeshDown,
	type MeshPeer,
	type MeshState,
	type MeshUpdate,
	type MeshUp,
	type PeerAddress,
} from "./mesh-protocol";

/** Wakes one remote instance may cause here per {@link WAKE_WINDOW_MS}; beyond it, sends are refused. */
const WAKE_BUDGET = 20;
const WAKE_WINDOW_MS = 10 * 60_000;

/**
 * Per-peer wake budget. Bounds how long two instances can keep waking each
 * other unattended: ping-pong between models stops at the budget instead of
 * running forever. A person typing here attends the conversations this
 * instance took part in, so those peers' budgets start over.
 */
export class WakeBudget {
	readonly #wakes = new Map<number, number[]>();
	/** When this instance last messaged each peer. */
	readonly #sentTo = new Map<number, number>();

	/** Count one message from `pid`; false once its budget for the window is spent. */
	spend(pid: number, now = Date.now()): boolean {
		const recent = (this.#wakes.get(pid) ?? []).filter(at => now - at < WAKE_WINDOW_MS);
		if (recent.length >= WAKE_BUDGET) {
			this.#wakes.set(pid, recent);
			return false;
		}
		recent.push(now);
		this.#wakes.set(pid, recent);
		return true;
	}

	/** Record a message from this instance to `pid`. */
	sent(pid: number, now = Date.now()): void {
		this.#sentTo.set(pid, now);
	}

	/**
	 * User input arrived here: reset the budgets of peers this instance messaged
	 * within the window. A peer it never answered keeps its count.
	 */
	attended(now = Date.now()): void {
		for (const [pid, at] of this.#sentTo) {
			if (now - at < WAKE_WINDOW_MS) this.#wakes.delete(pid);
			else this.#sentTo.delete(pid);
		}
	}
}

const RECEIPT_TIMEOUT_MS = 40_000;
const REJOIN_DELAY_MS = 1_000;

/** The synchronous view used by agent://, mentions and wait, in either process. */
export class MeshRoster {
	#pid: number;
	#project: string | undefined;
	readonly #peers = new Map<number, MeshPeer>();

	constructor(pid: number) {
		this.#pid = pid;
	}

	get pid(): number {
		return this.#pid;
	}

	updateRoster(pid: number, project: string | undefined, update: MeshUpdate): void {
		this.#pid = pid;
		this.#project = project;
		if (update.t === "roster") {
			this.#peers.clear();
			for (const peer of update.peers) if (peer.pid !== pid) this.#peers.set(peer.pid, peer);
		} else if (update.peer.pid !== pid) {
			this.#peers.set(update.peer.pid, update.peer);
		}
	}

	/** Canonical project directory this instance advertises; undefined until it first joins. */
	get project(): string | undefined {
		return this.#project;
	}

	/** Live instances in this project, or in every project with `allProjects`; this one excluded. */
	peers(options?: { allProjects?: boolean }): MeshPeer[] {
		const peers = [...this.#peers.values()];
		return options?.allProjects ? peers : peers.filter(peer => peer.project === this.#project);
	}

	/** A live instance by pid, whatever its project. */
	peer(pid: number): MeshPeer | undefined {
		return this.#peers.get(pid);
	}

	/**
	 * Display name of a remote agent: its instance's session title in place of
	 * the pid (`<title>/<id>` for a subagent). Undefined while that instance has
	 * no title; messages still address {@link formatPeerAddress}.
	 */
	label(address: PeerAddress): string | undefined {
		const title = this.peer(address.pid)?.title;
		if (!title) return undefined;
		return address.id ? `${title}/${address.id}` : title;
	}
}

/** One daemon membership, owned by the interactive process or by its restart supervisor. */
export class AgentMesh extends MeshRoster {
	#state: MeshState;
	readonly #receive: DeliverMeshMessage;
	readonly #rosterChanged?: (update: MeshUpdate) => void;
	readonly #lifetime = new AbortController();
	#unsubscribeReconnect?: () => void;
	#client: DaemonClient | undefined;
	#tunnel: DaemonTunnel | undefined;
	#lease: string | undefined;
	#joining: Promise<void> | undefined;
	#retry?: NodeJS.Timeout;
	readonly #pending = new Map<string, { resolve: (receipt: IrcDeliveryReceipt) => void; timer: NodeJS.Timeout }>();
	readonly #wakes = new WakeBudget();

	constructor(state: MeshState, receive: DeliverMeshMessage, rosterChanged?: (update: MeshUpdate) => void) {
		super(process.pid);
		this.#state = state;
		this.#receive = receive;
		this.#rosterChanged = rosterChanged;
		this.#rejoin();
	}

	get connected(): boolean {
		return this.#tunnel !== undefined;
	}

	get awaitingReceipt(): boolean {
		return this.#pending.size > 0;
	}

	/** Deliver `body` from local agent `from` to a remote agent; resolves with the recipient's receipt. */
	send(to: PeerAddress, from: string, body: string, progress?: boolean): Promise<IrcDeliveryReceipt> {
		const address = formatPeerAddress(to);
		const recipient = to.id ?? MAIN_AGENT_ID;
		const tunnel = this.#tunnel;
		if (!tunnel)
			return Promise.resolve({ to: address, outcome: "failed", error: "Not connected to the agent mesh." });
		if (!this.peer(to.pid)) {
			return Promise.resolve({
				to: address,
				outcome: "failed",
				error: `No live omp instance with pid ${to.pid}.`,
			});
		}
		this.#wakes.sent(to.pid);
		const id = crypto.randomUUID();
		const { promise, resolve } = Promise.withResolvers<IrcDeliveryReceipt>();
		const timer = setTimeout(() => {
			if (this.#pending.delete(id))
				resolve({ to: address, outcome: "failed", error: "Delivery unconfirmed (timed out)." });
		}, RECEIPT_TIMEOUT_MS);
		timer.unref();
		this.#pending.set(id, {
			resolve: receipt => {
				if (receipt.outcome !== "failed" && receipt.to !== recipient) {
					resolve({ to: address, outcome: "failed", error: "Unexpected mesh receipt recipient." });
				} else {
					resolve({ ...receipt, to: address });
				}
			},
			timer,
		});
		this.#emit({
			t: "send",
			id,
			toPid: to.pid,
			to: recipient,
			from,
			body,
			...(progress ? { progress } : {}),
		});
		return promise;
	}

	/** A person submitted input to this instance; see {@link WakeBudget.attended}. */
	noteUserInput(): void {
		this.#wakes.attended();
	}

	/** Leave the room and dispose subscriptions and pending deliveries. */
	stop(): void {
		this.#lifetime.abort();
		clearTimeout(this.#retry);
		this.#unsubscribeReconnect?.();
		this.#tunnel?.close();
		this.#clearConnection();
	}

	#clearConnection(): void {
		this.#tunnel = undefined;
		this.#update({ t: "roster", peers: [] });
		const lease = this.#lease;
		this.#lease = undefined;
		if (lease) void this.#client?.release(lease).catch(() => {});
		for (const pending of this.#pending.values()) {
			clearTimeout(pending.timer);
			pending.resolve({ to: "", outcome: "failed", error: "Agent mesh connection closed." });
		}
		this.#pending.clear();
	}

	#rejoin(): void {
		if (this.#lifetime.signal.aborted || this.#joining || this.#tunnel) return;
		this.#joining = this.#connect()
			.catch(error => {
				logger.debug("agent mesh unavailable", { error: toError(error).message });
				// A parked tab has no session process left to rebind after a failed daemon handover.
				if (this.#rosterChanged && !this.#lifetime.signal.aborted) this.#scheduleRejoin();
			})
			.finally(() => {
				this.#joining = undefined;
			});
	}

	#scheduleRejoin(): void {
		clearTimeout(this.#retry);
		this.#retry = setTimeout(() => this.#rejoin(), REJOIN_DELAY_MS).unref();
	}

	async #connect(): Promise<void> {
		const signal = this.#lifetime.signal;
		const project = this.project ?? (await canonicalProjectDir(this.#state.project));
		this.updateRoster(this.pid, project, { t: "roster", peers: [] });
		if (signal.aborted) return;
		const client = await daemonClient();
		if (signal.aborted || client.welcome.caps[AGENT_MESH_KIND] !== AGENT_MESH_VERSION) return;
		if (!this.#client) {
			this.#client = client;
			// Leases and tunnels die with the daemon connection.
			this.#unsubscribeReconnect = client.onReconnect(() => {
				this.#tunnel?.close();
				this.#clearConnection();
				this.#rejoin();
			});
		}
		const opened = await client.open({
			kind: AGENT_MESH_KIND,
			scope: GLOBAL_SCOPE,
			key: AGENT_MESH_ROOM_KEY,
			label: "agent mesh",
		});
		this.#lease = opened.lease;
		if (signal.aborted) {
			this.#clearConnection();
			return;
		}
		let tunnel: DaemonTunnel;
		try {
			tunnel = await client.attach(opened.unit.id, undefined, signal);
		} catch (error) {
			this.#clearConnection();
			throw error;
		}
		if (signal.aborted) {
			tunnel.close();
			return;
		}
		this.#tunnel = tunnel;
		tunnel.start(
			lineReader(message => {
				// Peers of other builds share this room: tolerate what a newer protocol adds.
				if (this.#tunnel === tunnel && isRecord(message)) this.#onMessage(message as unknown as MeshDown);
			}),
			() => {
				if (this.#tunnel !== tunnel) return;
				this.#clearConnection();
				if (!signal.aborted) this.#scheduleRejoin();
			},
		);
		this.publish(this.#state);
	}

	publish(state: MeshState): void {
		this.#state = state;
		if (this.#tunnel && this.project !== undefined) {
			this.#emit({ t: "state", state: { ...state, project: this.project } });
		}
	}

	#update(update: MeshUpdate): void {
		this.updateRoster(this.pid, this.project, update);
		if (!this.#lifetime.signal.aborted) this.#rosterChanged?.(update);
	}

	#emit(message: MeshUp): void {
		this.#tunnel?.send(`${JSON.stringify(message)}\n`);
	}

	#onMessage(message: MeshDown): void {
		switch (message.t) {
			case "roster":
			case "peer":
				this.#update(message);
				return;
			case "receipt": {
				const pending = this.#pending.get(message.id);
				if (!pending) return;
				this.#pending.delete(message.id);
				clearTimeout(pending.timer);
				pending.resolve(message.receipt);
				return;
			}
			case "deliver":
				void this.#deliver(message);
				return;
		}
	}

	async #deliver(message: Extract<MeshDown, { t: "deliver" }>): Promise<void> {
		const tunnel = this.#tunnel;
		let receipt: IrcDeliveryReceipt;
		if (!message.progress && !this.#wakes.spend(message.fromPid)) {
			receipt = {
				to: message.to,
				outcome: "failed",
				error: `Refused: instance ${process.pid} accepts at most ${WAKE_BUDGET} messages per ${WAKE_WINDOW_MS / 60_000} minutes from one peer until its user types.`,
			};
		} else {
			const sender: PeerAddress = {
				pid: message.fromPid,
				...(message.from === MAIN_AGENT_ID ? {} : { id: message.from }),
			};
			const fromLabel = this.label(sender);
			try {
				receipt = await this.#receive({
					from: formatPeerAddress(sender),
					...(fromLabel ? { fromLabel } : {}),
					to: message.to,
					body: message.body,
					...(message.progress ? { progress: true } : {}),
				});
			} catch (error) {
				receipt = { to: message.to, outcome: "failed", error: toError(error).message };
			}
		}
		if (this.#tunnel === tunnel) this.#emit({ t: "receipt", id: message.id, receipt });
	}
}
