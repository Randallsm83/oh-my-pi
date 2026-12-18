import { expect, it, vi } from "bun:test";
import {
	executeReview,
	type ReviewDispatch,
	type ReviewRun,
	VerificationReceipts,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/run";
import { createResolvedReviewTarget } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/target";

const target = createResolvedReviewTarget(
	"commit",
	"base to current",
	`diff --git a/save.ts b/save.ts
--- a/save.ts
+++ b/save.ts
@@ -1 +1 @@
-return fallback();
+throw new Error("unavailable");
`,
	"empty",
);
const plan: ReviewRun = { target, options: { depth: "quick", verify: false } };
const path = {
	file: "save.ts",
	path: "finish → save",
	status: "examined",
	evidence: "save.ts:1 failure throws",
	before: "fallback",
	after: "throws",
	consumers: "finish.ts:8",
	effects: "none before save",
	response: "caught by finish",
	recovery: "retry once",
	tests: "save.test.ts:3 checks recovery",
};
const clean = { coverage: [path], observations: [] };
const risk = {
	kind: "risk",
	priority: 1,
	summary: "Missing acknowledgement",
	evidence: "finish.ts:8 may throw after writing",
};
function result(data: unknown) {
	return {
		exitCode: 0,
		truncated: false,
		structuredOutput: { source: "caller", status: "valid", mode: "strict", data },
	} as const;
}

it("shares pinned excerpts across both passes and records only their citations in reports", async () => {
	const citation = `loader@${"a".repeat(40)}:src/parse.ts:8-8`;
	const text = "8:parseDefinition();";
	const evidence = [{ citation, text }];
	const seen: string[] = [];
	const dispatch: ReviewDispatch = async seat => {
		if (seat.context.includes(citation) && seat.context.includes(text)) seen.push(seat.role);
		if (seat.role === "review") return result({ ...clean, observations: [risk] });
		if (seat.role === "challenge") return result({ decisions: [] });
		return result(clean);
	};
	let saved = "";
	const report = await executeReview(
		{ ...plan, previous: target, options: { ...plan.options, previous: "b".repeat(40), evidence } },
		dispatch,
		1,
		undefined,
		{
			save: async value => {
				saved = value;
				return "1.log";
			},
		},
	);
	expect(seen).toEqual(["review", "omission", "challenge", "review", "omission", "challenge"]);
	for (const output of [report, saved]) {
		expect(output).toStartWith("## Insufficient evidence");
		expect(output).toContain(citation);
		expect(output).not.toContain(text);
	}
});

it("keeps routine coverage with its correctness shard across excluded files", async () => {
	const diff = ["one.ts", "bun.lock", "two.ts"]
		.map(
			file =>
				`diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -0,0 +1,600 @@\n${"+draw();\n".repeat(600)}`,
		)
		.join("");
	const large = createResolvedReviewTarget("commit", "sharded", diff, "empty");
	const scopes: string[] = [];
	await executeReview(
		{ target: large, options: { depth: "deep", verify: false } },
		async seat => {
			if (seat.assignment.includes("Correctness:")) scopes.push(seat.assignment);
			return result(clean);
		},
		4,
	);
	expect(scopes).toHaveLength(2);
	for (const [index, id] of [1, 3].entries()) {
		expect(scopes[index]).toContain(`Focus on diff index ${id}.`);
		expect(scopes[index]).toContain(`Own routine coverage for diff indices ${id}.`);
	}
});

it("starts omission beside a blocked primary before other reviewers, within the concurrency limit", async () => {
	for (const concurrency of [1, 2]) {
		const admitted = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const started: string[] = [];
		const budgets: number[] = [];
		const pending = executeReview(
			{ ...plan, options: { ...plan.options, depth: "deep" } },
			async seat => {
				started.push(seat.name);
				budgets.push(seat.maxRuntimeMs);
				admitted.resolve();
				await release.promise;
				return result(clean);
			},
			concurrency,
		);
		await admitted.promise;
		const blocked = started.slice();
		release.resolve();
		const report = await pending;
		expect(blocked).toEqual(["Review1", "Omission"].slice(0, concurrency));
		expect(started).toContain("Review2");
		expect(budgets[started.indexOf("Omission")]).toBe(budgets[0]);
		expect(report).toStartWith("## Approve");
	}
});

it("keeps serial omission blind to primary evidence and challenges observations from both", async () => {
	const seats: string[] = [];
	let audit = "";
	let challenge = "";
	const dispatch: ReviewDispatch = async seat => {
		seats.push(seat.role);
		if (seat.role === "omission") {
			audit = `${seat.assignment}\n${seat.context}`;
			return result({
				coverage: [{ ...path, status: "unresolved", evidence: "handler source missing from patch" }],
				observations: [{ ...risk, summary: "Alternate writer" }],
			});
		}
		if (seat.role === "challenge") {
			challenge = seat.assignment;
			return result({
				decisions: [
					{
						id: "O1",
						disposition: "refuted",
						evidence: "finish.ts:8 catches this exception",
						unverifiedPremises: [],
						owner: "",
						duplicateOf: "",
					},
				],
			});
		}
		return result({ ...clean, observations: [risk] });
	};
	const report = await executeReview(plan, dispatch, 1);
	expect(seats).toEqual(["review", "omission", "challenge"]);
	expect(audit).not.toContain(path.consumers);
	expect(audit).not.toContain(risk.summary);
	expect(challenge).toContain("Alternate writer");
	expect(challenge).toContain(risk.summary);
	expect(challenge).toContain("handler source missing from patch");
	expect(challenge).not.toContain(path.evidence);
	expect(report).toContain("handler source missing from patch");
	expect(report).toStartWith("## Insufficient evidence");
	expect(report).toContain(`O1 [P1 risk, Review1] refuted — ${risk.summary}`);
	expect(report).toContain("O2 [P1 risk, Omission] unresolved — Alternate writer");
});

it("keeps submitted observations when an independent check fails", async () => {
	const report = await executeReview(
		plan,
		async seat => {
			if (seat.role !== "review") throw new Error("reviewer timed out");
			return result({ ...clean, observations: [risk] });
		},
		2,
	);
	expect(report).toStartWith("## Insufficient evidence");
	expect(report).toContain(risk.summary);
	expect(report).toContain("reviewer timed out");
});

it("returns accepted observations even when a reviewer ignores cancellation", async () => {
	let stalled: AbortSignal | undefined;
	const report = await executeReview(
		{ ...plan, options: { ...plan.options, depth: "deep" } },
		async seat => {
			if (seat.name === "Review1") {
				stalled = seat.signal;
				seat.onProgress({ yield: [{ status: "success", type: ["observations"], data: risk }] });
				return new Promise<never>(() => {});
			}
			if (seat.name === "Review2")
				return result({ ...clean, observations: [{ ...risk, summary: "Completed sibling" }] });
			if (seat.role === "challenge") return result({ decisions: [] });
			return result(clean);
		},
		4,
		undefined,
		{ maxRuntimeMs: 25 },
	);
	expect(stalled?.aborted).toBe(true);
	expect(report).toStartWith("## Insufficient evidence");
	expect(report).toContain("Review1");
	expect(report).toContain("timed out");
	expect(report).toContain(risk.summary);
	expect(report).toContain("Completed sibling");
});

const earlyRetry = [{ at: 0.5, wait: 60 }];
// 135s baseline + 5s and 10s of backoff + one 5s margin, even with repeated snapshots.
const shortRetries = [
	{ at: 1, wait: 5 },
	{ at: 10, wait: 10 },
];
it.each([
	{ retries: earlyRetry, finish: 175, completes: true },
	{ retries: earlyRetry, finish: 200, completes: true },
	{ retries: earlyRetry, finish: 210, completes: false },
	{ retries: earlyRetry, finish: 200, completes: true, name: "Omission" },
	{ retries: [{ at: 134, wait: 60 }], finish: 200, completes: true },
	{ retries: [{ at: 135, wait: 60 }], finish: 145, completes: false },
	{ retries: shortRetries, finish: 154, completes: true },
	{ retries: shortRetries, finish: 155, completes: false },
	{ retries: [], finish: 145, completes: false },
	{ retries: [{ at: 0.5, wait: 0 }], finish: 145, completes: false },
	{ retries: [{ at: 0.5, wait: 120 }], finish: 215, completes: false },
	{ retries: earlyRetry, finish: 149, completes: true, verify: true },
	{ retries: earlyRetry, finish: 155, completes: false, verify: true },
	{ retries: earlyRetry, finish: 145, completes: false, concurrency: 1 },
	{ retries: earlyRetry, finish: 165, completes: false, maxRuntimeMs: 160_000 },
	{ retries: earlyRetry, finish: 200, completes: false, deadlineMs: 280_000 },
])("credits retry waits without spending time reserved for other reviewers: %o", async scenario => {
	vi.useFakeTimers();
	try {
		const start = Date.now();
		const name = scenario.name ?? "Review1";
		const finish = Promise.withResolvers<void>();
		let primary: Parameters<ReviewDispatch>[0] | undefined;
		let challengeBudget: number | undefined;
		const pending = executeReview(
			{ target, options: { depth: "deep", verify: scenario.verify ?? false } },
			async seat => {
				if (seat.role === "challenge") {
					challengeBudget = seat.maxRuntimeMs;
					seat.onProgress(undefined, { startedAtMs: Date.now(), delayMs: 60_000 });
					vi.advanceTimersByTime(90_000);
					return result({ decisions: [] });
				}
				if (seat.role === "omission" && scenario.finish === 210) return result({ ...clean, observations: [risk] });
				if (seat.name === name) {
					primary = seat;
					await finish.promise;
				}
				return result(clean);
			},
			scenario.concurrency ?? 4,
			undefined,
			{
				maxRuntimeMs: scenario.maxRuntimeMs,
				deadline: scenario.deadlineMs === undefined ? undefined : start + scenario.deadlineMs,
			},
		);
		// Let the other dispatches and their timeout wrappers settle before advancing the clock.
		await Promise.resolve();
		await Promise.resolve();
		if (!primary) throw new Error("Primary reviewer did not start");
		for (const { at, wait } of scenario.retries) {
			vi.advanceTimersByTime(start + at * 1000 - Date.now());
			const retry = { startedAtMs: Date.now(), delayMs: wait * 1000 };
			primary.onProgress(undefined, retry);
			primary.onProgress(undefined, { ...retry });
		}
		vi.advanceTimersByTime(start + 135_000 - Date.now());
		await Promise.resolve();
		vi.advanceTimersByTime((scenario.finish - 135) * 1000);
		finish.resolve();
		const report = await pending;
		expect(primary.signal.aborted).toBe(!scenario.completes);
		if (scenario.completes) {
			expect(primary.maxRuntimeMs).toBeGreaterThan(scenario.finish * 1000);
			if (scenario.verify) expect(report).toContain("Verification unconfirmed");
			else expect(report).toStartWith("## Approve");
		} else {
			expect(report).toContain(`${name} timed out`);
			expect(report).toStartWith("## Insufficient evidence");
			if (scenario.finish === 210) {
				expect(challengeBudget).toBe(90_000);
				expect(Date.now() - start).toBe(300_000);
				expect(report).toContain("Review deadline reached");
				expect(report).toContain(risk.summary);
			}
		}
	} finally {
		vi.useRealTimers();
	}
});

it("reserves time for the full review when corrections stall and stops queued reviewers at each deadline", async () => {
	const started: string[] = [];
	const report = await executeReview(
		{ ...plan, previous: { ...target, mode: "Correction snapshot" }, options: { ...plan.options, depth: "deep" } },
		async seat => {
			started.push(seat.context.includes("Correction snapshot") ? "fix" : "full");
			return new Promise<never>(() => {});
		},
		1,
		undefined,
		{ deadline: Date.now() + 240 },
	);
	expect(started).toEqual(["fix", "full"]);
	expect(report).toStartWith("## Insufficient evidence");
	expect(report).toContain("Correction check");
	expect(report).toContain("deadline");
});

it("keeps the full evidence for both comparisons, inline if archival fails", async () => {
	const followUp = { ...plan, previous: target };
	let saved = "";
	const dispatch = async () => result(clean);
	const brief = await executeReview(followUp, dispatch, 1, undefined, {
		save: async text => {
			saved = text;
			return "7";
		},
	});
	expect(brief).toStartWith("## Approve");
	expect(brief).toContain("local://7.log");
	expect(brief).not.toContain(path.recovery);
	expect(saved.split("### Correction check").map(section => section.includes(path.recovery))).toEqual([true, true]);
	const fallback = await executeReview(followUp, dispatch, 1, undefined, {
		save: async () => {
			throw new Error("disk full");
		},
	});
	expect(fallback).toContain(saved);
	expect(fallback).not.toContain("local://");
});

it("never upgrades a correction-only comparison or substitutes it for the original base", async () => {
	const previous = createResolvedReviewTarget(
		"commit",
		"previous to current",
		target.rawDiff.replace("fallback()", "interim()"),
		"empty",
	);
	const seen: string[] = [];
	const dispatch: ReviewDispatch = async seat => {
		if (seat.role === "review")
			seen.push(
				seat.context.includes("-return interim();")
					? "fix"
					: seat.context.includes("-return fallback();")
						? "full"
						: "missing",
			);
		return result(clean);
	};
	const followUp = { ...plan, options: { ...plan.options, previous: "a".repeat(40) } };
	expect(await executeReview({ ...followUp, previous }, dispatch, 1)).toStartWith("## Approve");
	expect(seen).toEqual(["fix", "full"]);
	seen.length = 0;
	expect(
		await executeReview({ ...followUp, previous, options: { ...followUp.options, scoped: true } }, dispatch, 1),
	).toStartWith("## Scoped verification passed");
	expect(seen).toEqual(["fix"]);
	expect(await executeReview(followUp, dispatch, 1)).toStartWith("## Insufficient evidence");
});

it("does not treat an unobserved test claim or an unpinned remote as successful verification", async () => {
	const claimed: ReviewDispatch = async seat =>
		seat.role === "verify"
			? result({ passed: true, command: "bun test save.test.ts", output: "1 pass", isolation: "matching checkout" })
			: result(clean);
	const verify = { ...plan, options: { ...plan.options, verify: true } };
	expect(await executeReview(verify, claimed, 1)).toStartWith("## Insufficient evidence");
	const unpinned = { ...target, kind: "pr" as const, prDiffUrl: "mr://example.test/owner/app/9/diff" };
	const seen: string[] = [];
	const report = await executeReview(
		{ ...verify, target: unpinned },
		async seat => {
			seen.push(seat.role);
			return result(clean);
		},
		1,
	);
	expect(seen).not.toContain("verify");
	expect(seen).not.toContain("context");
	expect(report).toStartWith("## Insufficient evidence");
});

it("keeps the pinned local range in every assignment even for a small inline patch", async () => {
	const local = { baseSha: "c".repeat(40), headSha: "d".repeat(40) };
	const report = await executeReview(
		{ ...plan, target: { ...target, local } },
		async seat => {
			expect(seat.context).toContain(local.baseSha);
			expect(seat.context).toContain(local.headSha);
			return result(clean);
		},
		1,
	);
	expect(report).toStartWith("## Approve");
});

it("rejects moving PR slices, oversized preview-only comparisons and replaced requirement gaps", async () => {
	const mr = { project: "host/group/app", baseSha: "a".repeat(40), headSha: "b".repeat(40) };
	const remote = { ...target, kind: "pr" as const };
	const dispatch: ReviewDispatch = async seat =>
		seat.role === "context"
			? {
					...result({ evidence: "PR body", gaps: [] }),
					extractedToolData: { yield: [{ status: "success", type: ["gaps"], data: "ticket unreachable" }] },
				}
			: result(clean);
	for (const [input, message] of [
		[{ ...remote, prDiffUrl: "pr://group/app/9/diff", prDiffQuery: "" }, "Remote revision unavailable"],
		[{ ...remote, mr, rawDiff: target.rawDiff + " ".repeat(51000) }, "Only diff previews"],
		[
			{
				...remote,
				mr,
				prDiffUrl: "mr://host/group/app/9/diff",
				prDiffQuery: `?base=${mr.baseSha}&head=${mr.headSha}`,
			},
			"ticket unreachable",
		],
	] as const) {
		const report = await executeReview({ ...plan, target: input }, dispatch, 1);
		expect(report).toStartWith("## Insufficient evidence");
		expect(report).toContain(message);
	}
});

it("requires a completed foreground test with positive results, matching command and no later failure", async () => {
	let receipts = new VerificationReceipts();
	const command = "bun test save.test.ts";
	const data = { command, passed: true, output: "1 pass", isolation: "disposable sandbox at reviewed revision" };
	const verify = () =>
		executeReview(
			{ ...plan, options: { ...plan.options, verify: true } },
			async seat => (seat.role === "verify" ? { ...result(data), receipts } : result(clean)),
			1,
		);
	function record(details: Record<string, unknown>, text = "1 pass\n0 fail", isError = false, invocation = command) {
		const args = { toolName: "bash", toolCallId: "Call1" };
		receipts.record({
			id: "Verifier",
			event: { ...args, type: "tool_execution_start", args: { command: invocation } },
		});
		receipts.record({
			id: "Verifier",
			event: {
				...args,
				type: "tool_execution_end",
				result: { details, content: [{ type: "text", text }] },
				isError,
			},
		});
	}
	record({});
	expect(await verify()).toStartWith("## Approve");
	record({ exitCode: 1 }, "no matches", true, "grep missing README");
	record({}, "2 failed", false, "cat historical-results.txt");
	for (const invocation of [
		"npm run test:unit -- save.test.ts",
		"yarn test:unit save.test.ts",
		"bun run test save.test.ts",
		"npx jest save.test.ts",
		"cd /tmp/isolated && CI=1 bunx vitest run save.test.ts",
	]) {
		data.command = invocation;
		record({}, "1 pass", false, invocation);
		expect(await verify()).toStartWith("## Approve");
	}
	data.command = "bun test unrelated.test.ts";
	expect(await verify()).toStartWith("## Insufficient evidence");
	record({ exitCode: 1 }, "1 fail", true, data.command);
	data.command = command;
	expect(await verify()).toStartWith("## Insufficient evidence");
	receipts = new VerificationReceipts();
	for (const invocation of [
		"cat saved-output.txt",
		"bun test save.test.ts | cat saved-output.txt",
		"npm run test; echo 1 pass",
	]) {
		receipts = new VerificationReceipts();
		data.command = invocation;
		record({}, "1 pass", false, invocation);
		expect(await verify()).toStartWith("## Insufficient evidence");
	}
	data.command = command;
	for (const invocation of ["bun test a.test.ts 2>&1 | tail -20", "timeout 60 yarn test:unit a.test.ts"]) {
		receipts = new VerificationReceipts();
		record({ exitCode: 1 }, "1 fail", true, invocation);
		record({});
		expect(await verify()).toStartWith("## Insufficient evidence");
	}
	receipts = new VerificationReceipts();
	record({});
	record({ exitCode: 1 }, "1 pass\n1 fail", true);
	expect(await verify()).toStartWith("## Insufficient evidence");
	for (const failure of [
		{ timedOut: true },
		{ outputIncomplete: true },
		{ backgroundJobs: ["job"] },
		{ exitCode: 2 },
	]) {
		receipts = new VerificationReceipts();
		record(failure);
		expect(await verify()).toStartWith("## Insufficient evidence");
	}
	receipts = new VerificationReceipts();
	record({}, "0 pass");
	data.output = "0 pass";
	expect(await verify()).toStartWith("## Insufficient evidence");
});
