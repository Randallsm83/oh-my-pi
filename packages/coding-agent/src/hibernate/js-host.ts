import { errorMessage, isRecord, logger } from "@oh-my-pi/pi-utils";
import { type JsProcess, spawnJsProcess } from "../eval/js/process-worker";
import { isJsLease, type JsLease, matchesJsSession } from "../eval/js/retained-worker";
import type { SessionSnapshot, WorkerInbound, WorkerOutbound } from "../eval/js/worker-protocol";
import { logWorkerMessage } from "../subprocess/worker-client";
import type { HostPart, Request } from "./link";

interface HeldWorker {
	lease: JsLease;
	process: JsProcess;
	snapshot: SessionSnapshot;
	token?: string;
	initializing: boolean;
	runs: Set<string>;
	calls: Set<string>;
	forwarding: Set<Promise<unknown>>;
	stopping?: Promise<void>;
	lost?: string;
}

function isSnapshot(value: unknown): value is SessionSnapshot {
	return (
		isRecord(value) &&
		typeof value.cwd === "string" &&
		typeof value.sessionId === "string" &&
		(value.packageRoot === undefined || typeof value.packageRoot === "string") &&
		(value.localRoots === undefined ||
			(isRecord(value.localRoots) && Object.values(value.localRoots).every(root => typeof root === "string")))
	);
}

function sameWorker(worker: HeldWorker, lease: JsLease): boolean {
	return (
		worker.lease.sessionId === lease.sessionId &&
		worker.lease.sessionKey === lease.sessionKey &&
		worker.lease.kernelId === lease.kernelId
	);
}

function lostReason(worker: HeldWorker): string | undefined {
	const { proc } = worker.process;
	return worker.lost ?? (proc.exitCode !== null || proc.signalCode ? "JS eval worker exited" : undefined);
}

