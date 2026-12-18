import { prompt } from "@oh-my-pi/pi-utils";
import annotationsTemplate from "./prompts/annotations.md" with { type: "text" };
import reviewRequestTemplate from "../../../../prompts/review-request.md" with { type: "text" };
import type { CodeReviewAnnotation } from "../annotate/annotation-types";
import { getReviewDiffPreview, planReview, type ReviewDepth, type ReviewDiffSnapshot } from "./diff";
import type { ReviewExcerpt } from "./evidence";
import type { ResolvedReviewTarget } from "./target";

const LARGE_DIFF_CHARACTER_LIMIT = 50_000;
const LARGE_DIFF_FILE_LIMIT = 20;

export interface ReviewOptions {
	depth: ReviewDepth;
	verify: boolean;
	/** Explicit focus is scoped unless the operator also requests a full comparison. */
	scoped?: boolean;
	previous?: string;
	evidence?: ReviewExcerpt[];
}

export interface FormatCodeReviewAnnotationsOptions {
	forReviewer: boolean;
	supplementalInstructions?: string;
}

type RenderedAnnotation = CodeReviewAnnotation & {
	pathLabel: string;
	lineLabel?: string;
	isLine: boolean;
};

interface ReviewPromptFile {
	path: string;
	diffIndex: number;
	diffUrl?: string;
	linesAdded: number;
	linesRemoved: number;
	ext: string;
	hunksPreview: string;
}

function formatPathLabel(annotation: CodeReviewAnnotation): string {
	return annotation.occurrence > 1 ? `${annotation.path} (${annotation.occurrence})` : annotation.path;
}

function formatLineLabel(annotation: Extract<CodeReviewAnnotation, { scope: "line" }>): string {
	if (annotation.oldLine !== undefined && annotation.newLine !== undefined) {
		return `old ${annotation.oldLine}, new ${annotation.newLine}`;
	}
	if (annotation.newLine !== undefined) return `new ${annotation.newLine}`;
	if (annotation.oldLine !== undefined) return `old ${annotation.oldLine}`;
	return "hunk";
}

function renderReviewPromptFile(
	file: ReviewDiffSnapshot["files"][number],
	previewLines: number,
	prDiffUrl?: string,
	prDiffQuery = "",
): ReviewPromptFile {
	return {
		path: file.path,
		diffIndex: file.diffIndex,
		diffUrl: prDiffUrl ? `${prDiffUrl}/${file.diffIndex}${prDiffQuery}` : undefined,
		linesAdded: file.linesAdded,
		linesRemoved: file.linesRemoved,
		ext: file.path.match(/\.([^.]+)$/)?.[1] ?? "",
		hunksPreview: previewLines > 0 ? getReviewDiffPreview(file.rawDiff, previewLines) : "",
	};
}

/** Formats exact annotations for a reviewer prompt or editor paste. */
export function formatCodeReviewAnnotations(
	annotations: readonly CodeReviewAnnotation[],
	options: FormatCodeReviewAnnotationsOptions,
): string | undefined {
	const supplementalInstructions = options.supplementalInstructions?.trim();
	if (annotations.length === 0 && !supplementalInstructions) return undefined;
	const renderedAnnotations: RenderedAnnotation[] = annotations.map(annotation =>
		annotation.scope === "line"
			? {
					...annotation,
					pathLabel: formatPathLabel(annotation),
					lineLabel: formatLineLabel(annotation),
					isLine: true,
				}
			: {
					...annotation,
					pathLabel: formatPathLabel(annotation),
					isLine: false,
				},
	);
	return prompt.render(annotationsTemplate, {
		forReviewer: options.forReviewer,
		annotations: renderedAnnotations,
		supplementalInstructions,
	});
}

/** Build pasteable notes or a full review request from a frozen diff. */
export function buildCodeReviewFeedback(
	target: ResolvedReviewTarget,
	annotations: readonly CodeReviewAnnotation[],
	review: boolean,
	focus: string | undefined,
	options?: ReviewOptions,
): string | undefined {
	const formatted = formatCodeReviewAnnotations(annotations, {
		forReviewer: review,
		supplementalInstructions: focus,
	});
	return review ? buildReviewPrompt(target, formatted, options) : formatted;
}

