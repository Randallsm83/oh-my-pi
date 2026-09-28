import { afterEach, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent } from "@oh-my-pi/pi-agent-core";
import { createMockModel, type MockModelOptions, type MockResponse } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { convertToLlm, USER_INTERRUPT_LABEL } from "@oh-my-pi/pi-coding-agent/session/messages";
import { isAdvisorCard } from "@oh-my-pi/pi-coding-agent/session/queued-messages";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createTestRegistry, disposeTestSessions, onDispose, sonnet } from "./helpers/t-agent-session-7";

afterEach(disposeTestSessions);

/** A provider call that parks until `release()`, then answers `response`; `reached` resolves once it parks. */
function hold(response: MockResponse) {
	const reached = Promise.withResolvers<void>();
	const gate = Promise.withResolvers<void>();
	onDispose(() => gate.resolve());
	const respond = async () => {
		reached.resolve();
		await gate.promise;
		return response;
	};
	return { reached: reached.promise, release: () => gate.resolve(), respond };
}

interface AdvisorSessionOptions {
	primary: MockModelOptions;
	advisor: MockModelOptions;
	settings: Record<string, unknown>;
	/** Runs once, after the session's own hook, at the first primary turn end that will not continue. */
	onTerminalTurnEnd: () => Promise<unknown>;
}

function advisorSession(options: AdvisorSessionOptions) {
	const primaryMock = createMockModel(options.primary);
	const advisorMock = createMockModel(options.advisor);
	const step = {
		name: "step",
		label: "step",
		description: "step",
		parameters: type({}),
		execute: async () => ({ content: [] }),
	};
	const agent = new Agent({
		getApiKey: () => "test-key",
		initialState: { model: sonnet(), systemPrompt: ["terminal unwind regression"], tools: [step] },
		convertToLlm,
		streamFn: primaryMock.stream,
	});
	// Wrap before the session installs its hook in the constructor.
	let terminalSeen = false;
	const setOnTurnEnd = agent.setOnTurnEnd.bind(agent);
	agent.setOnTurnEnd = callback =>
		setOnTurnEnd(async (messages, signal, context) => {
			await callback?.(messages, signal, context);
			if (context?.willContinue !== false || terminalSeen) return;
			terminalSeen = true;
			await options.onTerminalTurnEnd();
		});
	const settings = Settings.isolated({ "advisor.syncBacklog": "off", ...options.settings });
	settings.setModelRole("advisor", "anthropic/claude-sonnet-4-5");
	const session = new AgentSession({
		agent,
		sessionManager: SessionManager.inMemory(),
		settings,
		modelRegistry: createTestRegistry().modelRegistry,
		advisorStreamFn: advisorMock.stream,
	});
	onDispose(() => session.dispose());
	expect(session.setAdvisorEnabled(true)).toBe(true);
	const advise = session.getAdvisorAgent()!.state.tools.find(tool => tool.name === "advise")!;
	// Resolves with whether the primary loop was still streaming when the first advice was accepted.
	const adviceAccepted = Promise.withResolvers<boolean>();
	onDispose(() => adviceAccepted.resolve(false));
	const execute = advise.execute.bind(advise);
	advise.execute = async (...args) => {
		const result = await execute(...args);
		adviceAccepted.resolve(agent.state.isStreaming);
		return result;
	};
	const contexts = () => primaryMock.calls.map(call => JSON.stringify(call.context.messages));
	return { session, agent, advise, contexts, advisorMock, adviceAccepted: adviceAccepted.promise };
}

/** How often `needle` occurs in each primary request, in call order. */
const perRequest = (contexts: string[], needle: string) => contexts.map(context => context.split(needle).length - 1);

/** Text of every advisor card in the primary transcript, without the `details` copy of its notes. */
const cardText = (agent: Agent) =>
	agent.state.messages
		.filter(isAdvisorCard)
		.map(card => JSON.stringify(card.content))
		.join("\n");

type Severity = "nit" | "concern" | "blocker";
/**
 * [late terminal severity, settings, live severity during the same-run continuation (none: no continuation), stop it,
 * the continuation consumes the live advice]. Unless stopped, it does when the advice steers (a blocker; a concern
 * outside the cooldown the late steer started) or, queued as an aside, would itself wake a finished run (it meets
 * advisor.continueSeverity outside that cooldown). Otherwise the advice stays a card until the next user message.
 */
