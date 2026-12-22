import { expect, test } from "bun:test";
import * as path from "node:path";
import { Process, ProcessStatus, PtySession } from "@oh-my-pi/pi-natives";
import { TempDir } from "@oh-my-pi/pi-utils";
import { SessionManager } from "../src/session/session-manager";
import { IsolatedDaemon, waitFor } from "./fixtures/daemon-harness";

const answer = "Saved answer for the restart regression";
const resumePrefix = ["omp-wrapper", "--"];

/** Decoded argv of the newest OSC 7577 report in `text`. */
function lastReportArgv(text: string): string[] | undefined {
	const report = text.match(/\x1b\]7577;[^\x1b]*\x1b\\/g)?.at(-1);
	const argv = report?.match(/[;:]argv=([^:]*)/)?.[1];
	return argv?.split(",").map(part => Buffer.from(part, "base64").toString("utf8"));
}

async function createJournal(cwd: string): Promise<string> {
	const session = SessionManager.create(cwd, path.join(cwd, "sessions"));
	try {
		session.appendMessage({ role: "user", content: "Saved question", timestamp: 1 });
		session.appendMessage({
			role: "assistant",
			provider: "anthropic",
			model: "claude-sonnet-4-5",
			api: "anthropic-messages",
			content: [{ type: "text", text: answer }],
			stopReason: "stop",
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { total: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			},
			timestamp: 2,
		});
		await session.ensureOnDisk();
		const file = session.getSessionFile();
		if (!file) throw new Error("Expected a persisted session");
		return file;
	} finally {
		await session.close();
	}
}

// Keep signals and the synthetic TTY in a disposable supervisor, never the test runner's console.
async function runSupervisor(mode: string, exit: "crash" | "interrupt" | "clean") {
	const runtime =
		exit === "crash" ? 'require("node:fs").writeSync(1, "\\x1b[?9001h"); process.exit(73)' : "process.exit(0)";
	const source = `
		import * as fs from "node:fs";
		import * as postmortem from "@oh-my-pi/pi-utils/postmortem";
		import { superviseRestarts } from "./src/cli/restart-supervisor";
		import { superviseIdle } from "./src/hibernate/host";
		postmortem.installProcessHandlers();
		Object.defineProperty(process.stdout, "isTTY", { value: true });
		process.stdin.setRawMode = () => process.stdin;
		const running = superviseRestarts([process.execPath, "-e", ${JSON.stringify(runtime)}], undefined,
			${mode === "idle"} ? (launch, launcher) => superviseIdle(launch, launcher, 1000) : undefined);
		if (${exit === "interrupt"}) {
			fs.writeSync(1, "\\x1b[?9001h");
			process.emit("SIGINT");
		}
		process.exitCode = await running;
	`;
	const proc = Bun.spawn([process.execPath, "-e", source], {
		cwd: path.join(import.meta.dir, ".."),
		stdin: "ignore",
		stdout: "pipe",
		stderr: "pipe",
		timeout: 5000,
	});
	const [code, output, error] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	expect(code, error).toBe({ interrupt: 130, crash: 73, clean: 0 }[exit]);
	if (exit === "clean") {
		expect(output).not.toContain("\x1b[?9001l");
		return;
	}
	expect(output).toContain("\x1b[?9001h");
	expect(output.lastIndexOf("\x1b[?9001l")).toBeGreaterThan(output.lastIndexOf("\x1b[?9001h"));
}

for (const mode of ["restart", "idle"]) {
	test(`${mode} supervisor restores shell keys when the runtime dies without cleanup`, () =>
		runSupervisor(mode, "crash"));
	test(`SIGINT restores shell keys and exits the ${mode} supervisor with status 130`, () =>
		runSupervisor(mode, "interrupt"));
	test(`${mode} supervisor leaves clean runtime handoffs alone`, () => runSupervisor(mode, "clean"));
}

test("two terminal restarts reopen the journal, keep the --resume-prefix launch flag, and retain no previous runtime", async () => {
	using dir = TempDir.createSync("omp-supervised-restart-");
	await using daemon = await IsolatedDaemon.running();
	const cwd = dir.path();
	const file = await createJournal(cwd);
	const args = [
		path.join(import.meta.dir, "../src/cli.ts"),
		"--offline",
		"--no-tools",
		"--no-extensions",
		"--no-context-files",
		"--prepaint=off",
		`--resume=${file}`,
		"--resume-prefix",
		JSON.stringify(resumePrefix),
	];
	if (process.platform !== "win32") args.unshift(path.join(import.meta.dir, "fixtures/restart-supervisor.ts"));

	const pty = new PtySession();
	let output = "";
	let changed = Promise.withResolvers<void>();
	let settled = false;
	const done = pty
		.startArgv(
			{
				application: process.execPath,
				args,
				cwd,
				env: {
					TERM: "xterm-256color",
					PI_CODING_AGENT_DIR: path.join(cwd, "agent"),
					OSC7577_TOKEN: "supervised-restart-token-0123",
					// The CI runner sets this to 1, which makes omp treat its terminal as headless and report nothing.
					PI_TEST_RUNTIME: "",
					OMP_DAEMON_DIR: daemon.dir,
					OMP_HIBERNATE_MS: "",
				},
				cols: 100,
				rows: 40,
				timeoutMs: 20_000,
			},
			(error, chunk) => {
				if (error) changed.reject(error);
				else {
					output += chunk;
					changed.resolve();
				}
			},
		)
		.finally(() => {
			settled = true;
			changed.resolve();
		});
	try {
		let previous: Process | undefined;
		for (const command of ["/restart", "/restart", "/quit"]) {
			if (previous) {
				// The old runtime may redraw the answer after receiving /restart.
				// Wait for it to exit rather than mistaking that output for the replacement.
				expect(await previous.waitForExit({ timeoutMs: 15_000 })).toBe(true);
				expect(previous.status()).toBe(ProcessStatus.Exited);
			}
			let children: Process[] = [];
			let renderedAnswer = false;
			while (!settled) {
				// Teardown disables bracketed paste; the replacement enables it before
				// its first frame. Ignore any delayed redraw from the old runtime.
				const stopped = previous ? output.indexOf("\x1b[?2004l") : -1;
				const started = previous && stopped >= 0 ? output.indexOf("\x1b[?2004h", stopped) : -1;
				renderedAnswer = previous ? started >= 0 && output.indexOf(answer, started) >= 0 : output.includes(answer);
				const launcher = Process.fromPid(pty.pid() ?? 0);
				children = launcher?.children().filter(child => child.status() === ProcessStatus.Running) ?? [];
				if (renderedAnswer && children.length > 0 && lastReportArgv(output)) break;
				await changed.promise;
				changed = Promise.withResolvers<void>();
			}
			if (!renderedAnswer) throw new Error(`Saved answer did not appear after restart: ${output.slice(-1200)}`);
			expect(lastReportArgv(output)?.slice(0, 2)).toEqual(resumePrefix);
			expect(children).toHaveLength(1);
			const runtime = children[0];
			if (previous) expect(runtime?.pid).not.toBe(previous.pid);
			previous = runtime;
			output = "";
			pty.write(`${command}\r`);
		}
		expect(await done).toMatchObject({ exitCode: 0, timedOut: false });
		expect(previous?.status()).toBe(ProcessStatus.Exited);
	} finally {
		if (!settled) pty.kill();
		await done;
	}
}, 25_000);

