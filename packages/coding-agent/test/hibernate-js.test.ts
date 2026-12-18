import { afterEach, describe, expect, it } from "bun:test";
import * as path from "node:path";
import type { AgentTool } from "@oh-my-pi/pi-agent-core";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { resolveJsKernelIdentity } from "@oh-my-pi/pi-coding-agent/eval/js/index";
import {
	disposeAllVmContexts,
	disposeVmContextsByOwner,
	executeInVmContext,
	hasVmContextOwnedBy,
	invokeJsTool,
	JsRunStoppedError,
} from "@oh-my-pi/pi-coding-agent/eval/js/context-manager";
import { getEvalState } from "@oh-my-pi/pi-coding-agent/eval/state";
import {
	initJsClient,
	jsBlocker,
	prepareJsClient,
	restoreJsState,
} from "@oh-my-pi/pi-coding-agent/hibernate/js-client";
import { createJsHost } from "@oh-my-pi/pi-coding-agent/hibernate/js-host";
import {
	attachClient,
	bindEvalOwner,
	type Checkpoint,
	type HostPart,
	Link,
	setParking,
} from "@oh-my-pi/pi-coding-agent/hibernate/link";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";

let host: HostPart;
let child: Link;
let parent: Link;
let owner: string;

function checkpoint(): Checkpoint {
	const id = crypto.randomUUID();
	return { id, file: path.join(process.cwd(), `${id}.jsonl`), cwd: process.cwd(), leaf: null };
}

function connect(wake?: Checkpoint): void {
	if (!wake) host = createJsHost((op, payload) => parent.call(op, payload));
	parent = new Link(message => void child.receive(structuredClone(message)), host.handle);
	child = new Link(message => void parent.receive(structuredClone(message)));
	owner = crypto.randomUUID();
	attachClient(child, wake);
	initJsClient(child);
	bindEvalOwner(() => owner);
}

function sessionFor({ id, file, cwd }: Checkpoint, tool?: AgentTool): ToolSession {
	const ownerId = owner;
	return {
		cwd,
		hasUI: true,
		tuiTranscript: true,
		settings: Settings.isolated(),
		getSessionId: () => id,
		getSessionFile: () => file,
		getSessionSpawns: () => null,
		getEvalKernelOwnerId: () => ownerId,
		getToolByName: name => (name === tool?.name ? tool : undefined),
	};
}

async function run(
	session: ToolSession,
	code: string,
	options?: { reset?: boolean; signal?: AbortSignal },
): Promise<string> {
	const { sessionKey, ownerId } = resolveJsKernelIdentity(session);
	let text = "";
	await executeInVmContext({
		sessionKey,
		sessionId: sessionKey,
		ownerId,
		cwd: session.cwd,
		session,
		filename: "retention.js",
		code,
		reset: options?.reset,
		runState: {
			signal: options?.signal,
			onText: chunk => {
				text += chunk;
			},
		},
	});
	return text.trim();
}

/** Mirrors a committed park: the supervisor checks and detaches, then the old runtime retires and a new one boots. */
async function wake(check: Checkpoint): Promise<void> {
	expect(jsBlocker(check.id, check.file, check.cwd)).toBeUndefined();
	setParking(true);
	host.check(check);
	await host.parked?.();
	await disposeVmContextsByOwner(owner);
	child.disconnect();
	parent.disconnect();
	attachClient(undefined, undefined);
	host.check(check);
	connect(check);
	await prepareJsClient();
	host.resumed?.();
}

afterEach(async () => {
	setParking(false);
	try {
		await disposeAllVmContexts();
	} finally {
		attachClient(undefined, undefined);
		child.disconnect();
		parent.disconnect();
		await host.close();
	}
});

