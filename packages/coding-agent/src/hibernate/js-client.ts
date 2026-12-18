import { isRecord, toError } from "@oh-my-pi/pi-utils";
import { vmContextBlocker } from "../eval/js/context-manager";
import {
	isJsLease,
	type JsConnection,
	jsConnection,
	jsConnections,
	matchesJsSession,
} from "../eval/js/retained-worker";
import type { WorkerOutbound } from "../eval/js/worker-protocol";
import { updateEvalState } from "../eval/state";
import type { ToolSession } from "../tools";
import { type Channel, isParking, wakeCheckpoint } from "./link";

/** Only the worker protocol crosses the link. Never dispatch an arbitrary supervisor payload as a tool request. */
function isWorkerEvent(value: unknown): value is WorkerOutbound {
	if (!isRecord(value)) return false;
	if (value.type === "ready") return true;
	if (value.type === "init-failed") return isRecord(value.error) && typeof value.error.message === "string";
	if (typeof value.runId !== "string") return false;
	switch (value.type) {
		case "text":
			return typeof value.chunk === "string";
		case "display":
			return isRecord(value.output) && typeof value.output.type === "string";
		case "tool-call":
			return typeof value.id === "string" && typeof value.name === "string";
		case "tool-cancel":
			return typeof value.id === "string";
		case "result":
			return (
				value.ok === true ||
				(value.ok === false && isRecord(value.error) && typeof value.error.message === "string")
			);
		default:
			return false;
	}
}

export function initJsClient(link: Channel): void {
	let token: string | undefined;
	let attached = false;
	let ready = false;
	const messages = new Set<(frame: WorkerOutbound) => void>();
	const errors = new Set<(error: Error) => void>();
	const fail = (reason: unknown): void => {
		if (!attached || connection.failure) return;
		const error = toError(reason);
		connection.failure = error;
		for (const handler of errors) handler(error);
	};
	const detach = (): void => {
		attached = false;
		messages.clear();
		errors.clear();
	};
	const connection: JsConnection = {
		async release(lease) {
			// A committed park keeps the worker for the next runtime.
			if (isParking() || connection.lease !== lease) return;
			await link.call("js.release", { token, lease });
			if (connection.lease !== lease) return;
			if (connection.stateSession) {
				updateEvalState(connection.stateSession, { language: "js", kernelId: lease.kernelId, alive: false });
				connection.stateSession = undefined;
			}
			connection.lease = undefined;
			connection.failure = undefined;
			token = undefined;
		},
		open(lease) {
			if (connection.failure) {
				throw new Error(
					`JS worker state was lost (${connection.failure.message}); run with reset to start a new worker`,
				);
			}
			if (attached) throw new Error("JS worker already attached");
			// Only a worker held across a wake has state to rejoin.
			const resumed = connection.lease !== undefined;
			const attachment = crypto.randomUUID();
			connection.lease = lease;
			token = attachment;
			attached = true;
			ready = false;
			return {
				mode: "retained",
				onMessage(handler) {
					messages.add(handler);
					return () => messages.delete(handler);
				},
				onError(handler) {
					errors.add(handler);
					return () => errors.delete(handler);
				},
				send(frame) {
					if (token !== attachment || !attached || connection.failure) throw new Error("JS attachment lost");
					const request =
						frame.type === "init"
							? link.call(resumed ? "js.attach" : "js.start", { token: attachment, lease, frame })
							: link.call("js.send", { token: attachment, frame });
					void request.catch(error => {
						if (token === attachment) fail(error);
					});
				},
				async close() {
					if (token !== attachment) return true;
					await connection.release(lease);
					detach();
					return true;
				},
				async terminate() {
					if (token !== attachment) return;
					connection.failure ??= new Error("JS worker stopped");
					try {
						await link.call("js.terminate", { token: attachment });
					} finally {
						detach();
						// A new worker that never answered init held no state: the next cell may start another.
						if (!resumed && !ready) await connection.release(lease);
					}
				},
			};
		},
	};
	link.handle("js.event", payload => {
		if (!isRecord(payload) || !attached || payload.token !== token) throw new Error("Stale JS worker event");
		if (typeof payload.error === "string") return fail(new Error(payload.error));
		const { frame } = payload;
		if (!isWorkerEvent(frame)) throw new Error("Invalid JS worker event");
		if (frame.type === "ready") ready = true;
		for (const handler of messages) handler(frame);
	});
	jsConnections.set(link, connection);
	const checkpoint = wakeCheckpoint();
	if (!checkpoint) return;
	connection.lookup = link
		.call("js.status")
		.then(status => {
			if (status === undefined) return;
			if (
				!isRecord(status) ||
				!isJsLease(status.lease) ||
				(status.lost !== undefined && typeof status.lost !== "string")
			) {
				throw new Error("Invalid retained JS worker status");
			}
			// Kept even when unusable, so reset or owner disposal can release it.
			connection.lease = status.lease;
			if (!matchesJsSession(status.lease, checkpoint.id, checkpoint.file, checkpoint.cwd)) {
				throw new Error("Retained JS worker does not match the wake checkpoint");
			}
			if (typeof status.lost === "string") throw new Error(status.lost);
		})
		.catch(error => {
			connection.failure = toError(error);
		})
		.finally(() => {
			connection.lookup = undefined;
		});
}

/** Settles the wake lookup. A lost or mismatched worker fails JS use and reset, never the wake itself. */
export async function prepareJsClient(): Promise<void> {
	await jsConnection()?.lookup;
}

/** The first model context of a woken session must list the retained kernel as alive, as its next cell finds it. */
export function restoreJsState(session: ToolSession): void {
	const connection = jsConnection();
	const lease = connection?.lease;
	const id = session.getSessionId?.();
	if (!connection || !lease || connection.failure || !id) return;
	if (!matchesJsSession(lease, id, session.getSessionFile(), session.cwd)) return;
	connection.stateSession = session;
	updateEvalState(session, { language: "js", kernelId: lease.kernelId, alive: true, environment: lease.environment });
}

export function jsBlocker(id?: string, file?: string, cwd?: string): string | undefined {
	const connection = jsConnection();
	if (connection?.lookup) return "Checking retained JS worker";
	const lease = connection?.lease;
	if (lease && (!id || !file || !cwd || !matchesJsSession(lease, id, file, cwd))) {
		return "Retained JS worker belongs to a different session";
	}
	return vmContextBlocker();
}
