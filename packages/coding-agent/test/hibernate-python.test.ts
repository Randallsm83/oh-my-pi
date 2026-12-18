import * as path from "node:path";
import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { EvalKernelNotRunningError } from "@oh-my-pi/pi-coding-agent/eval/executor-base";
import {
	callPythonTool,
	describePythonTools,
	disposeKernelSessionsByOwner,
	executePython,
} from "@oh-my-pi/pi-coding-agent/eval/py/executor";
import { disposePyToolBridge } from "@oh-my-pi/pi-coding-agent/eval/py/tool-bridge";
import { envPassthroughKey } from "@oh-my-pi/pi-coding-agent/eval/py/runtime";
import { formatEvalStateContext } from "@oh-my-pi/pi-coding-agent/eval/state";
import { attachClient, bindEvalOwner, Link, setParking } from "@oh-my-pi/pi-coding-agent/hibernate/link";
import {
	initPythonClient,
	preparePythonClient,
	pythonBlocker,
	restorePythonState,
} from "@oh-my-pi/pi-coding-agent/hibernate/python-client";
import { TERMINAL_OWNER_ENV } from "@oh-my-pi/pi-coding-agent/tools/browser/terminal-owner";
import { createPythonHost } from "@oh-my-pi/pi-coding-agent/hibernate/python-host";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { procmgr, TempDir } from "@oh-my-pi/pi-utils";

function tab() {
	const dir = TempDir.createSync("hibernate-python-");
	const cwd = dir.path();
	const checkpoint = { id: crypto.randomUUID(), file: dir.join("session.jsonl"), leaf: null, cwd };
	const evalId = `session:${checkpoint.file}:cwd:${cwd}`;
	let owner = "";
	let server: Link;
	let client: Link;
	const host = createPythonHost((op, payload) => server.call(op, payload));
	async function launch(settings = Settings.isolated()) {
		const kernelOwnerId = crypto.randomUUID();
		const toolSession: ToolSession = {
			cwd,
			settings,
			hasUI: true,
			getSessionId: () => checkpoint.id,
			getSessionFile: () => checkpoint.file,
			getSessionSpawns: () => null,
			getEvalKernelOwnerId: () => kernelOwnerId,
			getEvalSessionId: () => evalId,
			getToolByName: name =>
				name === "ping"
					? {
							name,
							label: name,
							description: "Identify the current runtime",
							parameters: type({}),
							execute: async () => ({ content: [{ type: "text", text: kernelOwnerId }], details: undefined }),
						}
					: undefined,
		};
		server = new Link(frame => void client.receive(structuredClone(frame)), host.handle);
		client = new Link(frame => void server.receive(structuredClone(frame)));
		attachClient(client, owner ? checkpoint : undefined);
		initPythonClient(client);
		await preparePythonClient();
		restorePythonState(toolSession);
		bindEvalOwner(() => kernelOwnerId);
		owner = kernelOwnerId;
		return { cwd, settings, kernelOwnerId, toolSession, sessionId: `python:${evalId}` };
	}
	return {
		launch,
		host,
		checkpoint,
		async park() {
			// Same order as the supervisor: blockers and checkpoint at commit, then the runtime retires and detaches.
			expect(pythonBlocker()).toBeUndefined();
			setParking(true);
			expect(host.blocker()).toBeUndefined();
			host.check(checkpoint);
			await host.parked?.();
			await disposeKernelSessionsByOwner(owner);
			await disposePyToolBridge();
			client.disconnect();
			server.disconnect();
			attachClient(undefined, undefined);
		},
		async [Symbol.asyncDispose]() {
			try {
				setParking(false);
				await disposeKernelSessionsByOwner(owner);
			} finally {
				attachClient(undefined, undefined);
				await host.close();
				await disposePyToolBridge();
				dir[Symbol.dispose]();
			}
		},
	};
}

it("does not boot a Python interpreter to look up an absent kernel-defined tool", async () => {
	await using h = tab();
	const session = await h.launch();
	await expect(describePythonTools(["missing"], session)).rejects.toBeInstanceOf(EvalKernelNotRunningError);
});

it("keeps the Python environment key for a restored runtime that only claims the terminal under a new pid", () => {
	const saved = [process.env[TERMINAL_OWNER_ENV], process.env.PI_HIBERNATE_KEY_PROBE];
	const key = (owner: string, probe: string) => {
		process.env[TERMINAL_OWNER_ENV] = owner;
		process.env.PI_HIBERNATE_KEY_PROBE = probe;
		procmgr.refreshShellConfigCache();
		return envPassthroughKey(Settings.isolated());
	};
	try {
		const first = key("111", "a");
		expect(key("222", "a")).toBe(first);
		expect(key("222", "b")).not.toBe(first);
	} finally {
		for (const [index, name] of [TERMINAL_OWNER_ENV, "PI_HIBERNATE_KEY_PROBE"].entries()) {
			if (saved[index] === undefined) delete process.env[name];
			else process.env[name] = saved[index];
		}
		procmgr.refreshShellConfigCache();
	}
});

