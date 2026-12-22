import * as fs from "node:fs";
import type * as Postmortem from "@oh-my-pi/pi-utils/postmortem";
import { unsetEnv } from "@oh-my-pi/pi-utils/unset-env";
import { OSC_7577_TOKEN_ENV } from "../utils/program-resume-token";

// The child is started from the physical binary, but /restart must still follow
// a launcher path that has since been repointed to a new build.
const SUPERVISED_ARG = "__omp_supervised";
export const HIBERNATE_ARG = "__omp_idle_supervised";
export let idleSupervised = false;
let launcherArgv0: string | undefined;

/**
 * Variables Bun sets so the child opens the supervisor's IPC pipe. Only this
 * process owns that channel: a program the bash tool starts would read them,
 * open the inherited pipe, and report `process.connected`.
 */
const IPC_CHANNEL_ENV = ["NODE_CHANNEL_FD", "NODE_CHANNEL_SERIALIZATION_MODE"] as const;

export interface Launch {
	cmd: string[];
	cwd?: string;
	env: NodeJS.ProcessEnv;
}

export interface Restart extends Launch {
	type: "restart";
}

/**
 * Attach the CLI to its supervisor, remove the private argv suffix before
 * parsing, and drop the IPC channel variables so no child inherits them.
 */
export function attachRestartSupervisor(): boolean {
	const index = process.argv.length - 2;
	if (!process.connected || index < 2) return false;
	idleSupervised = process.argv[index] === HIBERNATE_ARG;
	if (!idleSupervised && process.argv[index] !== SUPERVISED_ARG) return false;
	const launcher = process.argv[index + 1];
	process.argv.length = index;
	launcherArgv0 = launcher;
	process.once("disconnect", () => {
		const postmortem: typeof Postmortem = require("@oh-my-pi/pi-utils/postmortem.js");
		void postmortem.quit(1);
	});
	// The idle runtime reads its console through this channel; nothing else keeps its loop alive.
	if (!idleSupervised) process.channel?.unref();
	unsetEnv(IPC_CHANNEL_ENV);
	return true;
}

/** Original invocation name, even when the interactive CLI is a supervised child. */
export function restartLauncherArgv0(): string {
	return launcherArgv0 ?? process.argv0;
}

/** Hand the resume command to the supervisor before the interactive runtime exits. */
export function requestSupervisedRestart(cmd: string[], resumeToken: string | undefined): Promise<void> | undefined {
	if (launcherArgv0 === undefined) return undefined;
	if (!process.send || !process.connected) throw new Error("Restart launcher disconnected");
	const env = { ...process.env };
	if (resumeToken) env[OSC_7577_TOKEN_ENV] = resumeToken;
	const request: Restart = { type: "restart", cmd, cwd: process.cwd(), env };
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	process.send(request, error => (error ? reject(error) : resolve()));
	return promise;
}

/** A runtime can die without stopping its driver. Don't pop any of the driver's terminal stacks twice. */
export function guardSupervisedTerminal(releaseConsole?: () => void) {
	const postmortem: typeof Postmortem = require("@oh-my-pi/pi-utils/postmortem.js");
	const restore = (): void => {
		if (!process.stdout.isTTY || postmortem.isTerminalDeclaredDead()) return;
		try {
			// Signal exits bypass both async finally blocks and buffered stream writes.
			fs.writeSync(1, "\x1b[?9001l\x1b[?2004l\x1b[?25h\x1b[0m");
		} catch {
			// A revoked console cannot be restored.
		}
	};
	const cancel = postmortem.register(
		"supervised-terminal",
		() => {
			restore();
			releaseConsole?.();
		},
		{ exitOnly: true },
	);
	return { restore, cancel };
}

/** Own the terminal command's lifetime without loading the interactive runtime. */
export async function superviseRestarts(
	cmd: string[],
	resumeToken: string | undefined,
	run?: (launch: Launch, launcher: string) => Promise<{ status: number; replacement?: Restart }>,
): Promise<number> {
	const launcher = process.argv0;
	const env = { ...process.env };
	if (resumeToken) env[OSC_7577_TOKEN_ENV] = resumeToken;
	let launch: Launch = { cmd, env };
	for (;;) {
		if (run) {
			const { status, replacement } = await run(launch, launcher);
			if (status !== 0 || !replacement) return status;
			launch = replacement;
			continue;
		}
		let replacement: Restart | undefined;
		const closed = Promise.withResolvers<void>();
		const child = Bun.spawn([...launch.cmd, SUPERVISED_ARG, launcher], {
			cwd: launch.cwd,
			env: launch.env,
			stdin: "inherit",
			stdout: "inherit",
			stderr: "inherit",
			ipc(message: Restart) {
				if (message?.type === "restart") replacement = message;
			},
			onDisconnect: () => closed.resolve(),
		});
		const terminal = guardSupervisedTerminal();
		try {
			const status = await child.exited;
			if (status !== 0 || child.signalCode) terminal.restore();
			// Bun may report process exit before delivering the last IPC message.
			await closed.promise;
			if (status !== 0 || !replacement) return status;
			launch = replacement;
		} finally {
			terminal.cancel();
		}
	}
}