type Case = [Severity, Record<string, unknown>, Severity | undefined, boolean, boolean];
const noCooldown = { "advisor.immuneTurns": 0 };
const cases: Case[] = [
	["concern", { "advisor.continueSeverity": "blocker" }, undefined, false, false],
	["nit", {}, undefined, false, false],
	["concern", {}, "nit", false, false],
	["blocker", {}, "concern", false, false],
	["blocker", {}, "nit", false, false],
	["blocker", {}, "blocker", false, true],
	["blocker", noCooldown, "concern", false, true],
	["blocker", noCooldown, "nit", false, false],
	["blocker", noCooldown, "blocker", false, true],
	["blocker", { ...noCooldown, "advisor.continueSeverity": "nit" }, "nit", false, true],
	["blocker", {}, "concern", true, false],
];

const title = "routes late %s advice (%j), then live %p advice, stop %p, consumed by that run %p";
it.each(cases)(title, async (severity, settings, live, stop, sameRun) => {
	const terminalCalls = live === undefined ? 2 : sameRun ? 4 : 3;
	const marker = `LIVE_${live}_MARKER`;
	const review = hold({
		content: [{ type: "toolCall", id: "late-1", name: "advise", arguments: { note: "LATE", severity } }],
	});
	const continuationCall = hold({ content: ["continuation answer"] });
	// The next run takes a tool step, so advice queued during its first request has a step to land at.
	const nextCall = hold({ content: [{ type: "toolCall", id: "next-step", name: "step", arguments: {} }] });
	const { session, agent, advise, contexts, adviceAccepted } = advisorSession({
		settings,
		primary: {
			responses: [
				{ content: [{ type: "toolCall", id: "step-1", name: "step", arguments: {} }] },
				{ content: ["terminal answer"] },
				...(live ? [continuationCall.respond] : []),
				...(sameRun ? [{ content: ["continuation answer"] }] : []),
				nextCall.respond,
			],
			handler: { content: ["next answer"] },
		},
		advisor: { responses: [review.respond], handler: { content: ["advisor quiet"] } },
		// The late advice lands after the terminal turn's boundary, while the loop still streams.
		onTerminalTurnEnd: async () => {
			review.release();
			await adviceAccepted;
		},
	});
	let agentStarts = 0;
	session.subscribe(event => {
		if (event.type === "agent_start") agentStarts++;
	});

	const run = session.prompt("run a step then finish");
	expect(await adviceAccepted).toBe(true);
	if (live) {
		await continuationCall.reached;
		// The continuation is the run's third provider request, not a new run.
		expect([agent.state.isStreaming, agentStarts, contexts().length]).toEqual([true, 1, 3]);
		if (stop) {
			const aborted = session.abort({ reason: USER_INTERRUPT_LABEL });
			continuationCall.release();
			await aborted;
		}
		await advise.execute("live-continuation", { note: marker, severity: live });
		// A repeat is suppressed, not queued or carded a second time.
		await advise.execute("duplicate-continuation", { note: marker, severity: live });
		continuationCall.release();
	}
	await run;
	await session.waitForIdle();
	expect(agentStarts).toBe(1);
	const advisorMessages = session.getAdvisorAgent()!.state.messages;
	expect(advisorMessages.map(m => m.role === "toolResult" && m.toolCallId)).toContain("late-1");
	// Live continuation advice the run consumes rides in exactly the request after the one it arrived during.
	const markerCounts = contexts().map(context => context.split(marker).length - 1);
	expect(markerCounts).toEqual(sameRun ? [0, 0, 0, 1] : Array(terminalCalls).fill(0));
	if (!live) {
		const cards = agent.state.messages.filter(m => m.role === "custom" && m.customType === "advisor");
		expect(cards.map(card => JSON.stringify(card))).toEqual([expect.stringContaining("LATE")]);
	}

	// A new user run also consumes live advice at its next provider request.
	const nextRun = session.prompt("NEXT_USER_CONTEXT_MARKER");
	await nextCall.reached;
	await advise.execute("live-next", { note: "live next-turn concern", severity: "concern" });
	nextCall.release();
	await nextRun;
	await session.waitForIdle();
	const [nextContext, adviceContext, ...extra] = contexts().slice(terminalCalls);
	expect(extra).toHaveLength(0);
	expect(adviceContext.split("live next-turn concern")).toHaveLength(2);
	if (stop) expect(nextContext.split(marker)).toHaveLength(2);
	// Each note reaches the primary once: LATE from the request after the terminal answer on, the live note from
	// the request that consumed it or, kept as a card, from the next user message.
	const requests = contexts();
	expect(perRequest(requests, "LATE")).toEqual([0, 0, ...Array(requests.length - 2).fill(1)]);
	if (live) {
		expect(perRequest(requests, marker)).toEqual([0, 0, 0, ...Array(requests.length - 3).fill(1)]);
		expect(cardText(agent).split(marker)).toHaveLength(2);
	}
});