describe("retained JavaScript evaluation", () => {
	it("keeps a closure and routes its first post-wake tool invocation to the new session", async () => {
		connect();
		const check = checkpoint();
		const tool: AgentTool = {
			name: "epoch",
			label: "epoch",
			description: "Current client",
			parameters: { type: "object", properties: {} },
			execute: async () => ({ content: [{ type: "text", text: "old" }], details: {} }),
		};
		await run(
			sessionFor(check, tool),
			`const next = (() => { let n = 4; return () => ++n; })();
			tool(async function probe() { return [next(), (await tool.epoch({})).text]; });`,
		);
		await wake(check);
		const session = sessionFor(check, {
			...tool,
			execute: async () => ({ content: [{ type: "text", text: "fresh" }], details: {} }),
		});
		expect(getEvalState(session)?.runtimes[0]?.alive).toBe(false);
		restoreJsState(session);
		expect(getEvalState(session)?.runtimes[0]?.alive).toBe(true);
		expect(hasVmContextOwnedBy(owner)).toBe(true);
		const result = await invokeJsTool(
			{ op: "call", name: "probe", args: {} },
			{ ...resolveJsKernelIdentity(session), session },
		);
		expect(result).toEqual({ ok: true, value: [5, "fresh"] });
		expect(await run(session, "print(next());")).toBe("6");
		await wake(check);
		expect(await run(sessionFor(check), "print(typeof next);", { reset: true })).toBe("undefined");
	}, 20_000);

	it("keeps the current attachment when another resource vetoes a park", async () => {
		connect();
		const session = sessionFor(checkpoint());
		await run(session, "const before = 8;");
		await host.parked?.();
		host.resumed?.();
		expect(await run(session, "print(before);")).toBe("8");
	}, 20_000);

	it("keeps other owners off the retained worker and stays awake while their local worker lives", async () => {
		connect();
		const check = checkpoint();
		const main = sessionFor(check);
		// Same journal, but not the bound interactive owner (e.g. before the TUI binds its owner).
		const unbound = { ...main, getEvalKernelOwnerId: () => "other" };
		await expect(run(unbound, "print(1);")).rejects.toThrow(/owner/i);
		await run(main, "const shared = 1;");
		// Not interactive, but on the held session key (e.g. a subagent sharing the main eval session).
		await expect(run({ ...unbound, tuiTranscript: false }, "print(shared);")).rejects.toThrow(/owner/i);
		const subagent = { ...sessionFor(checkpoint()), tuiTranscript: false, getEvalKernelOwnerId: () => "subagent" };
		expect(await run(subagent, "print(typeof shared);")).toBe("undefined");
		expect(jsBlocker(check.id, check.file, check.cwd)).toBeDefined();
		await disposeVmContextsByOwner("subagent");
		expect(jsBlocker(check.id, check.file, check.cwd)).toBeUndefined();
		await wake(check);
		// Woken, before the bound owner's first cell: no local session holds the key, so the lease alone refuses.
		await expect(run({ ...unbound, tuiTranscript: false }, "print(shared);")).rejects.toThrow(/owner/i);
		expect(await run(sessionFor(check), "print(shared);")).toBe("1");
	}, 20_000);

	it("blocks parking during a bridge call and keeps state when cancellation unwinds it", async () => {
		connect();
		const check = checkpoint();
		const entered = Promise.withResolvers<void>();
		const abort = new AbortController();
		const session = sessionFor(check, {
			name: "hold",
			label: "hold",
			description: "Wait for cancellation",
			parameters: { type: "object", properties: {} },
			async execute(_id, _args, signal) {
				const stopped = Promise.withResolvers<never>();
				signal?.addEventListener("abort", () => stopped.reject(signal.reason), { once: true });
				entered.resolve();
				return stopped.promise;
			},
		});
		await run(session, "const before = 37;");
		const active = run(session, "await tool.hold({});", { signal: abort.signal });
		await Promise.race([entered.promise, active]);
		expect(jsBlocker(check.id, check.file, check.cwd)).toBeDefined();
		expect(host.blocker()).toBeDefined();
		abort.abort(new Error("cancelled"));
		// Not `expect().rejects`: Bun's synchronous wait there withholds the worker's IPC reply past the unwind grace.
		expect(await active.catch(error => error)).toBeInstanceOf(JsRunStoppedError);
		await wake(check);
		expect(await run(sessionFor(check), "print(before);")).toBe("37");
	}, 20_000);

	it("refuses another journal and releases the old VM on a switch before any resumed cell", async () => {
		connect();
		const check = checkpoint();
		await run(sessionFor(check), "const privateValue = 21;");
		const other = checkpoint();
		expect(() => host.check({ ...check, id: other.id })).toThrow(/session/i);
		expect(() => host.check({ ...check, file: other.file })).toThrow(/session/i);
		await wake(check);
		await expect(run(sessionFor({ ...check, id: other.id }), "print(privateValue);")).rejects.toThrow(/session/i);
		const next = sessionFor(other);
		await disposeVmContextsByOwner(owner, { keepSessionId: resolveJsKernelIdentity(next).sessionKey });
		expect(await run(next, "print(typeof privateValue);")).toBe("undefined");
	}, 20_000);

	it("pins a crashed worker across a wake until an explicit reset", async () => {
		connect();
		const check = checkpoint();
		const session = sessionFor(check);
		// Import inside the cell: exit must target the worker, not the test runner.
		await expect(run(session, 'const runtime = await import("node:process"); runtime.exit(17);')).rejects.toThrow(
			/worker crashed/i,
		);
		await expect(run(session, 'print("ran after loss");')).rejects.toThrow(/reset/i);
		await wake(check);
		const woken = sessionFor(check);
		restoreJsState(woken);
		expect(getEvalState(woken)?.runtimes[0]?.alive).toBe(false);
		await expect(run(woken, 'print("ran after loss");')).rejects.toThrow(/reset/i);
		expect(await run(woken, "print(2 + 3);", { reset: true })).toBe("5");
	}, 20_000);

	it("surfaces a refused supervisor startup instead of running an unprotected worker", async () => {
		connect();
		const session = sessionFor(checkpoint());
		const refuse = parent.handle("js.start", () => {
			throw new Error("supervisor refused startup");
		});
		await expect(run(session, 'print("unprotected");')).rejects.toThrow(/supervisor refused startup/);
		refuse();
		// The refused worker never held state, so starting one needs no reset.
		expect(await run(session, 'print("protected");')).toBe("protected");
	}, 20_000);
});
