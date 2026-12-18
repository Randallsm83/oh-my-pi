import { raiseOomScore } from "@oh-my-pi/pi-utils";
import { registerOnBoard } from "../../daemon/client";
import {
	createWorkerHandle,
	createWorkerSubprocess,
	resolveWorkerSpawnCmd,
	type SpawnedSubprocess,
	workerEnvFromParent,
} from "../../subprocess/worker-client";
import { safeSend } from "../../utils/ipc";
import { shouldDetachKernel } from "../py/spawn-options";
import type { JsEvalWorkerHandle } from "./context-manager";
import { jsKernelEnv } from "./kernel-env";
import type { WorkerInbound, WorkerOutbound } from "./worker-protocol";

export const WORKER_CLOSE_TIMEOUT_MS = 1_000;

export interface JsProcess extends JsEvalWorkerHandle {
	proc: SpawnedSubprocess<WorkerOutbound>["proc"];
	disconnected: Promise<void>;
}

/** Shared by the local context manager and the supervisor, without loading the tool bridge in the supervisor. */
export function spawnJsProcess(sessionId?: string): JsProcess {
	const spawned = createWorkerSubprocess<WorkerOutbound>({
		spawnCommand: resolveWorkerSpawnCmd("__omp_worker_js_eval_process", { sameBuild: true }),
		env: jsKernelEnv(workerEnvFromParent()),
		exitLabel: "JS eval worker",
		detached: shouldDetachKernel(process.platform),
		reportCleanExit: true,
		unref: false,
	});
	const pid = spawned.proc.pid;
	raiseOomScore(pid);
	const board = registerOnBoard({
		kind: "external",
		scope: { kind: "session", id: sessionId || `process-${process.pid}` },
		key: `js-eval:${pid}`,
		label: "js eval",
		pid,
	});
	// Exit covers every teardown path: close, terminate, and crashes.
	void spawned.proc.exited.finally(() => board.dispose());
	const base = createWorkerHandle<WorkerInbound, WorkerOutbound>(spawned, message =>
		safeSend(spawned.proc, message, "js-eval"),
	);
	return {
		mode: "process",
		proc: spawned.proc,
		disconnected: spawned.disconnected,
		send: message => base.send(message),
		onMessage: handler => base.onMessage(handler),
		onError: handler => base.onError(handler),
		async close() {
			const { promise, resolve } = Promise.withResolvers<boolean>();
			let settled = false;
			let unsubscribe = (): void => {};
			const finish = (value: boolean): void => {
				if (settled) return;
				settled = true;
				if (timeout) clearTimeout(timeout);
				unsubscribe();
				resolve(value);
			};
			unsubscribe = base.onMessage(message => {
				if (message.type !== "closed") return;
				void base.terminate().finally(() => finish(true));
			});
			const timeout = setTimeout(() => finish(false), WORKER_CLOSE_TIMEOUT_MS);
			base.send({ type: "close" });
			return await promise;
		},
		async terminate() {
			await base.terminate();
			// Bun hands the child's IPC messages to `ipc` until the channel closes, a SIGKILLed
			// child's included; wait for that so its last output reaches the handlers. Bounded: a
			// descendant that inherited the channel could keep it open.
			const bound = Promise.withResolvers<void>();
			const timer = setTimeout(bound.resolve, WORKER_CLOSE_TIMEOUT_MS);
			try {
				await Promise.race([spawned.disconnected, bound.promise]);
			} finally {
				clearTimeout(timer);
			}
		},
	};
}
