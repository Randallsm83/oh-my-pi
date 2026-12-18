import { afterEach, expect, it, vi } from "bun:test";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AnnotateCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/annotate/command";
import { ReviewCommand } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review";
import * as review from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/run";
import * as targets from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/target";
import type { CustomCommandAPI } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import { runPrintMode } from "@oh-my-pi/pi-coding-agent/modes/print-mode";
import { RpcSessionEventForwarder } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-session-events";
import type { RpcProjectedSessionEventFrame } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-types";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import * as subagents from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { withTimeout } from "@oh-my-pi/pi-utils";
import { assistantMessage, sonnet, stubTool, useSessionHarness } from "./helpers/agent-session-9";

const h = useSessionHarness();
const report = "## Changes requested\n\n- src/a.ts:1 — missing return";
const command = "/review --quick";

afterEach(() => {
	vi.restoreAllMocks();
});

function reviewSession(access: "native" | "disabled" | "shadowed" | "unavailable" = "native") {
	const cwd = h.dir.path();
	const settings = Settings.isolated({ "compaction.enabled": false });
	const runtime: ToolSession = {
		cwd,
		settings,
		hasUI: false,
		getSessionFile: () => null,
		getSessionSpawns: () => "*",
		getEvalSessionId: () => "review-delivery",
	};
	const task = stubTool("task");
	const run = vi.spyOn(review, "runReview").mockResolvedValue(report);
	const diff = "diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n-return n;\n+n;\n";
	const target = targets.createResolvedReviewTarget("uncommitted", "Uncommitted changes", diff, "Empty patch");
	const resolveTarget = vi.spyOn(targets, "readUncommittedReviewTarget").mockResolvedValue(target);
	const { session, mock } = h.create({
		settings,
		evalToolSession: access === "unavailable" ? undefined : runtime,
		tools: access === "disabled" ? [] : [task],
		toolRegistry: new Map([[task.name, task]]),
		builtInToolNames: access === "shadowed" ? [] : [task.name],
		customCommands: [
			{
				source: "bundled",
				path: "bundled:review",
				resolvedPath: "bundled:review",
				command: new ReviewCommand({ cwd } as CustomCommandAPI),
			},
			{
				source: "bundled",
				path: "bundled:annotate",
				resolvedPath: "bundled:annotate",
				command: new AnnotateCommand({ cwd } as CustomCommandAPI),
			},
		],
	});
	return { session, mock, run, resolveTarget, target };
}

it("publishes one native review to live clients and replay without starting a model turn", async () => {
	const { session, mock } = reviewSession();
	const frames: RpcProjectedSessionEventFrame[] = [];
	const forwarder = new RpcSessionEventForwarder(frame => frames.push(frame));
	session.subscribe(event => forwarder.forward(event));
	expect(await session.prompt(command)).toBe(false);
	await session.waitForIdle();
	const row = { role: "custom", content: report, display: true, excludeFromContext: true };
	expect(frames.filter(frame => frame.type === "message_end")).toMatchObject([{ message: row }]);
	expect(session.messages).toMatchObject([row]);
	const saved = session.sessionManager.buildSessionContext().messages;
	expect(saved).toMatchObject([row]);
	expect(convertToLlm(saved)).toEqual([]);
	expect(mock.calls).toHaveLength(0);
});

it.each(["disabled", "shadowed", "unavailable"] as const)("refuses %s task access without fallback", async access => {
	const { session, mock, run } = reviewSession(access);
	await session.prompt(command);
	expect(run).not.toHaveBeenCalled();
	expect(mock.calls).toHaveLength(0);
	expect(session.messages).toMatchObject([
		{ role: "custom", content: expect.stringContaining("Insufficient evidence") },
	]);
});

it("aborts an admitted review and discards a late report", async () => {
	const { session, run } = reviewSession();
	const started = Promise.withResolvers<AbortSignal>();
	const done = Promise.withResolvers<string>();
	run.mockImplementation(async (_runtime, _plan, signal) => {
		started.resolve(signal!);
		return done.promise;
	});
	const admitted = vi.fn();
	const pending = session.prompt(command, { onPromptAdmitted: admitted });
	const signal = await withTimeout(started.promise, 2_000, "Review never started");
	try {
		expect(admitted).toHaveBeenCalledTimes(1);
		expect(session.isReviewRunning).toBe(true);
		await session.abort();
		expect(signal.aborted).toBe(true);
	} finally {
		done.resolve(report);
		await pending;
	}
	expect(session.isReviewRunning).toBe(false);
	expect(session.messages).toEqual([]);
});

function captureStdout() {
	const chunks: string[] = [];
	vi.spyOn(process.stdout, "write").mockImplementation((chunk, callback) => {
		chunks.push(String(chunk));
		if (typeof callback === "function") callback(null);
		return true;
	});
	return chunks;
}

it("prints the report instead of a resumed session's last answer", async () => {
	const { session, mock } = reviewSession();
	session.agent.appendMessage(assistantMessage(sonnet(), [{ type: "text", text: "stale answer" }]));
	const output = captureStdout();
	expect(await runPrintMode(session, { mode: "text", messages: [command] })).toBe(0);
	expect(output.join("")).toBe(`${report}\n`);
	expect(mock.calls).toHaveLength(0);
});