describe.skipIf(Bun.env.PI_PYTHON_INTEGRATION !== "1")("retained Python subprocess", () => {
	it("serves a nested tool through the new bridge before the first cell and keeps the exact Python object", async () => {
		await using h = tab();
		const first = await h.launch();
		const seed = await executePython(
			[
				"import os",
				"kept = object()",
				"@tool",
				"async def who() -> str:",
				"    return await tool.ping({})",
				"print(os.getpid(), id(kept))",
			].join("\n"),
			{ ...first, filename: path.join(first.cwd, "seed.py") },
		);
		expect(seed.output.trim()).toMatch(/^\d+ \d+$/);
		expect(() => h.host.check({ ...h.checkpoint, file: "another.jsonl" })).toThrow(/checkpoint/);
		await h.park();
		const next = await h.launch();
		const context = formatEvalStateContext(next.toolSession, { historyHasEval: true });
		expect(context).toContain("Python: alive;");
		expect(context).toContain("seed.py");
		await expect(callPythonTool("who", {}, { ...next, kernelOwnerId: "other" })).rejects.toBeInstanceOf(
			EvalKernelNotRunningError,
		);
		expect(await callPythonTool("who", {}, next)).toEqual({ ok: true, value: next.kernelOwnerId });
		const result = await executePython("print(os.getpid(), id(kept))\nprint(await tool.ping({}))", next);
		expect(result.output.trim()).toBe(`${seed.output.trim()}\n${next.kernelOwnerId}`);
	});

	it("releases a parked worker when the owner closes before running another cell", async () => {
		await using h = tab();
		const first = await h.launch();
		expect((await executePython("@tool\ndef saved(): return 42", first)).exitCode).toBe(0);
		await h.park();
		const next = await h.launch();
		await disposeKernelSessionsByOwner(next.kernelOwnerId);
		await expect(callPythonTool("saved", {}, next)).rejects.toBeInstanceOf(EvalKernelNotRunningError);
	});

	it("refuses changed env grants at attach and while running until an explicit reset", async () => {
		await using h = tab();
		const first = await h.launch();
		expect((await executePython("kept = 21", first)).exitCode).toBe(0);
		const changed = Settings.isolated({ "eval.envPassthrough.names": ["OMP_PY_TEST_NEW_GRANT"] });
		await expect(executePython("kept = 0", { ...first, settings: changed })).rejects.toThrow(/reset/);
		expect((await executePython("print(kept * 2)", first)).output.trim()).toBe("42");
		await h.park();
		const next = await h.launch(changed);
		await expect(executePython("kept = 0", next)).rejects.toThrow(/reset/);
		await expect(describePythonTools(["missing"], next)).rejects.toThrow(/reset/);
		const reset = await executePython("print('kept' in globals())", { ...next, reset: true });
		expect(reset.output.trim()).toBe("False");
	});

	it("does not replace a lost process or replay its interrupted cell", async () => {
		await using h = tab();
		const session = await h.launch();
		const marker = path.join(session.cwd, "replays.bin");
		const result = await executePython(
			`import os\nwith open(${JSON.stringify(marker)}, "ab") as f:\n    f.write(b"x")\nos._exit(9)`,
			session,
		);
		expect(result.cancelled).toBe(true);
		await expect(executePython("print('new')", session)).rejects.toThrow(/reset/);
		await h.park();
		const next = await h.launch();
		await expect(executePython("print('new')", next)).rejects.toThrow(/reset/);
		expect(await Bun.file(marker).bytes()).toHaveLength(1);
		const reset = await executePython("print(42)", { ...next, reset: true });
		expect(reset.output.trim()).toBe("42");
	});

	it("blocks parking during a cell and interrupts it without losing its variables", async () => {
		await using h = tab();
		const session = await h.launch();
		const stop = new AbortController();
		let blocker: string | undefined;
		const result = await executePython(
			"import asyncio\nkept = 42\nprint('ready', flush=True)\nawait asyncio.sleep(20)",
			{
				...session,
				signal: stop.signal,
				onChunk: text => {
					if (text.includes("ready")) {
						blocker = pythonBlocker();
						stop.abort();
					}
				},
			},
		);
		expect(blocker).toBeDefined();
		expect(result.cancelled).toBe(true);
		expect((await executePython("print(kept)", session)).output.trim()).toBe("42");
	});
});
