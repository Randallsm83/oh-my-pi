import { describe, expect, it } from "bun:test";
import {
	parseReviewDiffSnapshot,
	planReview,
} from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/diff";

const parse = (...lines: string[]) => parseReviewDiffSnapshot(lines.join("\n")).files;

describe("parseReviewDiffSnapshot", () => {
	it("keeps header-looking hunk rows on the quoted file with their line anchors", () => {
		const files = parse(
			'diff --git "a/src/quoted name.ts" "b/src/quoted name.ts"',
			"index 1111111..2222222 100644",
			'--- "a/src/quoted name.ts"',
			'+++ "b/src/quoted name.ts"',
			"@@ -7,3 +7,3 @@ parse()",
			" context",
			"--- source-looking header",
			"+++ source-looking header",
			"\\ No newline at end of file",
			" context after",
		);
		expect(files).toHaveLength(1);
		const file = files[0]!;
		expect(file).toMatchObject({
			path: "src/quoted name.ts",
			oldPath: "src/quoted name.ts",
			newPath: "src/quoted name.ts",
			linesAdded: 1,
			linesRemoved: 1,
		});
		expect(file.rows.slice(2)).toMatchObject([
			{ kind: "removed", raw: "--- source-looking header", content: "-- source-looking header", oldLine: 8 },
			{ kind: "added", raw: "+++ source-looking header", content: "++ source-looking header", newLine: 8 },
			{ kind: "no-newline", raw: "\\ No newline at end of file", hunkHeader: "@@ -7,3 +7,3 @@ parse()" },
			{ kind: "context", oldLine: 9, newLine: 9, content: "context after" },
		]);
		const [removed, added] = file.rows.slice(2) as Array<{ oldLine?: number; newLine?: number }>;
		expect(removed!.newLine).toBeUndefined();
		expect(added!.oldLine).toBeUndefined();
	});

	it("preserves quoted rename/deletion identity and duplicate occurrences", () => {
		const duplicate = [
			'diff --git "a/src/repeated name.ts" "b/src/repeated name.ts"',
			'--- "a/src/repeated name.ts"',
			'+++ "b/src/repeated name.ts"',
			"@@ -10 +12,2 @@",
			"-old",
			"+new",
			"+extra",
		];
		const files = parse(
			'diff --git "a/src/old name.ts" "b/src/new name.ts"',
			"similarity index 100%",
			"rename from src/old name.ts",
			"rename to src/new name.ts",
			'diff --git "a/src/deleted name.ts" "b/src/deleted name.ts"',
			"deleted file mode 100644",
			"index 1234567..0000000",
			'--- "a/src/deleted name.ts"',
			"+++ /dev/null",
			"@@ -4,2 +0,0 @@",
			"-first",
			"-second",
			...duplicate,
			...duplicate,
		);
		expect(files[0]).toMatchObject({
			path: "src/new name.ts",
			oldPath: "src/old name.ts",
			newPath: "src/new name.ts",
		});
		expect(files[1]).toMatchObject({ path: "src/deleted name.ts", oldPath: "src/deleted name.ts" });
		expect(files[1]!.newPath).toBeUndefined();
		expect(files[1]!.rows.flatMap(row => (row.kind === "removed" ? [row.oldLine] : []))).toEqual([4, 5]);
		expect(files.slice(2).map(file => [file.path, file.occurrence])).toEqual([
			["src/repeated name.ts", 1],
			["src/repeated name.ts", 2],
		]);
	});

	it("parses CRLF diffs without trailing carriage returns, including rename-only sections", () => {
		const [file, renamed] = parse(
			"diff --git a/test.ts b/test.ts\r",
			"index a0b1c2d..e3f4g5h 100644\r",
			"--- a/test.ts\r",
			"+++ b/test.ts\r",
			"@@ -1 +1 @@\r",
			"-hello\r",
			"+world\r",
			"diff --git a/old.ts b/new.ts\r",
			"rename from old.ts\r",
			"rename to new.ts\r",
			"",
		);
		expect(file).toMatchObject({ path: "test.ts", linesAdded: 1, linesRemoved: 1 });
		expect(file!.rows.find(row => row.kind === "added")).toMatchObject({ raw: "+world", content: "world" });
		expect(renamed).toMatchObject({ path: "new.ts", oldPath: "old.ts", newPath: "new.ts" });
	});

	it("preserves unquoted spaced mode-only paths, decodes octal renames, and strips custom prefixes", () => {
		const files = parse(
			"diff --git a/src/my script.sh b/src/my script.sh",
			"old mode 100644",
			"new mode 100755",
			'diff --git "a/src/caf\\303\\251 old.ts" "b/src/caf\\303\\251 new.ts"',
			"similarity index 100%",
			'rename from "src/caf\\303\\251 old.ts"',
			'rename to "src/caf\\303\\251 new.ts"',
			"diff --git old/src/a.ts new/src/a.ts",
			"index 1234567..89abcdef 100644",
			"--- old/src/a.ts",
			"+++ new/src/a.ts",
			"@@ -1 +1 @@",
			"-old",
			"+new",
		);
		expect(files).toMatchObject([
			{ path: "src/my script.sh", oldPath: "src/my script.sh", newPath: "src/my script.sh" },
			{ path: "src/café new.ts", oldPath: "src/café old.ts", newPath: "src/café new.ts" },
			{ path: "src/a.ts", oldPath: "src/a.ts", newPath: "src/a.ts", linesAdded: 1, linesRemoved: 1 },
		]);
	});
});

