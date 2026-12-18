import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import {
	ReviewCommand,
	resolveReviewRequest,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review";
import {
	parseReviewDiffSnapshot,
	planReview,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/diff";
import type { ReviewRun } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/run";
import type {
	CustomCommandAPI,
	CustomCommandContext,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/types";
import * as glab from "@oh-my-pi/pi-coding-agent/tools/glab-mr";
import { gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { initWorktreeFixture } from "./helpers/git-worktree";

const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const previous = "c".repeat(40);
const project = "gitlab.com/group/sub/project";
const mr = `mr://${project}/7`;
const patch = "diff --git a/main.ts b/main.ts\n--- a/main.ts\n+++ b/main.ts\n@@ -1 +1 @@\n-before\n+after\n";

function host(cwd: string, choices?: string[]) {
	const runs: ReviewRun[] = [];
	const notices: string[] = [];
	const ctx = {
		cwd,
		hasUI: !!choices,
		sessionManager: { getCwd: () => cwd, getBranch: () => [] },
		ui: {
			select: async () => choices?.shift(),
			editor: async () => "Check the failure path",
			notify: (message: string) => notices.push(message),
		},
		runReview: async (run: ReviewRun) => {
			runs.push(run);
		},
	} as unknown as CustomCommandContext;
	const command = new ReviewCommand({ cwd } as CustomCommandAPI);
	return { runs, notices, execute: (...args: string[]) => command.execute(args, ctx) };
}

afterEach(() => vi.restoreAllMocks());

describe("review scope", () => {
	it("treats focus as scoped unless --full is explicit, including after a target", async () => {
		const args = ["--previous", previous.toUpperCase(), "acme/app#8", "--deep", "check", "--full"];
		expect(await resolveReviewRequest(args, ".")).toMatchObject({
			extraInstructions: "check --full",
			previous,
			depth: "deep",
			scoped: true,
		});
		expect(await resolveReviewRequest(["acme/app#8", "--full", "check"], ".")).toMatchObject({ scoped: false });
		const literal = await resolveReviewRequest(["--scoped", "--", "--full", "--previous", "bad"], ".");
		expect(literal).toMatchObject({ scoped: true, extraInstructions: "--full --previous bad" });
		expect(literal.previous).toBeUndefined();
	});

	it("rejects contradictory scopes or invalid previous heads before dispatch", async () => {
		const review = host(".");
		await expect(review.execute("--full", "acme/app#8", "--scoped")).rejects.toThrow(/--scoped/);
		for (const args of [[], ["deadbee"], ["--verify"], ["g".repeat(40)], [baseSha, "--previous", previous]]) {
			await expect(review.execute("--previous", ...args)).rejects.toThrow(/--previous/);
		}
		expect(review.runs).toEqual([]);
	});

	it("freezes interleaved dependency ranges in request order without turning them into focus", async () => {
		await using temp = await TempDir.create("review-source-");
		const { cwd } = await initWorktreeFixture(temp, [], {
			files: {
				"src/loader.ts": "private preamble\nreadFlat();\nuseName();\nprivate tail\n",
				"contract.md": "Flat lookup only\n",
			},
		});
		const repo = vcs.requireGit(cwd);
		const pin = (await repo.headSha())!;
		const file = path.join(cwd, "src/loader.ts");
		await Bun.write(file, "newer commit\n");
		await repo.stageFiles(["src/loader.ts"]);
		await repo.commitCreate("later", { noVerify: true });
		await Bun.write(file, "working changes\n");
		await using app = await TempDir.create("review-app-");
		const { cwd: target } = await initWorktreeFixture(app, []);
		await Bun.write(path.join(target, "lesson.txt"), "changed\n");
		const review = host(temp.path());
		const source = `./main@${pin}:src/loader.ts`;
		const contract = `main@${pin}:contract.md:1-1`;
		await review.execute(
			"--evidence",
			`${source}:2-2`,
			target,
			"--evidence",
			`./${contract}`,
			"--evidence",
			`${source}:3-3`,
		);
		expect(review.runs[0]?.options).toMatchObject({
			scoped: false,
			evidence: [
				{ citation: `main@${pin}:src/loader.ts:2-2`, text: "2:readFlat();" },
				{ citation: contract, text: "1:Flat lookup only" },
				{ citation: `main@${pin}:src/loader.ts:3-3`, text: "3:useName();" },
			],
		});
		expect(review.runs[0]?.target.rawDiff).toContain("+changed");
		expect(review.runs[0]?.focus).toBeUndefined();
	});

	it("rejects incomplete or unsafe evidence instead of reviewing with a partial attachment", async () => {
		await using temp = await TempDir.create("review-invalid-");
		const { cwd } = await initWorktreeFixture(temp, [], {
			files: {
				"src/a.ts": "one\ntwo\n",
				binary: "x\0y",
				long: "x\n".repeat(201),
				wide: "é".repeat(4200),
				huge: `a\n${"x".repeat(1024 * 1024)}`,
			},
		});
		const repo = vcs.requireGit(cwd);
		const pin = (await repo.headSha())!;
		const tree = await repo.resolveRef(`${pin}^{tree}`);
		if (!tree) throw new Error("Expected the fixture's root tree");
		const prefix = `${cwd}@${pin}:`;
		const valid = `${prefix}src/a.ts:1-1`;
		const review = host(cwd);
		await Bun.write(path.join(cwd, "new.ts"), "not committed");
		await repo.stageFiles(["new.ts"]);
		const wide = ["--evidence", `${prefix}wide:1-1`];
		const eight = Array(8).fill(["--evidence", valid]).flat();
		const control = host(cwd);
		await control.execute(...eight);
		await control.execute(...wide);
		expect(control.runs[0]?.options.evidence).toHaveLength(8);
		expect(control.runs[1]?.options.evidence?.[0]?.text).toBe(`1:${"é".repeat(4200)}`);
		for (const invalid of [
			`${cwd}@HEAD:src/a.ts:1-1`,
			`${cwd}@${pin.slice(0, 8)}:src/a.ts:1-1`,
			`${cwd}@${headSha}:src/a.ts:1-1`,
			`${cwd}@${tree}:src/a.ts:1-1`,
			`${cwd}/src@${pin}:src/a.ts:1-1`,
			`https://example.test/r@${pin}:src/a.ts:1-1`,
			`//example.test/r@${pin}:src/a.ts:1-1`,
			...["../src/a.ts:1-1", "/src/a.ts:1-1", "src:1-1", "new.ts:1-1", "binary:1-1", "long:1-201", "huge:1-1"].map(
				spec => prefix + spec,
			),
			...["", ":0-1", ":2-1", ":1-3", ":1-", ":1", ":1-1 extra"].map(range => `${prefix}src/a.ts${range}`),
		]) {
			await expect(review.execute("--evidence", valid, "--evidence", invalid)).rejects.toThrow(/--evidence/);
		}
		await expect(review.execute(...wide, ...wide)).rejects.toThrow(/--evidence/);
		await expect(review.execute(...eight, "--evidence", valid)).rejects.toThrow(/--evidence/);
		await expect(review.execute("--evidence=bad")).rejects.toThrow(/--evidence/);
		await expect(review.execute("--evidence")).rejects.toThrow(/--evidence/);
		expect(review.runs).toEqual([]);
	});

	it("never reads an evidence flag from prose or a literal argument", async () => {
		for (const args of [["--"], ["explain"]]) {
			const request = await resolveReviewRequest([...args, "--evidence", "bad"], ".");
			expect(request.extraInstructions).toContain("--evidence bad");
			expect(request.evidence).toBeUndefined();
		}
	});

	it("freezes headless working changes and never guesses a previous head for them", async () => {
		await using temp = await TempDir.create("review-work-");
		const { cwd } = await initWorktreeFixture(temp, []);
		const review = host(cwd);
		await expect(review.execute()).rejects.toThrow(/No uncommitted changes/);
		await Bun.write(path.join(cwd, "lesson.txt"), "changed\n");
		expect(await review.execute("--previous", previous, "check", "wording")).toBeUndefined();
		expect(review.runs).toHaveLength(1);
		expect(review.runs[0]).toMatchObject({
			target: { kind: "uncommitted", rawDiff: expect.stringContaining("+changed") },
			options: { previous, scoped: true },
			focus: "check wording",
		});
		expect(review.runs[0]!.previous).toBeUndefined();
	});

	it("compares both local ranges to the selected head, excluding working changes from a custom review", async () => {
		await using temp = await TempDir.create("review-range-");
		const { cwd } = await initWorktreeFixture(temp, []);
		const repo = vcs.requireGit(cwd);
		const base = (await repo.headSha())!;
		await repo.createBranch("base", base, false);
		const commit = async (value: string) => {
			await Bun.write(path.join(cwd, "lesson.txt"), `${value}\n`);
			await repo.stageFiles(["lesson.txt"]);
			return repo.commitCreate(value, { noVerify: true });
		};
		const prior = await commit("prior");
		const head = await commit("current");
		await Bun.write(path.join(cwd, "lesson.txt"), "not committed\n");
		const review = host(cwd, ["5. Custom review instructions", "1. Review against a base branch (PR Style)", "base"]);
		expect(await review.execute("--previous", prior)).toBeUndefined();
		expect(review.notices).toEqual([]);
		const run = review.runs[0]!;
		expect(run).toMatchObject({ focus: "Check the failure path", options: { scoped: true } });
		expect(run.target.local).toEqual({ baseSha: base, headSha: head });
		expect(run.target.rawDiff).toContain("-before\n+current");
		expect(run.previous?.rawDiff).toContain("-prior\n+current");
	});

	it("never hands failed forge lookups to the model as instructions", async () => {
		spyOn(glab, "getOrFetchMrDiff").mockRejectedValue(new Error("untrusted text"));
		const headless = host(".");
		await expect(headless.execute(mr)).rejects.toThrow(/Failed to fetch MR/);
		expect(headless.runs).toEqual([]);
		const interactive = host(".", []);
		await expect(interactive.execute(mr)).rejects.toThrow(/Failed to fetch MR/);
		expect(interactive.runs).toEqual([]);
	});

	it("distinguishes cancelled target selection from a blocked interactive review", async () => {
		await using temp = await TempDir.create("review-cancel-");
		const { cwd } = await initWorktreeFixture(temp, []);
		const review = host(cwd, ["5. Custom review instructions"]);
		expect(await review.execute()).toBeUndefined();
		expect(review.runs).toEqual([]);
		expect(review.notices).toEqual([]);
		const empty = host(cwd, ["2. Review uncommitted changes"]);
		await expect(empty.execute()).rejects.toThrow(/No uncommitted changes/);
		expect(empty.runs).toEqual([]);
	});

	it("keeps pinned MR evidence separate from a direct previous-head comparison and refuses partial results", async () => {
		spyOn(glab, "getOrFetchMrDiff").mockResolvedValue({
			rendered: patch,
			payload: { unified: patch, files: [] },
			sourceUrl: undefined,
			status: "fresh",
			fetchedAt: 1,
			review: { baseSha, headSha },
		});
		const file = { old_path: "old.ts", new_path: "new.ts", diff: "@@ -1 +1 @@\n-earlier\n+later\n" };
		const response = { commit: { id: headSha }, compare_timeout: false, diffs: [file] };
		const compare = spyOn(gitlab, "json").mockResolvedValue(response);
		const review = host(".");
		const args = [mr, "--previous", previous, "--full", "look", "here"];
		expect(await review.execute(...args)).toBeUndefined();
		expect(compare.mock.calls[0]?.[1]).toEqual([
			"api",
			"--hostname",
			"gitlab.com",
			`projects/group%2Fsub%2Fproject/repository/compare?from=${previous}&to=${headSha}&straight=true`,
		]);
		const run = review.runs[0]!;
		expect(run.options).toMatchObject({ previous, scoped: false });
		expect(run.target.mr).toMatchObject({ project, baseSha, headSha });
		expect(run.target.rawDiff).toBe(patch);
		expect(run.previous?.mr).toMatchObject({ project, baseSha: previous, headSha });
		expect(run.previous?.prDiffUrl).toBeUndefined();
		expect(run.previous?.snapshot.files[0]).toMatchObject({ oldPath: "old.ts", newPath: "new.ts", linesAdded: 1 });
		for (const invalid of [
			{ ...response, compare_timeout: true },
			{ ...response, commit: { id: baseSha } },
			{ ...response, diffs: [file, { ...file, too_large: true }] },
			{ ...response, diffs: [{ ...file, collapsed: true }] },
			{ ...response, diffs: [{ ...file, diff: "" }] },
		]) {
			compare.mockResolvedValue(invalid);
			const retry = host(".");
			expect(await retry.execute(...args)).toBeUndefined();
			expect(retry.runs[0]!.options.previous).toBe(previous);
			expect(retry.runs[0]!.previous).toBeUndefined();
		}
	});
});

describe("independent omission review", () => {
	it("survives quick mode on broad, high-risk and newly throwing changes without widening initial review", () => {
		for (const code of [
			"charge();",
			"throw new Error();",
			"raise ValueError()",
			"die 'bad';",
			"croak 'bad';",
			"Promise.reject(err)",
			"panic!(err)",
		]) {
			const snapshot = parseReviewDiffSnapshot(patch.replace("+after", `+${code}`));
			const plan = planReview(snapshot, "quick");
			expect(plan.omission).toBe(true);
			expect(plan.assignments).toHaveLength(1);
		}
		const broad = parseReviewDiffSnapshot(
			Array.from({ length: 8 }, (_, i) => patch.replaceAll("main.ts", `${i}.ts`)).join(""),
		);
		expect(planReview(broad, "quick").omission).toBe(true);
	});

	it("does not mistake removed exceptions or comments for new failure contracts", () => {
		const change = patch.replace("-before", "-throw error;").replace("+after", "+return value; // throw error");
		const snapshot = parseReviewDiffSnapshot(change);
		expect(planReview(snapshot, "auto").omission).toBe(false);
		expect(planReview(snapshot, "quick").omission).toBe(false);
		expect(planReview(snapshot, "deep").omission).toBe(true);
	});
});