test.skipIf(process.platform !== "win32")(
	"the supervisor of an untrusted project is untrusted itself, as are the workers it starts",
	async () => {
		using dir = TempDir.createSync("omp-untrusted-supervisor-");
		const report = dir.join("report.json");
		// Records the supervisor's environment instead of starting the runtime.
		await Bun.write(
			dir.join("preload.ts"),
			`import * as fs from "node:fs";
			Bun.spawn = () => {
				fs.writeFileSync(${JSON.stringify(report)}, JSON.stringify(process.env.OMP_UNTRUSTED_PROJECT ?? null));
				process.exit(0);
			};`,
		);
		for (const [flags, expected] of [
			[["--untrusted-project"], "1"],
			[[], null],
		] as const) {
			await new PtySession().startArgv(
				{
					application: process.execPath,
					args: ["--preload", dir.join("preload.ts"), path.join(import.meta.dir, "../src/cli.ts"), ...flags],
					cwd: dir.path(),
					env: { TERM: "xterm-256color", PI_CODING_AGENT_DIR: dir.join("agent"), OMP_HIBERNATE_MS: "600000" },
					cols: 80,
					rows: 24,
					timeoutMs: 15_000,
				},
				() => {},
			);
			expect(await Bun.file(report).json()).toBe(expected);
			await Bun.file(report).delete();
		}
	},
	35_000,
);

test.skipIf(process.platform !== "win32")(
	"typing into a parked terminal restores the same journal and preserves the draft",
	async () => {
		using dir = TempDir.createSync("omp-idle-");
		await using daemon = await IsolatedDaemon.running();
		const cwd = dir.path();
		const file = await createJournal(cwd);
		const pty = new PtySession();
		let output = "";
		let closed = false;
		const done = pty
			.startArgv(
				{
					application: process.execPath,
					args: [
						path.join(import.meta.dir, "../src/cli.ts"),
						"--offline",
						"--no-tools",
						"--no-extensions",
						"--no-context-files",
						`--resume=${file}`,
					],
					cwd,
					env: {
						TERM: "xterm-256color",
						PI_CODING_AGENT_DIR: path.join(cwd, "agent"),
						OMP_DAEMON_DIR: daemon.dir,
						OMP_HIBERNATE_MS: "1000",
						OMP_SKIP_SETUP: "1",
					},
					cols: 110,
					rows: 40,
					timeoutMs: 20_000,
				},
				(error, chunk) => {
					output += error ? String(error) : chunk;
				},
			)
			.finally(() => {
				closed = true;
			});
		const visible = (text: string) =>
			waitFor(() => {
				if (closed) throw new Error(`Terminal exited before ${text}: ${output.slice(-1200)}`);
				return output.includes(text);
			}, text);
		try {
			await visible(answer);
			const launcher = Process.fromPid(pty.pid() ?? 0);
			const first = launcher?.children().find(child => child.status() === ProcessStatus.Running);
			await visible("Type to resume");
			expect(first?.status()).toBe(ProcessStatus.Exited);
			output = "";
			pty.write("draft-at-wake");
			await visible(answer);
			await visible("draft-at-wake");
			const second = launcher?.children().find(child => child.status() === ProcessStatus.Running);
			// The idle clock runs in the separate supervisor, outside bun:test's fake timers.
			await Bun.sleep(1300);
			expect(output).not.toContain("Type to resume");
			expect(second?.status()).toBe(ProcessStatus.Running);
			pty.write("\x15");
			await visible("Type to resume");
			expect(second?.status()).toBe(ProcessStatus.Exited);
			pty.write("\x04");
			expect(await done).toMatchObject({ exitCode: 0, timedOut: false });
			expect(output.match(/Restoring OMP/g)).toHaveLength(1);
			expect(output.match(/Type to resume/g)).toHaveLength(1);
		} finally {
			if (!closed) pty.kill();
			await done;
		}
	},
	25_000,
);