describe("planReview", () => {
	function additions(path: string, line: string, count = 1): string {
		const rows = `+${line}\n`.repeat(count);
		return `diff --git a/${path} b/${path}\n--- a/${path}\n+++ b/${path}\n@@ -0,0 +1,${count} @@\n${rows}`;
	}

	it("does not dispatch for an excluded-only patch, even in deep mode", () => {
		const snapshot = parseReviewDiffSnapshot(additions("package-lock.json", "charge()"));
		for (const depth of ["auto", "quick", "deep"] as const) {
			expect(planReview(snapshot, depth).assignments).toEqual([]);
		}
	});

	it("keeps routine changes small unless deep review requests independent lenses", () => {
		const snapshot = parseReviewDiffSnapshot(additions("src/label.ts", "return label.trim();"));
		expect(planReview(snapshot, "auto").assignments).toHaveLength(1);
		const { assignments } = planReview(snapshot, "deep");
		expect(new Set(assignments).size).toBeGreaterThanOrEqual(4);
		for (const lens of [/correctness/i, /regressions/i, /tests/i, /architecture/i]) {
			expect(assignments.some(scope => lens.test(scope))).toBe(true);
		}
	});

	it("escalates small consequential edits, including removals, without echoing patch data", () => {
		for (const [code, reason] of [
			["+await chargeCard(privateValue);", /money/i],
			["+DELETE FROM records WHERE id = privateValue", /state/i],
			["-await retry(privateValue);", /retry/i],
			["+await Promise.all(privateValue);", /concurrency/i],
			["+res.status(409).json(privateValue);", /API/],
		] as const) {
			const snapshot = parseReviewDiffSnapshot(`diff --git a/one b/one\n--- a/one\n+++ b/one\n@@ -1 +1 @@\n${code}`);
			const plan = planReview(snapshot, "auto");
			expect(plan.assignments.length).toBeGreaterThan(1);
			expect(plan.reasons.join(" ")).toMatch(reason);
			expect(plan.reasons.join(" ")).not.toContain("privateValue");
			expect(planReview(snapshot, "quick").assignments).toHaveLength(1);
		}
	});

	it("does not inflate auto review for examples, fixtures, comments or unchanged context", () => {
		const snapshot = parseReviewDiffSnapshot(
			additions("README.md", "retry(payment)", 300) +
				additions("test/fixtures/sample.ts", "charge()", 300) +
				additions("src/notes.ts", "// retry(payment)", 300) +
				"diff --git a/main.ts b/main.ts\n--- a/main.ts\n+++ b/main.ts\n@@ -1 +1,2 @@\n charge();\n+showLabel(); // retry()",
		);
		expect(planReview(snapshot, "auto").assignments).toHaveLength(1);
	});

	it("covers both a large single module and a change spread across small modules", () => {
		const large = parseReviewDiffSnapshot(additions("src/one.ts", "renderItem();", 700));
		const spread = parseReviewDiffSnapshot(
			Array.from({ length: 10 }, (_, i) => additions(`module${i}/index.ts`, "renderItem();")).join(""),
		);
		for (const snapshot of [large, spread]) {
			expect(planReview(snapshot, "auto").assignments.length).toBeGreaterThan(1);
		}
	});

	it("assigns large patch shards by original diff index across excluded files", () => {
		const snapshot = parseReviewDiffSnapshot(
			additions("bun.lock", "first") +
				additions("one.ts", "renderItem();", 600) +
				additions("out/generated.js", "third") +
				additions("two.ts", "showItem();", 600),
		);
		const scopes = planReview(snapshot, "auto").assignments.filter(scope => scope.startsWith("Correctness:"));
		expect(scopes.map(scope => scope.match(/diff index (\d+)/)?.[1])).toEqual(["2", "4"]);
	});

	it("splits huge changes into distinct bounded scopes without embedding paths", () => {
		const snapshot = parseReviewDiffSnapshot(
			Array.from({ length: 32 }, (_, i) => additions(`privatePath${i}.ts`, "renderItem();", 500)).join(""),
		);
		for (const depth of ["auto", "deep"] as const) {
			const { assignments } = planReview(snapshot, depth);
			expect(assignments.length).toBeGreaterThan(4);
			expect(assignments.length).toBeLessThanOrEqual(16);
			expect(new Set(assignments).size).toBe(assignments.length);
			expect(assignments.join(" ")).not.toContain("privatePath");
		}
		expect(planReview(snapshot, "quick").assignments).toHaveLength(1);
	});

	it("does not confuse unknown scope with an empty patch", () => {
		for (const depth of ["auto", "quick"] as const) {
			expect(planReview(undefined, depth).assignments).toHaveLength(1);
		}
		expect(planReview(undefined, "deep").assignments).toHaveLength(4);
	});
});