/** A dead process stays pinned until an explicit reset or owner disposal. Never retry user code. */
export function createJsHost(dispatch: Request): HostPart {
	let held: HeldWorker | undefined;
	let parkedToken: string | undefined;
	let closed = false;

	// A lost worker parks like an idle one: the pin survives the wake until reset or owner disposal.
	function blocker(): string | undefined {
		if (!held || lostReason(held)) return;
		if (held.stopping || held.initializing || held.runs.size || held.calls.size || held.forwarding.size) {
			return "JS worker busy";
		}
	}

	function stop(worker: HeldWorker, force: boolean): Promise<void> {
		worker.stopping ??= (async () => {
			const runtime = worker.process;
			if (force || !(await runtime.close())) await runtime.terminate();
			await runtime.proc.exited;
			// A killed cell's last output belongs to that cell, even if IPC drained after the kill.
			await Promise.allSettled(worker.forwarding);
		})();
		return worker.stopping;
	}

	function lost(worker: HeldWorker, reason: unknown): void {
		if (worker.stopping) return;
		worker.lost = errorMessage(reason);
		void stop(worker, true)
			.then(async () => {
				if (worker.token && held === worker) {
					await dispatch("js.event", { token: worker.token, error: worker.lost });
				}
			})
			.catch(error => logger.warn("JS worker loss could not be delivered", { error: errorMessage(error) }));
	}

	function forward(worker: HeldWorker, frame: WorkerOutbound): void {
		if (frame.type === "log") return logWorkerMessage(frame);
		if (frame.type === "closed") return;
		if (frame.type === "ready" || frame.type === "init-failed") worker.initializing = false;
		if (frame.type === "tool-call") {
			if (!worker.runs.has(frame.runId) || !worker.token) {
				worker.process.send({
					type: "tool-reply",
					id: frame.id,
					reply: { ok: false, error: { message: "Run no longer active" } },
				});
				return;
			}
			worker.calls.add(frame.id);
		}
		if (frame.type === "result") worker.runs.delete(frame.runId);
		if (!worker.token) return;
		const sent = dispatch("js.event", { token: worker.token, frame });
		worker.forwarding.add(sent);
		void sent.then(
			() => worker.forwarding.delete(sent),
			error => {
				worker.forwarding.delete(sent);
				lost(worker, error);
			},
		);
	}

	function start(lease: JsLease, snapshot: SessionSnapshot): HeldWorker {
		const runtime = spawnJsProcess(lease.sessionId);
		const worker: HeldWorker = {
			lease,
			snapshot,
			process: runtime,
			initializing: true,
			runs: new Set(),
			calls: new Set(),
			forwarding: new Set(),
		};
		runtime.onMessage(frame => forward(worker, frame));
		runtime.onError(error => lost(worker, error));
		void runtime.disconnected.then(() => lost(worker, new Error("JS eval worker disconnected")));
		return worker;
	}

	return {
		blocker,
		check(checkpoint) {
			// A wake starts a new runtime, which must not inherit the old attachment.
			parkedToken = undefined;
			if (held && !matchesJsSession(held.lease, checkpoint.id, checkpoint.file, checkpoint.cwd)) {
				throw new Error("Retained JS session does not match the journal");
			}
		},
		parked() {
			parkedToken = held?.token;
			if (held) held.token = undefined;
		},
		resumed() {
			// Another host part can still veto the park after we detached.
			if (parkedToken && held) held.token = parkedToken;
			parkedToken = undefined;
		},
		async handle(op, payload) {
			if (closed) throw new Error("JS supervisor closed");
			if (op === "js.status") return held && { lease: held.lease, lost: lostReason(held) };
			if (!isRecord(payload)) throw new Error("Invalid JS request");
			const { token, frame, lease } = payload;
			if (op === "js.release") {
				if (!held) return;
				if (!isJsLease(lease) || !sameWorker(held, lease) || (held.token && held.token !== token)) {
					throw new Error("Cannot release another JS session");
				}
				const worker = held;
				await stop(worker, false);
				if (held === worker) held = undefined;
				return;
			}
			if (typeof token !== "string" || !token) throw new Error("Missing JS attachment");
			if (op === "js.start" || op === "js.attach") {
				if (!isJsLease(lease) || !isRecord(frame) || frame.type !== "init" || !isSnapshot(frame.snapshot)) {
					throw new Error("Invalid JS startup");
				}
				if (frame.snapshot.sessionId !== lease.sessionKey) throw new Error("Wrong JS session");
				if (op === "js.start") {
					if (held) throw new Error("A JS worker is already retained");
					held = start(lease, frame.snapshot);
				} else {
					if (!held || !sameWorker(held, lease) || held.token) throw new Error("Wrong JS session attachment");
					const reason = lostReason(held) ?? blocker();
					if (reason) throw new Error(reason);
					held.initializing = true;
				}
				held.token = token;
				// WorkerCore reuses its VM on init. A tool can be invoked before the first new cell.
				await held.process.proc.send({ type: "init", snapshot: held.snapshot } satisfies WorkerInbound);
				return;
			}
			if (!held || token !== held.token) throw new Error("Stale JS attachment");
			if (op === "js.terminate") {
				held.lost ??= "JS worker terminated";
				return stop(held, true);
			}
			if (op !== "js.send" || !isRecord(frame) || held.stopping || held.initializing) {
				throw new Error("Retained JS worker unavailable");
			}
			if (frame.type === "tool-reply" && typeof frame.id === "string") {
				// An abort replies immediately; the original callback can still finish later.
				if (!held.calls.delete(frame.id)) return;
			} else if ((frame.type === "run" || frame.type === "tool") && typeof frame.runId === "string") {
				if (held.runs.has(frame.runId)) throw new Error("Duplicate JS run");
				if (frame.type === "run") {
					if (!isSnapshot(frame.snapshot) || frame.snapshot.sessionId !== held.lease.sessionKey) {
						throw new Error("Wrong JS session");
					}
					if (typeof frame.snapshot.packageEnvironment === "string") {
						held.lease.environment = frame.snapshot.packageEnvironment;
					}
					const { sessionId, cwd, localRoots, packageRoot } = frame.snapshot;
					held.snapshot = { sessionId, cwd, localRoots, packageRoot };
				}
				held.runs.add(frame.runId);
			} else throw new Error("Invalid JS worker request");
			await held.process.proc.send(frame);
		},
		async close() {
			closed = true;
			if (held) await stop(held, false);
			held = undefined;
		},
	};
}
