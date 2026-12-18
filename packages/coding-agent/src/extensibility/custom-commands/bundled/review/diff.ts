import type { ReviewDiffFile, ReviewDiffRow } from "../annotate/annotation-types";
import { parseGitDiffSectionPaths } from "../../../../utils/git-diff-paths";

export interface ExcludedReviewFile {
	path: string;
	reason: string;
	linesAdded: number;
	linesRemoved: number;
}

export interface ReviewDiffSnapshot {
	/** Original 1-based section index, including files excluded from review. */
	files: (ReviewDiffFile & { diffIndex: number })[];
	excluded: ExcludedReviewFile[];
	totalAdded: number;
	totalRemoved: number;
}

/** Paths the review diff provider withholds from reviewers and the annotation view. */
const EXCLUDED_PATTERNS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
	{ pattern: /\.lock$/, reason: "lock file" },
	{ pattern: /-lock\.(json|yaml|yml)$/, reason: "lock file" },
	{ pattern: /package-lock\.json$/, reason: "lock file" },
	{ pattern: /yarn\.lock$/, reason: "lock file" },
	{ pattern: /pnpm-lock\.yaml$/, reason: "lock file" },
	{ pattern: /Cargo\.lock$/, reason: "lock file" },
	{ pattern: /Gemfile\.lock$/, reason: "lock file" },
	{ pattern: /poetry\.lock$/, reason: "lock file" },
	{ pattern: /composer\.lock$/, reason: "lock file" },
	{ pattern: /flake\.lock$/, reason: "lock file" },
	{ pattern: /\.min\.(js|css)$/, reason: "minified" },
	{ pattern: /\.generated\./, reason: "generated" },
	{ pattern: /\.snap$/, reason: "snapshot" },
	{ pattern: /\.map$/, reason: "source map" },
	{ pattern: /^dist\//, reason: "build output" },
	{ pattern: /^build\//, reason: "build output" },
	{ pattern: /^out\//, reason: "build output" },
	{ pattern: /node_modules\//, reason: "vendor" },
	{ pattern: /vendor\//, reason: "vendor" },
	{ pattern: /\.(png|jpg|jpeg|gif|ico|webp|avif)$/i, reason: "image" },
	{ pattern: /\.(woff|woff2|ttf|eot|otf)$/i, reason: "font" },
	{ pattern: /\.(pdf|zip|tar|gz|rar|7z)$/i, reason: "binary" },
];

const HUNK_HEADER_PATTERN = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(?:.*)$/;

interface ParsedRows {
	rows: ReviewDiffRow[];
	linesAdded: number;
	linesRemoved: number;
}

function splitFileDiffs(rawDiff: string): string[] {
	const starts: number[] = [];
	for (const match of rawDiff.matchAll(/^diff --git /gm)) starts.push(match.index!);
	return starts.map((start, index) => {
		const end = starts[index + 1] ?? rawDiff.length;
		const fileDiff = rawDiff.slice(start, end);
		return fileDiff.replace(/\r?\n$/, "");
	});
}

function parseRows(lines: readonly string[]): ParsedRows {
	const rows: ReviewDiffRow[] = [];
	let linesAdded = 0;
	let linesRemoved = 0;
	let oldLine = 0;
	let newLine = 0;
	let hunkHeader: string | undefined;
	for (const raw of lines) {
		const hunk = HUNK_HEADER_PATTERN.exec(raw);
		if (hunk !== null) {
			oldLine = Number.parseInt(hunk[1]!, 10);
			newLine = Number.parseInt(hunk[2]!, 10);
			hunkHeader = raw;
			rows.push({ kind: "hunk", raw, hunkHeader: raw });
			continue;
		}
		if (hunkHeader === undefined) continue;
		if (raw === "\\ No newline at end of file") {
			rows.push({ kind: "no-newline", raw, hunkHeader });
			continue;
		}
		if (raw.startsWith("+")) {
			rows.push({ kind: "added", raw, content: raw.slice(1), newLine, hunkHeader });
			newLine++;
			linesAdded++;
			continue;
		}
		if (raw.startsWith("-")) {
			rows.push({ kind: "removed", raw, content: raw.slice(1), oldLine, hunkHeader });
			oldLine++;
			linesRemoved++;
			continue;
		}
		if (raw.startsWith(" ")) {
			rows.push({ kind: "context", raw, content: raw.slice(1), oldLine, newLine, hunkHeader });
			oldLine++;
			newLine++;
		}
	}
	return { rows, linesAdded, linesRemoved };
}

/** Parses a frozen git-format patch into independently addressable file occurrences. */
export function parseReviewDiffSnapshot(rawDiff: string): ReviewDiffSnapshot {
	const files: ReviewDiffSnapshot["files"] = [];
	const excluded: ExcludedReviewFile[] = [];
	const occurrences = new Map<string, number>();
	let totalAdded = 0;
	let totalRemoved = 0;
	let diffIndex = 0;

	for (const rawFileDiff of splitFileDiffs(rawDiff)) {
		diffIndex++;
		const { oldPath, newPath } = parseGitDiffSectionPaths(rawFileDiff, { normalizeCrlf: true });
		const path = newPath ?? oldPath;
		if (path === undefined) continue;
		const lines = rawFileDiff.split(/\r?\n/);
		const parsed = parseRows(lines);
		const exclusionReason = EXCLUDED_PATTERNS.find(entry => entry.pattern.test(path))?.reason;
		if (exclusionReason !== undefined) {
			excluded.push({
				path,
				reason: exclusionReason,
				linesAdded: parsed.linesAdded,
				linesRemoved: parsed.linesRemoved,
			});
			continue;
		}
		const occurrence = (occurrences.get(path) ?? 0) + 1;
		occurrences.set(path, occurrence);
		files.push({
			path,
			diffIndex,
			oldPath,
			newPath,
			occurrence,
			rawDiff: rawFileDiff,
			rows: parsed.rows,
			linesAdded: parsed.linesAdded,
			linesRemoved: parsed.linesRemoved,
			isBinary: lines.some(line => line.startsWith("Binary files ") || line === "GIT binary patch"),
		});
		totalAdded += parsed.linesAdded;
		totalRemoved += parsed.linesRemoved;
	}
	return { files, excluded, totalAdded, totalRemoved };
}

export type ReviewDepth = "auto" | "quick" | "deep";

export interface ReviewPlan {
	assignments: string[];
	/** Inclusive diff indices for the correctness assignments at the end of the plan. */
	shardEnds?: number[];
	reasons: string[];
	omission: boolean;
}

const GENERAL_REVIEW = "General review: check correctness, regressions and test coverage across the change.";
export const REGRESSION_LENS = "Regressions: check existing callers, compatibility and user-visible behavior.";
const REVIEW_LENSES = [
	"Correctness: trace changed logic, edge cases and failure paths.",
	REGRESSION_LENS,
	"Tests: identify missing cases and assertions that would miss incorrect behavior.",
	"Architecture: check ownership, dependencies and interactions across boundaries.",
];
const LOW_SIGNAL_PATH = /(?:^|\/)(?:docs?|examples?|fixtures?|__fixtures__)\/|\.(?:mdx?|rst|adoc|txt|fixture\.\w+)$/i;
const REVIEW_SIGNALS = [
	{
		pattern:
			/(?:\b|_)(?:charge|refund|payment|billing|invoice|debit|credit|money|currency|price|balance|amount|cents)|(?:totalCents|payment|refund)\b/i,
		reason: "money handling",
	},
	{
		pattern:
			/\b(?:delete\s+from|drop\s+(?:table|column|database)|truncate\b|(?:delete|destroy|purge|unlink|transaction)\w*\s*\()/i,
		reason: "persistent state changes",
	},
	{
		pattern: /\b(?:retry|retries|backoff|concurren|mutex|semaphore|idempoten|Promise\.(?:all|race))|retries\b/i,
		reason: "retry or concurrency behavior",
	},
	{
		pattern:
			/\b(?:(?:router|app)\.(?:get|post|put|patch|delete)|(?:res|response)\.(?:status|json|send)|export\s+(?:interface|type))\b/i,
		reason: "API contract changes",
	},
];

const NEW_FAILURE = /\b(?:throw|raise|die|croak|confess)\b|\b(?:reject|panic!?|abort|fatalError|Err)\s*\(/;

function assessReview(snapshot: ReviewDiffSnapshot | undefined) {
	const reasons: string[] = [];
	const sections: number[] = [];
	let lines = 0;
	let newFailure = false;
	for (const file of snapshot?.files ?? []) {
		if (LOW_SIGNAL_PATH.test(file.path)) continue;
		const before = lines;
		for (const row of file.rows) {
			if (row.kind !== "added" && row.kind !== "removed") continue;
			const line = row.content.trimStart();
			const comment = line.search(/\/\/|\/\*|<!--|(?:^|\s)(?:#|--\s)/);
			const code = comment < 0 ? line : line.slice(0, comment);
			if (!code || /^\*(?:\/|\s|$)/.test(code)) continue;
			lines++;
			if (!newFailure && row.kind === "added") newFailure = NEW_FAILURE.test(code);
			for (const { pattern, reason } of REVIEW_SIGNALS) {
				if (pattern.test(code) && !reasons.includes(reason)) reasons.push(reason);
			}
		}
		if (lines > before) sections.push(file.diffIndex);
	}

	let reviewers = reasons.length ? 3 : 1;
	if (lines >= 100) {
		reasons.push(`${lines} substantive changed lines`);
		reviewers = Math.max(reviewers, lines >= 500 ? 4 : 2);
	}
	if (sections.length >= 8) {
		reasons.push(`changes span ${sections.length} code sections`);
		reviewers = 4;
	}
	return { reasons, sections, lines, reviewers, newFailure };
}

/** Unknown scope still needs review; a known empty snapshot does not. */
export function planReview(snapshot: ReviewDiffSnapshot | undefined, depth: ReviewDepth): ReviewPlan {
	if (snapshot?.files.length === 0) return { assignments: [], reasons: ["no reviewable files"], omission: false };
	const { reasons, sections, lines, newFailure, reviewers: planned } = assessReview(snapshot);
	const omission = depth === "deep" || planned > 1 || newFailure;
	if (depth === "quick") return { assignments: [GENERAL_REVIEW], reasons: ["quick review requested"], omission };
	let reviewers = planned;
	if (depth === "deep") {
		reasons.push("deep review requested");
		reviewers = 4;
	}
	if (reviewers === 1) {
		return {
			assignments: [GENERAL_REVIEW],
			reasons: [snapshot ? "limited change scope" : "scope not yet known"],
			omission,
		};
	}

	// The table and remote diff URLs retain original indices, including gaps for exclusions.
	const shards = Math.min(16 - (reviewers - 1), sections.length, Math.ceil(lines / 1000));
	const assignments = REVIEW_LENSES.slice(0, reviewers);
	const shardEnds: number[] = [];
	if (shards > 1) {
		assignments.shift();
		for (let i = 0; i < shards; i++) {
			const first = sections[Math.floor((i * sections.length) / shards)]!;
			const last = sections[Math.floor(((i + 1) * sections.length) / shards) - 1]!;
			shardEnds.push(last);
			const area = first === last ? `diff index ${first}` : `diff indices ${first} through ${last}`;
			assignments.push(`${REVIEW_LENSES[0]} Focus on ${area}.`);
		}
	}
	return { assignments, reasons, omission, shardEnds };
}

/** Returns content rows only, preserving the patch's original row ordering. */
export function getReviewDiffPreview(rawDiff: string, maxLines: number): string {
	const content: string[] = [];
	for (const line of rawDiff.split("\n")) {
		if (
			line.startsWith("diff --git") ||
			line.startsWith("index ") ||
			line.startsWith("---") ||
			line.startsWith("+++") ||
			line.startsWith("@@")
		)
			continue;
		content.push(line);
		if (content.length >= maxLines) break;
	}
	return content.join("\n");
}
