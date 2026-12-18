import * as path from "node:path";
import type { Subprocess } from "bun";
import { getSafeProjectCwd, isRecord, raiseOomScore } from "@oh-my-pi/pi-utils";
import { registerOnBoard } from "../../daemon/client";
import type { PythonPreludeSource } from "./kernel";
import { hostHasInheritableConsole, shouldDetachKernel, shouldHideKernelWindow } from "./spawn-options";
import { PYTHON_INTERRUPT_EVENT_ENV, WindowsInterruptEvent } from "./windows-interrupt";

export interface PythonLaunch {
	id: string;
	sessionId?: string;
	cwd: string;
	pythonPath: string;
	scriptPath: string;
	env: Record<string, string>;
}

/** Only process ownership moves to the supervisor; resolution and the runner protocol stay in the client. */
export function spawnPythonRunner(launch: PythonLaunch, requireInterrupt = false) {
	const interruptEvent =
		process.platform === "win32"
			? WindowsInterruptEvent.create(`Local\\omp-python-interrupt-${process.pid}-${launch.id}`)
			: null;
	if (process.platform === "win32" && requireInterrupt && !interruptEvent) {
		throw new Error("Cannot retain Python without a Windows interrupt event");
	}
	if (interruptEvent) launch.env[PYTHON_INTERRUPT_EVENT_ENV] = interruptEvent.name;

	let proc: Subprocess<"pipe", "pipe", "pipe">;
	try {
		proc = Bun.spawn([launch.pythonPath, "-u", launch.scriptPath], {
			cwd: getSafeProjectCwd(launch.cwd),
			detached: shouldDetachKernel(process.platform),
			env: launch.env,
			stdin: "pipe",
			stdout: "pipe",
			stderr: "pipe",
			windowsHide: shouldHideKernelWindow({
				platform: process.platform,
				hostHasInheritableConsole: hostHasInheritableConsole(),
			}),
		});
	} catch (err) {
		interruptEvent?.close();
		throw err;
	}
	raiseOomScore(proc.pid);

	const board = registerOnBoard({
		kind: "external",
		scope: { kind: "session", id: launch.sessionId || `process-${process.pid}` },
		key: `python-eval:${proc.pid}`,
		label: `python eval (${path.basename(launch.pythonPath)})`,
		pid: proc.pid,
	});
	void proc.exited.finally(() => {
		board.dispose();
		interruptEvent?.close();
	});
	return { proc, interruptEvent };
}

export function isPythonPreludes(value: unknown): value is PythonPreludeSource[] {
	return (
		Array.isArray(value) &&
		value.every(
			item =>
				isRecord(item) &&
				typeof item.name === "string" &&
				typeof item.source === "string" &&
				Array.isArray(item.exports) &&
				item.exports.every((name: unknown) => typeof name === "string"),
		)
	);
}
