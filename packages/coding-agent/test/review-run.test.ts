import { expect, it } from "bun:test";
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

it("audits high-risk quick reviews without disclosing conclusions, then challenges even late observations", async () => {
	const seats: string[] = [];
	const dispatch: ReviewDispatch = async seat => {
		seats.push(seat.role);
		if (seat.role === "omission") {
			expect(seat.assignment).toContain(path.consumers);
			expect(seat.assignment).not.toContain(risk.summary);
			return result({ ...clean, observations: [{ ...risk, summary: "Alternate writer" }] });
		}
		if (seat.role === "challenge") {
			expect(seat.assignment).toContain("Alternate writer");
			expect(seat.assignment).toContain(risk.summary);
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
	const report = await executeReview(plan, dispatch, 2);
	expect(seats).toEqual(["review", "omission", "challenge"]);
	expect(report).toStartWith("## Insufficient evidence");
	expect(report).toContain("Alternate writer");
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