// Regression: a qualifying `nit` that lands after the boundary window closed, while the loop still
// streams, must take the latched continuation, not an aside the advisor would then review again.
it("continues once on a late nit at advisor.continueSeverity=nit without re-reviewing the continuation", async () => {
	const { session, advise, contexts, advisorMock, adviceAccepted } = advisorSession({
		settings: { "advisor.continueSeverity": "nit" },
		primary: { responses: [{ content: ["terminal answer"] }, { content: ["continuation answer"] }] },
		advisor: { handler: { content: ["advisor quiet"] } },
		onTerminalTurnEnd: () => advise.execute("late-nit", { note: "LATE_NIT_MARKER", severity: "nit" }),
	});

	await session.prompt("answer in one line");
	await session.waitForIdle();
	expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

	expect(await adviceAccepted).toBe(true);
	expect(contexts()).toEqual([expect.any(String), expect.stringContaining("LATE_NIT_MARKER")]);
	// Only the user-started turn is reviewed; the advisor-started continuation is not.
	expect(advisorMock.calls.filter(call => call.context.messages.at(-1)?.role === "user")).toHaveLength(1);
});

// Advice still queued as an aside when a turn ends. A working pause consumes it like any step; a final answer
// re-applies advisor.continueSeverity to the batch: one latched continuation, or one card for the next user message.
it.each([
	["final", "concern", {}, true],
	["final", "concern", { "advisor.continueSeverity": "blocker" }, false],
	["final", "nit", { "advisor.continueSeverity": "nit" }, true],
	["final", "nit", {}, false],
	["pause_turn", "nit", { "advisor.continueSeverity": "blocker" }, true],
] as const)(
	"at a %s boundary, queued %s advice (%j) is consumed by that run: %p",
	async (boundary, severity, settings, consumes) => {
		const notes = ["QUEUED_THRESHOLD_NOTE", "QUEUED_COMPANION_NOTE"] as const;
		const first = hold(
			boundary === "final"
				? { content: ["terminal answer"] }
				: { content: ["still working"], stopReason: "stop", stopDetails: { type: "pause_turn" } },
		);
		const { session, agent, contexts, advisorMock } = advisorSession({
			settings,
			primary: { responses: [first.respond], handler: { content: ["finished"] } },
			advisor: { handler: { content: ["advisor quiet"] } },
			onTerminalTurnEnd: async () => {},
		});

		const run = session.prompt("finish this task");
		await first.reached;
		// Straight into the aside queue: its consumer decides at the boundary, whichever route queued the notes.
		session.yieldQueue.enqueue("advisor", { note: notes[0], severity });
		session.yieldQueue.enqueue("advisor", { note: notes[1], severity: "nit" });
		first.release();
		await run;
		await session.waitForIdle();
		expect(await session.waitForAdvisorCatchup(2_000)).toBe(true);

		expect(contexts()).toHaveLength(consumes ? 2 : 1);
		// Consumed or kept, both notes are on a visible card once the run ends.
		for (const note of notes) expect(cardText(agent).split(note)).toHaveLength(2);
		if (boundary === "final") {
			// A continuation the queue starts is captured, never reviewed.
			expect(advisorMock.calls.filter(call => call.context.messages.at(-1)?.role === "user")).toHaveLength(1);
		}

		await session.prompt("QUEUED_NEXT_USER");
		await session.waitForIdle();
		// The agent reads each note once: in the request that consumed it, else first with the next user message.
		for (const note of notes) expect(perRequest(contexts(), note)).toEqual(consumes ? [0, 1, 1] : [0, 1]);
		expect(agent.state.messages.filter(isAdvisorCard)).toHaveLength(1);
	},
);
