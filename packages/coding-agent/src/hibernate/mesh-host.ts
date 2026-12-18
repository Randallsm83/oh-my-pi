import { logger, toError } from "@oh-my-pi/pi-utils";
import { AgentMesh } from "../irc/mesh-link";
import {
	isMeshMessage,
	isMeshReceipt,
	isMeshState,
	type MeshMessage,
	type MeshState,
	type MeshUpdate,
	parsePeerAddress,
} from "../irc/mesh-protocol";
import type { HostPart, Request } from "./link";

/** The daemon identifies the member by the process holding its tunnel, never by the replaceable TUI. */
export function createMeshHost(dispatch: Request): HostPart {
	let room: AgentMesh | undefined;
	let state: MeshState | undefined;
	let parked = false;
	let closed = false;
	let deliveries = 0;

	function roster(update?: MeshUpdate): void {
		if (!room || parked) return;
		void dispatch("mesh.roster", {
			pid: room.pid,
			project: room.project,
			update: update ?? { t: "roster", peers: room.peers({ allProjects: true }) },
		}).catch(error => {
			// No replay of individual updates: a replacement gets the current snapshot.
			if (!closed && !parked) logger.debug("Mesh roster update failed", { error: toError(error).message });
		});
	}

	async function deliver(message: MeshMessage) {
		deliveries++;
		try {
			const receipt = await dispatch("mesh.deliver", message);
			if (!isMeshReceipt(receipt) || receipt.to !== message.to) throw new Error("Unconfirmed mesh delivery.");
			return receipt;
		} finally {
			deliveries--;
		}
	}

	function leave(): void {
		const previous = room;
		room = undefined;
		state = undefined;
		previous?.stop();
	}

	return {
		async handle(op, payload) {
			if (closed) throw new Error("Mesh host closed.");
			if (op === "mesh.disable") return leave();
			if (op === "mesh.join" || op === "mesh.publish") {
				if (!isMeshState(payload)) throw new Error("Invalid mesh advertisement.");
				if (!room && op !== "mesh.join") throw new Error("Mesh not enabled.");
				if (
					parked &&
					state &&
					(state.sessionId !== payload.sessionId || state.sessionFile !== payload.sessionFile)
				) {
					throw new Error("Cannot route a parked tab's messages to a different session.");
				}
				state = payload;
				if (!room) room = new AgentMesh(state, deliver, roster);
				else if (!parked) room.publish(state);
				if (op === "mesh.join") roster();
				return;
			}
			if (!room) throw new Error("Mesh not enabled.");
			if (op === "mesh.attended") return room.noteUserInput();
			if (op === "mesh.send" && isMeshMessage(payload)) {
				const address = parsePeerAddress(payload.to);
				if (address) return room.send(address, payload.from, payload.body, payload.progress);
			}
			throw new Error(`Invalid mesh request: ${op}`);
		},
		blocker() {
			if (room && !room.connected) return "Agent mesh unavailable";
			if (deliveries || room?.awaitingReceipt) return "Agent message in flight";
		},
		check(checkpoint) {
			if (
				state &&
				(state.sessionId !== checkpoint.id || state.sessionFile !== checkpoint.file || state.cwd !== checkpoint.cwd)
			) {
				throw new Error("Mesh advertisement does not match the retained session.");
			}
		},
		parked() {
			parked = true;
			if (state) room?.publish({ ...state, status: "parked" });
		},
		resumed() {
			if (!parked) return;
			parked = false;
			if (state) room?.publish(state);
			roster();
		},
		async close() {
			closed = true;
			leave();
		},
	};
}
