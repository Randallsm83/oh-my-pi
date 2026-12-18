import * as path from "node:path";
import type { Subprocess } from "bun";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { PythonPreludeSource } from "../eval/py/kernel";
import { isPythonPreludes, type PythonLaunch, spawnPythonRunner } from "../eval/py/process";
import type { WindowsInterruptEvent } from "../eval/py/windows-interrupt";
import type { HostPart, Request } from "./link";

export interface PythonOpen extends PythonLaunch {
	sessionId: string;
	file?: string;
	evalId: string;
	envKey: string;
	lease: string;
	reset: boolean;
	attachOnly: boolean;
}

function isOpen(value: unknown): value is PythonOpen {
	return (
		isRecord(value) &&
		["sessionId", "evalId", "cwd", "pythonPath", "envKey", "scriptPath", "id", "lease"].every(
			key => typeof value[key] === "string" && value[key].length > 0,
		) &&
		(value.file === undefined || typeof value.file === "string") &&
		typeof value.reset === "boolean" &&
		typeof value.attachOnly === "boolean" &&
		!(value.reset && value.attachOnly) &&
		isRecord(value.env) &&
		Object.values(value.env).every(entry => typeof entry === "string")
	);
}

interface Worker {
	file?: string;
	id: string;
	sessionId: string;
	evalId: string;
	cwd: string;
	pythonPath: string;
	envKey: string;
	proc: Subprocess<"pipe", "pipe", "pipe">;
	interruptEvent: WindowsInterruptEvent | null;
	lease?: string;
	ready: boolean;
	failed: boolean;
	preludes: PythonPreludeSource[];
	loadedPaths: string[];
	observed: boolean;
}

function alive(worker: Worker): boolean {
	return !worker.failed && worker.proc.exitCode === null && !worker.proc.signalCode;
}

/** Same bound the local kernel gives a stopped runner's last output. */
const EXIT_DRAIN_MS = 200;

