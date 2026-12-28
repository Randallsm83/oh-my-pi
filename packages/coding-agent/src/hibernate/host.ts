import { enableConsoleVtInput, restoreConsoleInputMode, startConsoleInputReader } from "@oh-my-pi/pi-natives";
import { guardSupervisedTerminal, HIBERNATE_ARG, type Launch, type Restart } from "../cli/restart-supervisor";
import { closeDaemonClient } from "../daemon/client";
import { createExtensionsHost } from "./extensions-host";
import { createJournalHost } from "./journal-host";
import { createJsHost } from "./js-host";
import { type Checkpoint, type Frame, type HostPart, Link, type Request } from "./link";
import { createMeshHost } from "./mesh-host";
import { createPythonHost } from "./python-host";

type Phase = "starting" | "ready" | "checking" | "retiring" | "parked" | "closed";

/** One lifetime per launch, not per sleep. Only a deliberate /restart replaces these owners. */
export async function superviseIdle(launch: Launch, launcher: string, idleMs: number) {
	let phase: Phase = "starting";
	let channel: Link | undefined;
	let child: Pick<Bun.Subprocess, "exitCode" | "disconnect" | "exited"> | undefined;
	let checkpoint: Checkpoint | undefined;
	let replacement: Restart | undefined;
	let ready: PromiseWithResolvers<Link> | undefined;
	let timer: NodeJS.Timeout | undefined;
	let listening = false;
	let waiting = "";
	let size: { columns: number; rows: number } | undefined;
	let sending = 0;
	const done = Promise.withResolvers<number>();
	const dispatch: Request = async (op, payload) => {
		if (op === "mesh.deliver" || op === "extensions.wake") {
			if (phase === "closed") throw new Error("Session closed");
			if (phase !== "ready") {
				const pending = (ready ??= Promise.withResolvers<Link>());
				const asked = Date.now();
				if (phase === "parked") wake();
				const link = await pending.promise;
				// The room tells the sender it failed after 30 s; a later hand-off would duplicate its retry.
				if (op === "mesh.deliver" && Date.now() - asked > 25_000) {
					throw new Error("Wake outlasted the delivery window");
				}
				return link.call(op, payload);
			}
			arm();
		}
		if (!channel) throw new Error("Interactive session is not attached");
		return channel.call(op, payload);
	};
	const journal = createJournalHost();
	const parts = new Map<string, HostPart>([
		["py", createPythonHost(dispatch)],
		["js", createJsHost(dispatch)],
		["mesh", createMeshHost(dispatch)],
		["extensions", createExtensionsHost(dispatch)],
		// Lease promotion is the last fallible step of committing a checkpoint.
		["journal", journal],
	]);

	function arm(): void {
		clearTimeout(timer);
		if (phase === "ready" && listening) timer = setTimeout(park, idleMs);
	}

	function park(): void {
		if (!channel || phase !== "ready" || !listening) return;
		if (sending) return arm();
		for (const part of parts.values()) if (part.blocker()) return arm();
		// Freeze admission before asking the runtime to drain. A racing key/message either
		// cancels the attempt, or wakes the new runtime after the commit point.
		phase = "checking";
		const current = channel;
		void current.call("park").then(
			() => {
				if (channel === current && phase === "checking") resume();
			},
			error => {
				if (channel === current && phase !== "closed" && child?.exitCode === null) done.reject(error);
			},
		);
	}

	function flush(): void {
		const target = channel;
		if (!target || !listening || (!waiting && !size)) return;
		const chunk = { text: waiting, ...size };
		waiting = "";
		size = undefined;
		sending++;
		void target
			.call("input", chunk)
			.catch(error => {
				if (target === channel && child?.exitCode === null) {
					process.stderr.write(`\r\nCould not forward terminal input: ${String(error)}\r\n`);
				}
			})
			.finally(() => sending--);
	}

	function resume(): void {
		phase = "ready";
		for (const part of parts.values()) part.resumed?.();
		ready?.resolve(channel!);
		ready = undefined;
		flush();
		arm();
	}

	function sleeping(error?: unknown): void {
		phase = "parked";
		if (error) {
			ready?.reject(error);
			ready = undefined;
			process.stdout.write("\x1b[?2004h");
			process.stderr.write(
				`\r\nResume failed: ${String(error)}. Still parked; type to retry or Ctrl+D to close.\r\n`,
			);
			return;
		}
		process.stdout.write("\r\n\x1b[36mParked\x1b[0m  Type to resume  ·  Ctrl+D to close\r\n\x1b[?2004h");
		if (waiting || ready) wake();
	}

	const receive: Request = async (op, payload) => {
		switch (op) {
			case "boot":
				return checkpoint;
			case "listening":
				if (!reader) takeConsole();
				listening = true;
				flush();
				arm();
				return;
			case "suspend":
				listening = false;
				clearTimeout(timer);
				releaseConsole();
				return;
			case "activity":
				return arm();
			case "ready":
				if (phase !== "starting" || !listening) throw new Error("Invalid terminal handoff");
				resume();
				return;
			case "commit": {
				if (phase !== "checking" || !listening || waiting || ready) return false;
				const { journal, cmd } = payload as { journal: Checkpoint; cmd: string[] };
				for (const part of parts.values()) {
					if (part.blocker()) return false;
					part.check(journal);
				}
				for (const part of parts.values()) await part.parked?.();
				checkpoint = journal;
				launch = { cmd, cwd: journal.cwd, env: launch.env };
				phase = "retiring";
				return true;
			}
		}
		const part = parts.get(op.split(".", 1)[0]);
		if (!part) throw new Error(`Unknown hibernation operation: ${op}`);
		return part.handle(op, payload);
	};

	function wake(): void {
		phase = "starting";
		listening = false;
		try {
			if (checkpoint) {
				for (const part of parts.values()) part.check(checkpoint);
				process.stdout.write("\r\nRestoring OMP…\r\n");
			}
			const disconnected = Promise.withResolvers<void>();
			const link: Link = new Link(message => runtime.send(message), receive);
			const runtime = Bun.spawn([...launch.cmd, HIBERNATE_ARG, launcher], {
				cwd: launch.cwd,
				env: launch.env,
				stdin: "inherit",
				stdout: "inherit",
				stderr: "inherit",
				serialization: "advanced",
				ipc(message: Frame | Restart) {
					if (message.type === "restart") replacement = message;
					else
						void link.receive(message).catch(error => {
							// A reply to a runtime that just exited has nowhere to go.
							if (runtime.exitCode === null) done.reject(error);
						});
				},
				onDisconnect: () => disconnected.resolve(),
			});
			child = runtime;
			channel = link;
			void Promise.all([runtime.exited, disconnected.promise])
				.then(([code]) => {
					channel = undefined;
					child = undefined;
					link.disconnect();
					const clean = code === 0 && !runtime.signalCode;
					if (!clean) terminal.restore();
					if (phase === "closed") return;
					// An exiting runtime puts back the console mode it started under, where Ctrl+C kills the tab.
					if (saved !== null) {
						restoreConsoleInputMode(saved);
						enableConsoleVtInput();
					}
					// The checkpoint is committed: a crash during teardown loses nothing the supervisor holds.
					if (phase === "retiring") sleeping();
					else if (phase === "starting" && checkpoint && !(listening && clean)) {
						if (journal.transferring()) {
							done.reject(
								new Error(
									`Runtime exited after journal transfer (${code}); reopen ${checkpoint.file} manually`,
								),
							);
						} else {
							sleeping(new Error(`Runtime exited (${code})`));
						}
					} else done.resolve(code);
				})
				.catch(done.reject);
		} catch (error) {
			if (checkpoint) sleeping(error);
			else done.reject(error);
		}
	}

	const wasRaw = process.stdin.isRaw;
	let reader: { stop(): void } | null = null;
	let saved: number | null = null;
	function releaseConsole(): void {
		const active = reader;
		reader = null;
		active?.stop();
		if (saved !== null) restoreConsoleInputMode(saved);
		saved = null;
		process.stdin.setRawMode(!!wasRaw);
	}
	function takeConsole(): void {
		process.stdin.setRawMode(true);
		saved = enableConsoleVtInput();
		if (saved === null) throw new Error("Hibernation requires a local Windows VT console");
		const active = startConsoleInputReader((error, chunk) => {
			if (phase === "closed" || reader !== active) return;
			if (error) return done.reject(error);
			if (chunk.columns && chunk.rows) size = { columns: chunk.columns, rows: chunk.rows };
			if (chunk.text) {
				if (phase === "parked" && chunk.text === "\x04") return done.resolve(0);
				waiting += chunk.text;
				if (phase === "parked") return wake();
				arm();
			}
			if (phase === "ready" || phase === "starting") flush();
		});
		if (!active) throw new Error("Windows console input unavailable");
		reader = active;
	}
	const terminal = guardSupervisedTerminal(() => {
		phase = "closed";
		clearTimeout(timer);
		releaseConsole();
	});
	try {
		// Leave stdin to the first launch's session picker until the TUI signals "listening".
		try {
			wake();
			return { status: await done.promise, replacement };
		} finally {
			phase = "closed";
			clearTimeout(timer);
			ready?.reject(new Error("Session closed"));
			if (child && child.exitCode === null) {
				child.disconnect();
				await child.exited;
			}
		}
	} finally {
		terminal.cancel();
		process.stdout.write("\x1b[?2004l\x1b[?25h\x1b[0m");
		releaseConsole();
		try {
			await Promise.all(Array.from(parts.values(), part => part.close()));
		} finally {
			await closeDaemonClient();
		}
	}
}
