import { describe, expect, it } from "bun:test";
import {
	challengeSchema,
	ReviewLedger,
	reviewSchema,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/ledger";
import type { YieldItem } from "@oh-my-pi/pi-coding-agent/task/task-details";
import { yieldSectionShapes } from "@oh-my-pi/pi-coding-agent/task/yield-assembly";
import { assembleYieldResult } from "@oh-my-pi/pi-coding-agent/task/yield-sections";
import { buildOutputValidator } from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";

const plan = { files: ["queue.ts"], target: "base..head", scoped: false, verify: false, omission: false, reviewers: 1 };
const path = {
	file: "queue.ts",
	path: "consume → retry",
	status: "examined",
	evidence: "queue.ts:10 calls retry before acknowledging",
	before: "acknowledged on entry",
	after: "acknowledges on success",
	consumers: "worker.ts:25 awaits consume",
	effects: "writes an acknowledgement",
	response: "returns the job ID",
	recovery: "worker retries on timeout",
	tests: "queue.test.ts:18 covers failure",
} as const;
const clean = { coverage: [path], observations: [] };
const finding = {
	kind: "finding",
	priority: 1,
	summary: "Lost job",
	evidence: "queue.ts:16 discards a failed job",
} as const;
const refutation = {
	id: "O1",
	disposition: "refuted",
	evidence: "worker.ts:27 retries the job on rejection",
	unverifiedPremises: [],
	owner: "",
	duplicateOf: "",
};
const duplicate = {
	...refutation,
	id: "O2",
	disposition: "duplicate",
	duplicateOf: "O1",
	evidence: "queue.ts:16 same discard",
};

function settled(data: unknown, yields: unknown[] = []) {
	return {
		exitCode: 0,
		truncated: false,
		structuredOutput: { source: "caller", mode: "strict", status: "valid", data } as const,
		extractedToolData: { yield: yields },
	};
}

function review(observations: unknown[] = [], options = plan): ReviewLedger {
	const ledger = new ReviewLedger(options);
	ledger.collect("reader", settled({ coverage: [path], observations }), "review");
	return ledger;
}

describe("review output contracts", () => {
	it("accepts individual yield rows and rejects undeclared fields, invalid priorities and incomplete final payloads", () => {
		const reviewer = buildOutputValidator(reviewSchema).validator;
		const challenge = buildOutputValidator(challengeSchema).validator;
		expect(reviewer?.validateSection.get("observations")?.(finding).success).toBe(true);
		expect(reviewer?.validateSection.get("coverage")?.(path).success).toBe(true);
		expect(reviewer?.validate(clean).success).toBe(true);
		expect(reviewer?.validate({ coverage: [path] }).success).toBe(false);
		expect(reviewer?.validate({ ...clean, observations: [{ ...finding, priority: 4 }] }).success).toBe(false);
		expect(reviewer?.validate({ ...clean, coverage: [{ ...path, extra: true }] }).success).toBe(false);
		expect(challenge?.validate({ decisions: [refutation] }).success).toBe(true);
		expect(challenge?.validate({ decisions: [{ ...refutation, disposition: "approved" }] }).success).toBe(false);
	});

	it("retains accepted rows omitted by a replacement terminal without double-counting ordinary assembly", () => {
		const saved: YieldItem[] = [
			{ type: ["observations"], status: "success", data: finding },
			{ type: ["coverage"], status: "success", data: path },
		];
		for (const data of [undefined, { observations: [], coverage: [] }]) {
			const yields = [...saved, { type: "result", status: "success" as const, data }];
			const assembled = assembleYieldResult(yields, yieldSectionShapes(reviewSchema));
			const ledger = new ReviewLedger(plan);
			ledger.collect("reader", settled(assembled?.data, yields), "review");
			expect(ledger.observations).toEqual([{ ...finding, seat: "reader", id: "O1" }]);
			expect(ledger.coverage).toEqual([{ ...path, seat: "reader" }]);
			expect(ledger.verdict).toBe("Insufficient evidence");
			ledger.collect("challenge", settled({ decisions: [refutation] }), "challenge");
			expect(ledger.verdict).toBe("Approve");
		}
	});

	it("retains accepted evidence after a timeout but never credits completion", () => {
		const ledger = new ReviewLedger(plan);
		const saved = [{ type: ["observations"], status: "success", data: finding }];
		ledger.collect("reader", { ...settled(clean, saved), exitCode: 1, aborted: true, error: "timeout" }, "review");
		ledger.collect("challenge", settled({ decisions: [refutation] }), "challenge");
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain("timeout");
		expect(ledger.render()).toContain(finding.summary);
	});

	it.each([
		["nonzero exit", { exitCode: 1 }],
		["aborted run", { aborted: true }],
		["lost output", { truncated: true }],
		["provider failure", { error: "provider failed" }],
		["missing output", { structuredOutput: undefined }],
		["permissive mode", { structuredOutput: { ...settled(clean).structuredOutput, mode: "permissive" } }],
		["failed schema", { structuredOutput: { ...settled(clean).structuredOutput, status: "invalid" } }],
	] as const)("does not approve after %s even when a second reviewer covered the file", (_, failure) => {
		const ledger = review([], { ...plan, reviewers: 2 });
		ledger.collect("second", { ...settled(clean), ...failure }, "review");
		expect(ledger.verdict).toBe("Insufficient evidence");
	});

	it("does not trust valid metadata over malformed originals or discard a valid sibling", () => {
		const ledger = review([finding, { ...finding, kind: "pass" }]);
		ledger.collect("challenge", settled({ decisions: [refutation] }), "challenge");
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain(finding.summary);
		const replaced = new ReviewLedger(plan);
		replaced.collect("reader", settled(clean, [{ type: ["coverage"], status: "success", data: {} }]), "review");
		expect(replaced.verdict).toBe("Insufficient evidence");
	});
});

describe("review coverage and verification", () => {
	it("does not credit another changed file with the same basename", () => {
		const ledger = review([], { ...plan, files: ["queue.ts", "lib/queue.ts"] });
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain("lib/queue.ts");
	});

	it("a failed omission pass cannot clear the review using a complete-looking payload", () => {
		const ledger = review([], { ...plan, omission: true });
		ledger.collect("omissions", { ...settled(clean), exitCode: 1 }, "omission");
		expect(ledger.verdict).toBe("Insufficient evidence");
	});

	it("requires distinct reviewers, a planned omission pass and decisions for its discoveries", () => {
		const ledger = review([], { ...plan, reviewers: 2, omission: true });
		ledger.collect("second", settled(clean), "review");
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain("omission");
		ledger.collect("omissions", settled({ coverage: [path], observations: [finding] }), "omission");
		expect(ledger.verdict).toBe("Insufficient evidence");
		ledger.collect("challenge", settled({ decisions: [refutation] }), "challenge");
		expect(ledger.verdict).toBe("Approve");
		expect(ledger.render()).toContain("omissions");
		const short = review([], { ...plan, reviewers: 2 });
		expect(short.verdict).toBe("Insufficient evidence");
		short.collect("reader", settled(clean), "review");
		expect(short.verdict).toBe("Insufficient evidence");
	});

	it.each(["review", "omission"] as const)("rejects an empty %s seat even when another covered every file", role => {
		const ledger = review([], { ...plan, reviewers: role === "review" ? 2 : 1, omission: role === "omission" });
		ledger.collect("second", settled({ observations: [], coverage: [] }), role);
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain("second");
	});

	it.each(["reviewed carefully", "queue.ts:0 checked retry", "12:30 checked retry"])(
		"requires an examined path's source line and rationale, not %s",
		evidence => {
			const ledger = new ReviewLedger(plan);
			ledger.collect("reader", settled({ ...clean, coverage: [{ ...path, evidence }] }), "review");
			expect(ledger.verdict).toBe("Insufficient evidence");
		},
	);

	it.each(["queue.ts:17; worker.ts:28", "D:/src/queue.ts:17", "C:\\src\\queue.ts:17"])(
		"accepts citations in evidence and the explanation in the contract fields: %s",
		evidence => {
			const ledger = new ReviewLedger(plan);
			ledger.collect("reader", settled({ ...clean, coverage: [{ ...path, evidence }] }), "review");
			expect(ledger.verdict).toBe("Approve");
		},
	);

	it("does not credit a bare anchor and empty rationale", () => {
		const ledger = new ReviewLedger(plan);
		const row = { ...path, evidence: "queue.ts:17", before: "-", after: "-" };
		ledger.collect("reader", settled({ ...clean, coverage: [row] }), "review");
		expect(ledger.verdict).toBe("Insufficient evidence");
	});

	it("requires coverage for each exact changed file, and never approves an entirely excluded scope", () => {
		const excluded = { ...path, status: "excluded", evidence: "generated fixture only", before: "" };
		const ledger = new ReviewLedger(plan);
		ledger.collect("reader", settled({ ...clean, coverage: [excluded] }), "review");
		expect(ledger.verdict).toBe("Insufficient evidence");
		const mixed = review([], { ...plan, files: ["queue.ts", "generated/queue.ts"], omission: true });
		expect(mixed.render()).toContain("generated/queue.ts");
		mixed.collect(
			"omissions",
			settled({ ...clean, coverage: [{ ...excluded, file: "generated/queue.ts" }] }),
			"omission",
		);
		expect(mixed.verdict).toBe("Approve");
		expect(mixed.render()).toContain(excluded.evidence);
	});

	it.each(["path", "evidence", "before", "after", "consumers", "effects", "response", "recovery", "tests"])(
		"blocks a blank examined %s even beside a complete path",
		field => {
			const ledger = new ReviewLedger(plan);
			ledger.collect("reader", settled({ ...clean, coverage: [path, { ...path, [field]: "  " }] }), "review");
			expect(ledger.verdict).toBe("Insufficient evidence");
		},
	);

	it.each([
		{ ...path, status: "excluded", evidence: "" },
		{ ...path, status: "unresolved", evidence: "missing recovery caller" },
		{ ...path, file: "unrelated.ts" },
	])("does not let companion rows mask invalid or unresolved paths: %j", row => {
		const ledger = new ReviewLedger(plan);
		ledger.collect("reader", settled({ ...clean, coverage: [path, row] }), "review");
		expect(ledger.verdict).toBe("Insufficient evidence");
	});

	it("reports target, path details, host gaps and real verification separately from reviewer test claims", () => {
		const ledger = review([], { ...plan, verify: true });
		ledger.verified("  ");
		expect(ledger.verdict).toBe("Insufficient evidence");
		ledger.verified("bun test queue.test.ts: 2 passed");
		expect(ledger.verdict).toBe("Approve");
		const report = ledger.render();
		for (const detail of [plan.target, ...Object.values(path), "bun test queue.test.ts: 2 passed"]) {
			expect(report).toContain(detail);
		}
		ledger.gap("changed target revision");
		expect(ledger.render()).toStartWith("## Insufficient evidence");
		expect(ledger.render()).toContain("changed target revision");
	});
});

describe("independent dispositions", () => {
	it("does not accept a refutation from an aborted challenge", () => {
		const ledger = review([finding]);
		ledger.collect("challenge", { ...settled({ decisions: [refutation] }), aborted: true }, "challenge");
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain("unresolved");
	});

	it("blocks a terminal reversal but not a final echo of an incremental decision", () => {
		const first = { ...refutation, disposition: "confirmed", evidence: "queue.ts:16 drops rejected jobs" };
		const final = { decisions: [refutation] };
		const replacement = review([finding]);
		replacement.collect(
			"challenge",
			settled(final, [
				{ status: "success", data: { decisions: [first] } },
				{ status: "success", type: "result", data: final },
			]),
			"challenge",
		);
		expect(replacement.verdict).toBe("Insufficient evidence");
		expect(replacement.render()).toContain(first.evidence);
		const echo = review([finding]);
		echo.collect(
			"challenge",
			settled(final, [
				{ status: "success", type: ["decisions"], data: refutation },
				{ status: "success", type: "result", data: final },
			]),
			"challenge",
		);
		expect(echo.verdict).toBe("Approve");
	});

	it.each(["confirmed", "refuted"])("keeps a %s claim conditional when a premise is unverified", disposition => {
		const ledger = review([finding]);
		const premise = "Whether the failed job was already acknowledged";
		const ruling = { ...refutation, disposition, unverifiedPremises: [premise] };
		ledger.collect("challenge", settled({ decisions: [ruling] }), "challenge");
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain(premise);
		expect(ledger.render()).toContain("unresolved");
	});

	it.each(["risk", "gap"])("does not call a confirmed P0 %s a proven defect", kind => {
		const ledger = review([{ ...finding, priority: 0, kind }]);
		const confirmed = { ...refutation, disposition: "confirmed", evidence: "queue.ts:16 recovery may be incomplete" };
		ledger.collect("challenge", settled({ decisions: [confirmed] }), "challenge");
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain(confirmed.evidence);
	});

	it.each([0, 1, 2, 3])("uses the original priority of a confirmed P%i finding", priority => {
		const ledger = review([{ ...finding, priority }]);
		const evidence = "queue.ts:16 the discarded job is never retried";
		ledger.collect(
			"challenge",
			settled({ decisions: [{ ...refutation, disposition: "confirmed", evidence }] }),
			"challenge",
		);
		expect(ledger.verdict).toBe(priority < 2 ? "Changes requested" : "Approve");
		const report = ledger.render();
		for (const detail of ["O1", `P${priority}`, "confirmed", finding.evidence, evidence])
			expect(report).toContain(detail);
	});

	it.each(
		[
			[],
			[refutation, refutation],
			[refutation, { ...refutation, id: "O9" }],
			[{ ...refutation, evidence: "looks fine" }],
			[{ ...refutation, evidence: "queue.ts:22" }],
			[{ ...refutation, disposition: "duplicate", duplicateOf: "O1" }],
			[{ ...refutation, disposition: "duplicate", duplicateOf: "O9" }],
			[{ ...refutation, disposition: "refuted", duplicateOf: "O9" }],
			[{ ...refutation, disposition: "deferred", owner: "  " }],
			[{ ...refutation, disposition: "accepted" }],
		].map(decisions => ({ decisions })),
	)("rejects missing, conflicting or unsupported adjudication: %j", payload => {
		const ledger = review([{ ...finding, priority: 3 }]);
		ledger.collect("challenge", settled(payload), "challenge");
		expect(ledger.verdict).toBe("Insufficient evidence");
		expect(ledger.render()).toContain("O1");
	});

	it.each(["unresolved", "refuted"])(
		"keeps a conditional duplicate linked to a %s original without approving",
		disposition => {
			const risk = { ...finding, kind: "risk" };
			const ledger = review([risk, { ...risk, summary: "Dropped retry" }]);
			const premise = "Whether the first attempt can still complete";
			const link = { ...duplicate, unverifiedPremises: [premise] };
			ledger.collect("challenge", settled({ decisions: [link, { ...refutation, disposition }] }), "challenge");
			const report = ledger.render();
			expect(report).toStartWith("## Insufficient evidence");
			expect(report).toContain("O2 [P1 risk, reader] duplicate of O1");
			expect(report).toContain(premise);
			expect(report).not.toContain("missing valid decision");
		},
	);

	it("keeps both seat IDs for a duplicate, but does not repeat the same finding or permit cycles or downgrades", () => {
		const ledger = review([finding], { ...plan, reviewers: 2 });
		ledger.collect("second", settled({ ...clean, observations: [finding] }), "review");
		ledger.collect("challenge", settled({ decisions: [duplicate, refutation] }), "challenge");
		expect(ledger.verdict).toBe("Approve");
		const report = ledger.render();
		for (const text of ["O1", "O2", "duplicate", "refuted", "second", "reader", duplicate.evidence])
			expect(report).toContain(text);
		expect(report.match(/Lost job/g)).toHaveLength(1);
		const cycle = review([finding, { ...finding, summary: "Lost retry" }]);
		cycle.collect(
			"challenge",
			settled({ decisions: [duplicate, { ...duplicate, id: "O1", duplicateOf: "O2" }] }),
			"challenge",
		);
		expect(cycle.verdict).toBe("Insufficient evidence");
		const downgrade = review([{ ...finding, priority: 3 }, finding]);
		downgrade.collect(
			"challenge",
			settled({ decisions: [duplicate, { ...refutation, disposition: "confirmed" }] }),
			"challenge",
		);
		expect(downgrade.verdict).toBe("Insufficient evidence");
	});

	it.each(["risk", "gap"])("does not bury a material %s under a low priority or narrower scope", kind => {
		for (const disposition of ["confirmed", "unresolved", "deferred", "out-of-scope"]) {
			const ledger = review([{ ...finding, priority: 3, kind }]);
			const owner = disposition === "deferred" ? "queue maintainers" : "";
			ledger.collect("challenge", settled({ decisions: [{ ...refutation, disposition, owner }] }), "challenge");
			expect(ledger.verdict).toBe("Insufficient evidence");
			expect(ledger.render()).toContain(disposition);
			if (owner) expect(ledger.render()).toContain(owner);
		}
	});

	it("a scoped pass with a documented boundary never grants whole-change approval", () => {
		const ledger = review([finding], { ...plan, scoped: true });
		const boundary = {
			...refutation,
			disposition: "out-of-scope",
			evidence: "queue.ts:16 predates the selected range",
		};
		ledger.collect("challenge", settled({ decisions: [boundary] }), "challenge");
		expect(ledger.verdict).toBe("Scoped verification passed");
		expect(ledger.render()).toStartWith("## Scoped verification passed");
		expect(ledger.render()).not.toContain("Approve");
	});
});
