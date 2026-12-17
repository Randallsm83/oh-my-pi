import * as path from "node:path";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { errorMessage, isRecord } from "@oh-my-pi/pi-utils";
import {
	assertGitlabHostTrustedForEnvToken,
	type MrReviewContext,
	parseMrDiffRevision,
} from "../../../../tools/glab-mr";
import { encodeGitDiffPath } from "../../../../utils/git-diff-paths";
import { gitlab } from "../../../../utils/gitlab";
import { parseReviewDiffSnapshot, type ReviewDiffSnapshot } from "./diff";

export type LocalReviewKind = "base-branch" | "uncommitted" | "commit";

/** One frozen diff: the annotation view and the reviewer prompt both read this snapshot. */
export interface ResolvedReviewTarget {
	/** `patch` is a caller-supplied diff (annotations API); `pr` (a PR/MR) never maps to the local checkout. */
	kind: LocalReviewKind | "pr" | "patch";
	mode: string;
	rawDiff: string;
	snapshot: ReviewDiffSnapshot;
	emptyMessage: string;
	filteredMessage?: string;
	diffInstruction?: string;
	contextInstruction?: string;
	/** Base URL for per-file slices of the original, unfiltered PR/MR diff. */
	prDiffUrl?: string;
	/** Query pinning a GitHub generation or guarding a GitLab base/head pair. */
	prDiffQuery?: string;
	mr?: MrReviewContext & { project: string };
	/** Immutable local endpoints; working copies do not have a commit for the new side. */
	local?: { baseSha?: string; headSha: string };
	/** Checkout root of a local review run outside the session cwd; diff paths are relative to it. */
	repository?: string;
}

export interface ReviewTargetUI {
	select(title: string, options: string[]): Promise<string | undefined>;
	notify(message: string, type?: "info" | "warning" | "error"): void;
}

export const LOCAL_REVIEW_CHOICES: ReadonlyArray<{ label: string; kind: LocalReviewKind }> = [
	{ label: "1. Review against a base branch (PR Style)", kind: "base-branch" },
	{ label: "2. Review uncommitted changes", kind: "uncommitted" },
	{ label: "3. Review a specific commit", kind: "commit" },
];

const GIT_UNCOMMITTED_DIFF_INSTRUCTION =
	"MUST run both `git diff -- <path>` and `git diff --cached -- <path>` for assigned files";
const JJ_UNCOMMITTED_DIFF_INSTRUCTION = "MUST run `jj --ignore-working-copy diff --git -- <path>` for assigned files";

export function createResolvedReviewTarget(
	kind: ResolvedReviewTarget["kind"],
	mode: string,
	rawDiff: string,
	emptyMessage: string,
	options: Pick<
		ResolvedReviewTarget,
		| "filteredMessage"
		| "diffInstruction"
		| "contextInstruction"
		| "prDiffUrl"
		| "prDiffQuery"
		| "mr"
		| "local"
		| "repository"
	> = {},
): ResolvedReviewTarget {
	return {
		kind,
		mode,
		rawDiff,
		snapshot: parseReviewDiffSnapshot(rawDiff),
		emptyMessage,
		...options,
	};
}

export function getReviewTargetIssue(target: ResolvedReviewTarget): string | undefined {
	if (!target.rawDiff.trim()) return target.emptyMessage;
	if (target.snapshot.files.length === 0) {
		return target.filteredMessage ?? "No reviewable files (all changes filtered out)";
	}
	return undefined;
}

/** Checkout root for a review whose cwd differs from the session cwd; `undefined` when they match. */
export function reviewRepository(reviewCwd: string, sessionCwd: string): string | undefined {
	if (path.resolve(reviewCwd) === path.resolve(sessionCwd)) return undefined;
	return vcs.repo(reviewCwd)?.root() ?? reviewCwd;
}

/** Read staged + unstaged (or jj working-copy) changes; throws when no repository is available. */
export async function readUncommittedReviewTarget(cwd: string): Promise<ResolvedReviewTarget> {
	const repository = vcs.require(cwd);
	const diffText = await repository.uncommittedDiff([]);
	const isJj = repository.kind() === "jj";
	return createResolvedReviewTarget(
		"uncommitted",
		isJj ? "Reviewing JJ working-copy changes" : "Reviewing uncommitted changes (staged + unstaged)",
		diffText,
		isJj || !diffText.trim() ? "No uncommitted changes found" : "No diff content found",
		{ diffInstruction: isJj ? JJ_UNCOMMITTED_DIFF_INSTRUCTION : GIT_UNCOMMITTED_DIFF_INSTRUCTION },
	);
}

async function listGitBranches(cwd: string): Promise<string[]> {
	try {
		return await vcs.requireGit(cwd).listBranches(true);
	} catch {
		return [];
	}
}