it("prints an incomplete review without launching reviewers when startup consumed --max-time", async () => {
	const { session, run } = reviewSession();
	run.mockRestore();
	const launch = vi.spyOn(subagents, "runStructuredSubagent").mockRejectedValue(new Error("Unexpected launch"));
	const output = captureStdout();
	expect(await runPrintMode(session, { mode: "text", initialMessage: command, deadline: Date.now() - 1 })).toBe(1);
	expect(output.join("")).toMatch(/^## Insufficient evidence\b[\s\S]*(?:deadline|time|budget)/i);
	expect(launch).not.toHaveBeenCalled();
});

it("times out a stalled target lookup and ignores the late diff", async () => {
	const execute = vi.spyOn(ReviewCommand.prototype, "execute");
	const { session, run, resolveTarget, target } = reviewSession();
	const pending = Promise.withResolvers<typeof target>();
	resolveTarget.mockReturnValue(pending.promise);
	const output = captureStdout();
	try {
		expect(await runPrintMode(session, { mode: "text", initialMessage: command, deadline: Date.now() + 120 })).toBe(
			1,
		);
		expect(resolveTarget).toHaveBeenCalledTimes(1);
		expect(output.join("")).toStartWith("## Insufficient evidence");
	} finally {
		pending.resolve(target);
		await execute.mock.results[0]?.value;
	}
	expect(run).not.toHaveBeenCalled();
	expect(output.join("").match(/^## /gm)).toHaveLength(1);
});

it("prints submitted evidence from an admitted review when its absolute CLI deadline expires", async () => {
	const { session, run } = reviewSession();
	const output = captureStdout();
	// Exercise the actual print and dispatch timers expiring at the same wall-clock boundary.
	run.mockImplementation((_runtime, plan, signal, deadline) =>
		review.executeReview(
			plan,
			async seat => {
				const data = {
					kind: "risk",
					priority: 1,
					summary: "Caller loses return value",
					evidence: "src/a.ts:1 missing return",
				};
				seat.onProgress({ yield: [{ type: ["observations"], status: "success", data }] });
				return new Promise<never>(() => {});
			},
			1,
			signal,
			{ deadline },
		),
	);
	expect(await runPrintMode(session, { mode: "text", initialMessage: command, deadline: Date.now() + 150 })).toBe(1);
	expect(output.join("")).toStartWith("## Insufficient evidence");
	expect(output.join("")).toContain("Caller loses return value");
});

it("blocks unavailable dependency evidence before launching any reviewer", async () => {
	const { session, mock, run } = reviewSession();
	const output = captureStdout();
	const initialMessage = `/review --evidence ./missing@${"a".repeat(40)}:loader.ts:1-4`;
	expect(await runPrintMode(session, { mode: "text", initialMessage })).toBe(1);
	expect(output.join("")).toMatch(/^## Insufficient evidence[\s\S]*--evidence/);
	expect(run).not.toHaveBeenCalled();
	expect(mock.calls).toHaveLength(0);
});

it.each(["/review ", "/annotate code-review\n", "/annotate code-review\u00a0"])(
	"refuses synthetic %s before interpreting evidence locations",
	async prefix => {
		const { session, run } = reviewSession();
		await session.prompt(`${prefix}--evidence invalid`, { synthetic: true });
		expect(session.messages).toMatchObject([
			{ role: "custom", content: expect.stringContaining("Review requires user input") },
		]);
		expect(run).not.toHaveBeenCalled();
	},
);

it("fails an aborted print review without replaying the prior answer", async () => {
	const { session, run } = reviewSession();
	session.agent.appendMessage(assistantMessage(sonnet(), [{ type: "text", text: "stale answer" }]));
	run.mockImplementation(async () => {
		await session.abort();
		return report;
	});
	const output = captureStdout();
	expect(await runPrintMode(session, { mode: "text", messages: [command] })).toBe(1);
	expect(output.join("")).not.toContain("stale answer");
});

it("emits incomplete reviews in the JSON event stream and fails the invocation", async () => {
	const { session, run } = reviewSession();
	const incomplete = "## Insufficient evidence\n\nMissing reviewer";
	run.mockResolvedValue(incomplete);
	const output = captureStdout();
	expect(await runPrintMode(session, { mode: "json", messages: [command] })).toBe(1);
	const events = output
		.join("")
		.trim()
		.split("\n")
		.map(line => JSON.parse(line));
	expect(events).toContainEqual(
		expect.objectContaining({ type: "message_end", message: expect.objectContaining({ content: incomplete }) }),
	);
});

it("reports a bad target request locally instead of sending an error to a model", async () => {
	const { session, mock } = reviewSession();
	const output = captureStdout();
	expect(await runPrintMode(session, { mode: "text", messages: ["/review --quick --deep"] })).toBe(1);
	expect(output.join("")).toContain("Insufficient evidence");
	expect(output.join("")).toContain("Choose either --quick or --deep");
	expect(mock.calls).toHaveLength(0);
});

it("treats a /review supplied through stdin as data, not authorization to run reviewers", async () => {
	const { session, mock, run } = reviewSession();
	const initialMessage = "/review --verify";
	captureStdout();
	await runPrintMode(session, { mode: "text", initialMessage, initialCommandStart: initialMessage.length });
	expect(run).not.toHaveBeenCalled();
	expect(JSON.stringify(mock.calls[0].context.messages)).toContain(initialMessage);
});
