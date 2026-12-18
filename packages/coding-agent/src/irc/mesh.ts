import type { Settings } from "../config/settings";
import { type Channel, clientLink } from "../hibernate/link";
import type { MeshClient } from "../hibernate/mesh-client";
import { cfgTaskCrossInstance } from "../task/settings";
import type * as Session from "./mesh-session";

let clients: WeakMap<Channel, MeshClient> | undefined;

/** Only the hibernation bootstrap imports the IPC client implementation. */
export function installMeshClient(link: Channel, client: MeshClient): void {
	(clients ??= new WeakMap()).set(link, client);
}

export function retainedMesh(): MeshClient | undefined {
	const link = clientLink();
	if (!link) return;
	const client = clients?.get(link);
	if (!client) throw new Error("Mesh client not initialized.");
	return client;
}

let mesh: Session.MeshSession | undefined;
let localPid = process.pid;

/** Worker threads have a bus proxy but no direct channel to the console owner. */
export function installWorkerMeshPid(pid: number): void {
	localPid = pid;
}

/** The daemon addresses a supervised tab by the console owner, not its replaceable CLI child. */
export function meshPid(): number {
	return mesh?.link.pid ?? (clientLink() ? process.ppid : localPid);
}

/** The active mesh link, if the interactive or RPC session enabled cross-instance messaging. */
export function agentMesh(): Session.MeshSession["link"] | undefined {
	return mesh?.link;
}

/** Join or leave the room as the interactive or RPC `session`'s cross-instance setting changes. */
export function bindAgentMesh(projectDir: string, settings: Settings, session: Session.MeshSessionSource): () => void {
	const client = retainedMesh();
	const detach = () => {
		const previous = mesh;
		mesh = undefined;
		previous?.stop();
	};
	const apply = (enabled: boolean) => {
		if (enabled) {
			if (!mesh) {
				// An initially enabled mesh must be visible before bindAgentMesh returns.
				const { MeshSession }: typeof Session = require("./mesh-session");
				mesh = new MeshSession(projectDir, session, client);
			}
		} else {
			detach();
			client?.disable();
		}
	};
	const unlisten = cfgTaskCrossInstance.listen(settings, apply);
	apply(cfgTaskCrossInstance.get(settings));
	return () => {
		unlisten();
		// Teardown is not a policy change. A failed replacement must leave the parked tab reachable.
		detach();
	};
}