/** Compare exactly the requested commits, never a moving ref or the forge's default merge base. */
export async function resolvePreviousReviewTarget(
	target: ResolvedReviewTarget,
	previous: string,
	cwd: string,
	signal?: AbortSignal,
): Promise<ResolvedReviewTarget | undefined> {
	const headSha = target.kind === "pr" ? target.mr?.headSha : target.local?.headSha;
	if (!headSha || !parseMrDiffRevision(previous, headSha)) return undefined;
	const mode = `Follow-up: \`${previous}\` to \`${headSha}\``;
	const empty = "No changes since the previous head";
	if (target.kind === "base-branch" || target.kind === "commit") {
		const repository = vcs.requireGit(target.repository ?? cwd);
		if ((await repository.commitDetails(previous, signal)).sha !== previous) return undefined;
		const raw = await repository.diffText({ base: previous, head: headSha }, signal);
		return createResolvedReviewTarget("base-branch", mode, raw, empty, {
			local: { baseSha: previous, headSha },
			repository: target.repository,
			diffInstruction: `Use \`git diff ${previous} ${headSha} -- <path>\` for assigned files.`,
		});
	}
	if (target.kind !== "pr" || !target.mr) return undefined;

	const { project } = target.mr;
	const [host, ...parts] = project.split("/");
	if (!host || parts.length < 2) return undefined;
	await assertGitlabHostTrustedForEnvToken(host, cwd, signal);
	const endpoint = `projects/${encodeURIComponent(parts.join("/"))}/repository/compare?from=${previous}&to=${headSha}&straight=true`;
	const result = await gitlab.json<unknown>(cwd, ["api", "--hostname", host, endpoint], signal);
	if (
		!isRecord(result) ||
		result.compare_timeout !== false ||
		result.overflow ||
		!isRecord(result.commit) ||
		result.commit.id !== headSha ||
		!Array.isArray(result.diffs)
	) {
		return undefined;
	}
	const sections: string[] = [];
	for (const file of result.diffs) {
		// The compare endpoint returns separate paths and hunks. Never submit a partial comparison.
		if (
			!isRecord(file) ||
			file.collapsed ||
			file.too_large ||
			typeof file.old_path !== "string" ||
			!file.old_path ||
			typeof file.new_path !== "string" ||
			!file.new_path ||
			typeof file.diff !== "string" ||
			!file.diff.startsWith("@@ ") ||
			/^diff --git /m.test(file.diff)
		) {
			return undefined;
		}
		const from = encodeGitDiffPath(`a/${file.old_path}`);
		const to = encodeGitDiffPath(`b/${file.new_path}`);
		sections.push(
			`diff --git ${from} ${to}\n--- ${file.new_file ? "/dev/null" : from}\n+++ ${file.deleted_file ? "/dev/null" : to}\n${file.diff}`,
		);
	}
	// An MR slice URL identifies the original base, not this comparison.
	return createResolvedReviewTarget("pr", mode, sections.join("\n"), empty, {
		mr: { project, baseSha: previous, headSha },
		diffInstruction: "Use only the supplied comparison; report missing evidence instead of fetching the live MR.",
		contextInstruction: "NEVER read local workspace files or substitute live refs for this GitLab comparison.",
	});
}

async function recentCommits(cwd: string, count: number): Promise<string[]> {
	try {
		return await vcs.require(cwd).logOnelines(count);
	} catch {
		return [];
	}
}

export async function resolveLocalReviewTarget(
	kind: LocalReviewKind,
	cwd: string,
	ui: ReviewTargetUI,
): Promise<ResolvedReviewTarget | undefined> {
	switch (kind) {
		case "base-branch": {
			const branches = await listGitBranches(cwd);
			if (branches.length === 0) {
				ui.notify("No git branches found", "error");
				return undefined;
			}
			const baseBranch = await ui.select("Select base branch to compare against", branches);
			if (!baseBranch) return undefined;
			let currentBranch: string;
			let diffText: string;
			let local: ResolvedReviewTarget["local"];
			try {
				const repository = vcs.requireGit(cwd);
				const { branch, commit } = await repository.head();
				if (!commit) throw new Error("Cannot resolve HEAD to a commit");
				currentBranch = branch ?? "HEAD";
				// PR-style review compares the merge base against the current
				// branch (`base...head`), so base-only commits are excluded.
				const mergeBase = await repository.mergeBase(baseBranch, commit);
				if (!mergeBase) {
					// No common ancestor: `git diff base...head` aborts here
					// rather than comparing unrelated trees tip-to-tip.
					ui.notify(`No common history between ${baseBranch} and ${currentBranch}`, "error");
					return undefined;
				}
				local = { baseSha: mergeBase, headSha: commit };
				diffText = await repository.diffText({ base: mergeBase, head: commit });
			} catch (error) {
				ui.notify(`Failed to get diff: ${errorMessage(error)}`, "error");
				return undefined;
			}
			return createResolvedReviewTarget(
				"base-branch",
				`Reviewing changes between \`${baseBranch}\` and \`${currentBranch}\` (PR-style)`,
				diffText,
				`No changes between ${baseBranch} and ${currentBranch}`,
				{
					local,
					diffInstruction: `Use \`git diff ${local.baseSha} ${local.headSha} -- <path>\` for assigned files.`,
				},
			);
		}
		case "uncommitted":
			try {
				return await readUncommittedReviewTarget(cwd);
			} catch (error) {
				ui.notify(`Failed to get diff: ${errorMessage(error)}`, "error");
				return undefined;
			}
		case "commit": {
			const commits = await recentCommits(cwd, 20);
			if (commits.length === 0) {
				ui.notify("No commits found", "error");
				return undefined;
			}
			const selectedCommit = await ui.select("Select commit to review", commits);
			if (!selectedCommit) return undefined;
			const hash = selectedCommit.split(" ")[0];
			let diffText: string;
			let local: ResolvedReviewTarget["local"];
			try {
				const repository = vcs.requireGit(cwd);
				const { sha, parents } = await repository.commitDetails(hash);
				const patch = await repository.showCommit(sha);
				if (patch.truncated) throw new Error("Commit diff was truncated");
				local = { baseSha: parents[0], headSha: sha };
				diffText = patch.data.toString("utf8");
			} catch (error) {
				ui.notify(`Failed to get commit: ${errorMessage(error)}`, "error");
				return undefined;
			}
			return createResolvedReviewTarget(
				"commit",
				`Reviewing commit \`${hash}\``,
				diffText,
				"Commit has no diff content",
				{
					filteredMessage: "No reviewable files in commit (all changes filtered out)",
					local,
					diffInstruction: `Use \`git show ${local.headSha} -- <path>\` for assigned files.`,
				},
			);
		}
	}
}