/** A dead slot is a tombstone, not permission to run the next cell in a blank interpreter. */
export function createPythonHost(dispatch: Request): HostPart {
	let worker: Worker | undefined;
	let stopping: Promise<void> | undefined;
	let closed = false;
	let forwarding = 0;

	async function relay(current: Worker, stream: "stdout" | "stderr"): Promise<void> {
		try {
			for await (const data of current.proc[stream]) {
				// Output between requests has no reader: the client drops frames that match no request.
				const lease = current.lease;
				if (!lease) continue;
				forwarding++;
				try {
					await dispatch("py.event", { lease, stream, data });
				} catch (err) {
					// A detach can overtake an idle chunk in flight. Only a live attachment loses frames.
					if (current.lease === lease) throw err;
				} finally {
					forwarding--;
				}
			}
		} catch (err) {
			// Frames were lost and nothing drains this pipe any more: retire the worker before Python blocks on it.
			current.failed = true;
			logger.warn("Retained Python stream failed", { stream, error: String(err) });
			if (current.proc.exitCode === null) current.proc.kill();
		}
	}

	function start(request: PythonOpen): Worker {
		const { id, sessionId, evalId, cwd, pythonPath, envKey, lease } = request;
		const current: Worker = {
			id,
			sessionId,
			file: request.file,
			evalId,
			cwd,
			pythonPath,
			envKey,
			lease,
			...spawnPythonRunner(request, true),
			ready: false,
			failed: false,
			preludes: [],
			loadedPaths: [],
			observed: false,
		};
		const drained = Promise.all([relay(current, "stdout"), relay(current, "stderr")]);
		void current.proc.exited
			.then(async code => {
				// Forward the last frames, but descendants can hold a pipe open: never strand a pending cell on EOF.
				await Promise.race([drained, Bun.sleep(EXIT_DRAIN_MS)]);
				const recipient = current.lease;
				current.lease = undefined;
				if (recipient) await dispatch("py.event", { lease: recipient, stream: "exit", code });
				else if (current.observed && !closed) await dispatch("py.lost", current.id);
			})
			.catch(err => logger.warn("Retained Python exit delivery failed", { error: String(err) }));
		return current;
	}

	async function stop(current: Worker): Promise<void> {
		if (closed) current.lease = undefined;
		const { proc } = current;
		const timer = setTimeout(() => {
			if (proc.exitCode === null) proc.kill("SIGKILL");
		}, 1_000);
		try {
			// EOF also works while the Windows runner is parked between cells.
			if (proc.exitCode === null) {
				try {
					await proc.stdin.end();
				} catch {
					if (proc.exitCode === null) proc.kill();
				}
			}
			await proc.exited;
			worker = undefined;
		} finally {
			clearTimeout(timer);
			stopping = undefined;
		}
	}

	return {
		async handle(op, payload) {
			if (closed || stopping) throw new Error("Retained Python is closing");
			if (op === "py.has") return !!worker?.ready && worker.evalId === payload;
			if (op === "py.state") {
				if (worker?.lease) {
					// Only a new runtime boots: the previous one exited while attached, so its cell state is uncertain.
					worker.lease = undefined;
					worker.failed = true;
					if (worker.proc.exitCode === null) worker.proc.kill();
				}
				if (!worker?.ready || !alive(worker)) return;
				worker.observed = true;
				return { id: worker.id, pythonPath: worker.pythonPath, loadedPaths: worker.loadedPaths };
			}
			if (op === "py.release") {
				if (!isRecord(payload) || (payload.keep !== undefined && typeof payload.keep !== "string")) {
					throw new Error("Invalid Python release");
				}
				if (worker && worker.evalId !== payload.keep) {
					if (worker.lease && alive(worker)) throw new Error("Cannot release an attached Python kernel");
					await (stopping = stop(worker));
				}
				return;
			}
			if (op === "py.open") {
				if (!isOpen(payload)) throw new Error("Invalid Python launch");
				if (worker) {
					if (
						worker.sessionId !== payload.sessionId ||
						worker.file !== payload.file ||
						worker.evalId !== payload.evalId ||
						worker.cwd !== payload.cwd
					) {
						throw new Error("Retained Python belongs to a different session");
					}
					if (worker.lease && alive(worker)) throw new Error("Retained Python is already attached");
					// A worker that never finished init holds no user state, so only a ready one needs reset.
					if (!payload.reset && worker.ready) {
						if (!alive(worker)) throw new Error("Python kernel lost; use reset: true");
						if (worker.pythonPath !== payload.pythonPath || worker.envKey !== payload.envKey) {
							throw new Error("Python environment or interpreter changed; use reset: true");
						}
						worker.lease = payload.lease;
						worker.observed = false;
						return { id: worker.id, pid: worker.proc.pid, preludes: worker.preludes };
					}
					await (stopping = stop(worker));
					if (closed) throw new Error("Retained Python is closing");
				}
				if (payload.attachOnly) throw new Error("No retained Python kernel");
				worker = start(payload);
				return { id: worker.id, pid: worker.proc.pid };
			}

			if (!worker?.lease || !isRecord(payload) || payload.lease !== worker.lease) {
				throw new Error("Stale Python attachment");
			}
			if (!alive(worker)) throw new Error("Python kernel lost; use reset: true");
			const { proc } = worker;
			switch (op) {
				case "py.ready":
					worker.ready = true;
					return;
				case "py.detach":
					if (
						!worker.ready ||
						!isPythonPreludes(payload.preludes) ||
						!Array.isArray(payload.loadedPaths) ||
						!payload.loadedPaths.every((file: unknown) => typeof file === "string")
					) {
						throw new Error("Python is not ready to park");
					}
					worker.preludes = payload.preludes;
					worker.loadedPaths = payload.loadedPaths;
					worker.lease = undefined;
					return;
				case "py.write": {
					if (typeof payload.data !== "string") throw new Error("Invalid Python input");
					const written = proc.stdin.write(payload.data);
					const [bytes] = await Promise.all([written, proc.stdin.flush()]);
					return bytes;
				}
				case "py.interrupt":
					if (worker.interruptEvent) worker.interruptEvent.set();
					else proc.kill("SIGINT");
					return;
				case "py.end":
					return await proc.stdin.end();
				case "py.kill":
					if (payload.signal !== "SIGKILL" && payload.signal !== "SIGTERM")
						throw new Error("Invalid Python signal");
					proc.kill(payload.signal);
					return;
				default:
					throw new Error("Unknown Python operation");
			}
		},
		blocker() {
			if (stopping || forwarding || (worker && alive(worker) && !worker.ready)) return "Python transport";
		},
		check(checkpoint) {
			if (
				worker &&
				(worker.sessionId !== checkpoint.id ||
					worker.file !== checkpoint.file ||
					worker.cwd !== path.resolve(checkpoint.cwd))
			) {
				throw new Error("Retained Python does not match the session checkpoint");
			}
		},
		parked() {
			// The committed runtime detaches while it retires. One that dies attached is tombstoned on the next boot.
			if (worker) worker.observed = false;
		},
		async close() {
			closed = true;
			if (worker) await (stopping ??= stop(worker));
		},
	};
}
