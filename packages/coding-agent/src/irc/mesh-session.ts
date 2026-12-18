import type { MeshClient } from "../hibernate/mesh-client";
import { AgentRegistry, MAIN_AGENT_ID } from "../registry/agent-registry";
import { sessionFileBelongsToRoot } from "../registry/persisted-agents";
import type { AgentSession } from "../session/agent-session";
import { IrcBus } from "./bus";
import { AgentMesh } from "./mesh-link";
import type { DeliverMeshMessage, MeshState, MeshSubagent } from "./mesh-protocol";

export interface MeshSessionSource extends Pick<
	AgentSession,
	"registerSessionChangeCallback" | "hydratePersistedSubagents"
> {
	readonly sessionManager: Pick<
		AgentSession["sessionManager"],
		"getCwd" | "getSessionName" | "getSessionFile" | "getSessionId" | "onLocationChanged" | "onSessionNameChanged"
	>;
}

/** Only the session process loads the registry, transcript scanner and IRC bus. */
export class MeshSession {
	readonly link: AgentMesh | MeshClient;
	readonly #unsubscribe: (() => void)[];
	#stopped = false;

	constructor(project: string, session: MeshSessionSource, client?: MeshClient) {
		const registry = AgentRegistry.global();
		const manager = session.sessionManager;
		const snapshot = (): MeshState => {
			const main = registry.get(MAIN_AGENT_ID);
			// /resume, /new and /move repoint the live session without re-registering it.
			const sessionFile = manager.getSessionFile() ?? null;
			const agents: MeshSubagent[] = [];
			if (sessionFile) {
				for (const ref of registry.list()) {
					if (ref.kind === "sub" && ref.sessionFile && sessionFileBelongsToRoot(ref.sessionFile, sessionFile)) {
						agents.push({ id: ref.id, status: ref.status, sessionFile: ref.sessionFile });
					}
				}
			}
			return {
				project,
				sessionFile,
				sessionId: manager.getSessionId(),
				cwd: manager.getCwd(),
				status: main?.status ?? "unknown",
				lastActivity: main?.lastActivity,
				agents,
				title: manager.getSessionName(),
			};
		};
		const deliver: DeliverMeshMessage = async ({ from, fromLabel, to, body, progress }) => {
			// A just-restored child may not have scanned its persisted subagents yet.
			if (client && to !== MAIN_AGENT_ID && !registry.get(to)) {
				await session.hydratePersistedSubagents();
			}
			if (this.#stopped) throw new Error("Agent mesh no longer enabled.");
			return IrcBus.global().send({
				from,
				...(fromLabel ? { fromLabel } : {}),
				to,
				body,
				localOnly: true,
				...(progress ? { progress: true } : {}),
			});
		};
		const initial = snapshot();
		this.link = client ?? new AgentMesh(initial, deliver);
		client?.join(initial, deliver);

		let queued = false;
		const publish = () => {
			if (queued) return;
			queued = true;
			queueMicrotask(() => {
				queued = false;
				if (!this.#stopped) this.link.publish(snapshot());
			});
		};
		this.#unsubscribe = [
			manager.onSessionNameChanged(publish),
			manager.onLocationChanged(publish),
			session.registerSessionChangeCallback(publish),
			registry.onChange(event => {
				if (event.type !== "metadata_changed" && event.ref.kind !== "advisor") publish();
			}),
		];
	}

	stop(): void {
		this.#stopped = true;
		for (const unsubscribe of this.#unsubscribe) unsubscribe();
		this.link.stop();
	}
}