export function exceedsInlineDiffLimit(target: ResolvedReviewTarget): boolean {
	return target.rawDiff.length > LARGE_DIFF_CHARACTER_LIMIT || target.snapshot.files.length > LARGE_DIFF_FILE_LIMIT;
}

/** Throws when a supplied patch is too large to embed in a review request; other targets pass. */
export function assertReviewablePatchSize(target: ResolvedReviewTarget): void {
	if (target.kind === "patch" && exceedsInlineDiffLimit(target)) {
		throw new Error(
			`Supplied diff exceeds the review limit (${LARGE_DIFF_CHARACTER_LIMIT} characters or ${LARGE_DIFF_FILE_LIMIT} files); split it into smaller patches.`,
		);
	}
}

/** Every entry point shares the same review policy, even without a preselected diff. */
export function buildReviewPrompt(
	source: ResolvedReviewTarget | { kind: "headless" | "custom"; repository?: string },
	additionalInstructions?: string,
	{ depth, verify, scoped, evidence }: ReviewOptions = { depth: "auto", verify: false },
	evidenceOnly = false,
): string {
	const target = "snapshot" in source ? source : undefined;
	if (target) assertReviewablePatchSize(target);
	const plan = evidenceOnly ? undefined : planReview(target?.snapshot, depth);
	const common = {
		repository: source.repository,
		depth: depth === "auto" ? "Automatic" : depth === "quick" ? "Quick" : "Deep",
		evidenceOnly,
		evidence,
		scoped: scoped ?? Boolean(additionalInstructions?.trim()),
		agentCount: plan?.assignments.length,
		assignments: plan?.assignments,
		reasons: plan?.reasons.join("; "),
		verify,
		additionalInstructions: additionalInstructions?.trim(),
	};
	if (!target) {
		const headless = source.kind === "headless";
		return prompt.render(reviewRequestTemplate, {
			...common,
			headless,
			mode: headless ? "Headless review of recent code changes" : "Custom review instructions",
		});
	}
	const skipDiff = exceedsInlineDiffLimit(target);
	const linesPerFile = skipDiff ? Math.max(5, Math.floor(100 / target.snapshot.files.length)) : 0;
	const mr = target.mr;
	const unpinnedMr =
		(target.prDiffUrl?.startsWith("mr://") && !mr) ||
		(evidenceOnly && target.prDiffUrl?.startsWith("pr://") && !target.prDiffQuery);
	const prDiffUrl = unpinnedMr ? undefined : target.prDiffUrl;
	const prDiffQuery = target.prDiffQuery ?? "";
	const files = target.snapshot.files.map(file => renderReviewPromptFile(file, linesPerFile, prDiffUrl, prDiffQuery));
	return prompt.render(reviewRequestTemplate, {
		...common,
		mode: target.local
			? `${target.mode} (${target.local.baseSha ?? "root"} → ${target.local.headSha}). Use these exact commits for dependency reads and verification.`
			: target.mode,
		hasDiff: true,
		files,
		excluded: target.snapshot.excluded,
		totalAdded: target.snapshot.totalAdded,
		totalRemoved: target.snapshot.totalRemoved,
		changeUrl: target.prDiffUrl?.replace(/\/diff$/, ""),
		unpinnedMr,
		mrProject: mr?.project,
		headSha: mr?.headSha,
		baseSha: mr?.baseSha,
		mrSummary: mr ? [mr.title, mr.description].filter(Boolean).join("\n").slice(0, 4000) : undefined,
		skipDiff,
		linesPerFile,
		rawDiff: target.rawDiff.trim(),
		diffInstruction: target.diffInstruction,
		contextInstruction: target.contextInstruction,
		suppliedPatch: target.kind === "patch",
		prDiffUrl,
		prDiffQuery,
	});
}
