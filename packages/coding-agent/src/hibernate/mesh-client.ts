import { isRecord, logger, toError } from "@oh-my-pi/pi-utils";
import { IrcBus } from "../irc/bus";
import type { IrcDeliveryReceipt } from "../irc/irc-types";
import { installMeshClient, retainedMesh } from "../irc/mesh";
import { MeshRoster } from "../irc/mesh-link";
import {
	type DeliverMeshMessage,
	formatPeerAddress,
	isMeshDown,
	isMeshMessage,
	isMeshReceipt,
	type MeshMessage,
	type MeshState,
	parsePeerAddress,
	type PeerAddress,
} from "../irc/mesh-protocol";
import { AgentRegistry } from "../registry/agent-registry";
import { type Channel, isParking } from "./link";

export function initMeshClient(link: Channel): void {
	installMeshClient(link, new MeshClient(link));
}

export function meshBlocker(): string | undefined {
	const client = retainedMesh();
	if (!client) return;
	const reason = client.blocker() ?? IrcBus.hibernationBlocker();
	if (reason) return reason;
	for (const ref of AgentRegistry.global().list()) {
		if (ref.kind === "sub" && (ref.session || ref.status === "running")) return "Live subagent";
	}
}

/** No local daemon membership; the CLI and agent:// still have a synchronous view of the roster. */
export class MeshClient extends MeshRoster {
	readonly #link: Channel;
	#receive?: DeliverMeshMessage;
	#pending = 0;
	#bound = false;
	#failed = false;

	constructor(link: Channel) {
		super(process.ppid);
		this.#link = link;
		link.handle("mesh.roster", payload => {
			if (!this.#receive) return;
			if (
				!isRecord(payload) ||
				typeof payload.pid !== "number" ||
				!Number.isSafeInteger(payload.pid) ||
				(payload.project !== undefined && typeof payload.project !== "string") ||
				!isMeshDown(payload.update) ||
				(payload.update.t !== "peer" && payload.update.t !== "roster")
			)
				throw new Error("Invalid agent mesh roster.");
			this.updateRoster(payload.pid, payload.project, payload.update);
		});
		link.handle("mesh.deliver", async payload => {
			if (!this.#receive || this.#failed || isParking()) throw new Error("Mesh recipient unavailable.");
			if (!isMeshMessage(payload) || !parsePeerAddress(payload.from)) throw new Error("Invalid mesh delivery.");
			this.#pending++;
			try {
				return await this.#receive(payload);
			} finally {
				this.#pending--;
			}
		});
	}

	blocker(): string | undefined {
		if (!this.#bound || this.#failed) return "Agent mesh state unconfirmed";
		if (this.#pending) return "Agent mesh request in flight";
	}

	join(state: MeshState, receive: DeliverMeshMessage): void {
		this.#receive = receive;
		this.#bound = true;
		this.#control("mesh.join", state);
	}

	publish(state: MeshState): void {
		if (!isParking()) this.#control("mesh.publish", state);
	}

	noteUserInput(): void {
		this.#control("mesh.attended");
	}

	stop(): void {
		this.#receive = undefined;
		this.updateRoster(this.pid, undefined, { t: "roster", peers: [] });
		this.#bound = false;
	}

	disable(): void {
		this.#bound = true;
		this.#control("mesh.disable");
	}

	async send(to: PeerAddress, from: string, body: string, progress?: boolean): Promise<IrcDeliveryReceipt> {
		const address = formatPeerAddress(to);
		this.#pending++;
		try {
			const message: MeshMessage = { to: address, from, body, progress };
			const receipt = await this.#link.call("mesh.send", message);
			if (!isMeshReceipt(receipt) || receipt.to !== address) throw new Error("Unconfirmed mesh delivery.");
			return receipt;
		} catch (error) {
			return { to: address, outcome: "failed", error: toError(error).message };
		} finally {
			this.#pending--;
		}
	}

	#control(op: string, state?: MeshState): void {
		this.#pending++;
		void this.#link
			.call(op, state)
			.catch(error => {
				this.#failed = true;
				logger.warn("Agent mesh control failed", { op, error: toError(error).message });
			})
			.finally(() => this.#pending--);
	}
}
