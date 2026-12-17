import { type } from "@oh-my-pi/omptype";
import { errorMessage, isRecord, prompt } from "@oh-my-pi/pi-utils";
import assignmentTemplate from "../../../../prompts/review-assignment.md" with { type: "text" };
import { mapWithConcurrencyLimitAllSettled } from "../../../../task/parallel";
import { cfgTaskMaxConcurrency, cfgTaskMaxRuntimeMs } from "../../../../task/settings";
import {
	reserveStructuredSubagentId,
	runStructuredSubagent,
	StructuredSubagentError,
} from "../../../../task/structured-subagent";
import { type SubagentEventPayload, TASK_SUBAGENT_EVENT_CHANNEL } from "../../../../task/types";
import { yieldItem } from "../../../../task/yield-sections";
import type { ToolSession } from "../../../../tools";
import { planReview, REGRESSION_LENS } from "./diff";
import {
	challengeSchema,
	ReviewLedger,
	reviewSchema,
	type ReviewSubmission as Submission,
	SCOPED_PASS,
} from "./ledger";
import { buildReviewPrompt, exceedsInlineDiffLimit, type ReviewOptions } from "./prompt";
import type { ResolvedReviewTarget } from "./target";

export interface ReviewRun {
	target: ResolvedReviewTarget;
	options: ReviewOptions;
	focus?: string;
	previous?: ResolvedReviewTarget;
}

const contextOutput = type({ evidence: type(/\S/), gaps: type("string").array() });
const verificationOutput = type({ passed: "boolean", command: "string", output: "string", isolation: "string" });
const schemas = {
	review: reviewSchema,
	omission: reviewSchema,
	challenge: challengeSchema,
	context: contextOutput.toJsonSchema(),
	verify: verificationOutput.toJsonSchema(),
};
type Role = keyof typeof schemas;
interface ReviewSeat {
	role: Role;
	name: string;
	assignment: string;
	context: string;
	schema: unknown;
}
export type ReviewDispatch = (seat: ReviewSeat) => Promise<Submission & { receipts?: VerificationReceipts }>;

function strictData(result: Submission): unknown {
	const output = result.structuredOutput;
	if (
		result.exitCode ||
		result.aborted ||
		result.error ||
		result.truncated ||
		output?.status !== "valid" ||
		output.source !== "caller" ||
		output.mode !== "strict"
	)
		return undefined;
	return output.data;
}

function verifiedRun(data: unknown, receipts?: VerificationReceipts): string | undefined {
	if (!verificationOutput.allows(data) || !data.passed || !data.isolation.trim() || !data.command.trim())
		return undefined;
	const text = receipts?.output(data.command);
	if (!text) return undefined;
	const summary = data.output.trim();
	if (!/\b[1-9]\d* (?:pass(?:ed)?|tests? (?:passed|successful))\b|\bTests=[1-9]\d*\b/i.test(summary)) return undefined;
	if (!text.split("\n").some(line => line.trim() === summary)) return undefined;
	return `${data.command}: ${summary} (${data.isolation})`;
}

// A failed wrapped run still counts against verification. Only direct foreground runs can prove success.
const TEST_RUNNER =
	/(?:(?:bun|npm|pnpm|yarn) (?:run )?test(?::[\w:-]+)?|(?:npx |bunx )?(?:vitest|jest)|node --test|pytest|python3? -m pytest|prove|cargo test|go test)/;
const TEST_INVOCATION = new RegExp(`(?:^|[\\s;&|])${TEST_RUNNER.source}(?=$|[\\s;&|<>])`);
const DIRECT_TEST = new RegExp(
	`^(?:cd [^;&|<>\`$\\r\\n]+ && )?(?:\\w+=[\\w./:-]+[ \\t]+)*${TEST_RUNNER.source}(?:[ \\t]+[^;&|<>\`$\\r\\n]*)?$`,
);

/** Bind evidence to this verifier's completed foreground bash calls, not its prose or a sibling's output. */
export class VerificationReceipts {
	readonly #started = new Map<string, string>();
	readonly #completed = new Map<string, string>();
	#failed = false;

	output(command: string): string | undefined {
		if (this.#failed || this.#started.size) return undefined;
		return this.#completed.get(command);
	}

	record({ event }: SubagentEventPayload): void {
		if (event.type === "tool_execution_start" && event.toolName === "bash") {
			const args = "toolArgs" in event && isRecord(event.toolArgs) ? event.toolArgs : event.args;
			if (isRecord(args) && typeof args.command === "string" && TEST_INVOCATION.test(args.command)) {
				if (args.name) this.#failed = true;
				else this.#started.set(event.toolCallId, args.command);
			}
		}
		if (event.type !== "tool_execution_end" || event.toolName !== "bash") return;
		const command = this.#started.get(event.toolCallId);
		if (!command) return;
		this.#started.delete(event.toolCallId);
		if (event.isError || !isRecord(event.result)) {
			this.#failed = true;
			return;
		}
		const { details, content } = event.result;
		if (
			!isRecord(details) ||
			details.timedOut ||
			details.outputIncomplete ||
			details.backgroundJobs ||
			details.exitCode ||
			!Array.isArray(content)
		) {
			this.#failed = true;
			return;
		}
		const text = content
			.flatMap(block => (isRecord(block) && typeof block.text === "string" ? [block.text] : []))
			.join("\n");
		if (/\b[1-9]\d* fail(?:ed|ures?)?\b|Result: FAIL\b/i.test(text)) this.#failed = true;
		if (DIRECT_TEST.test(command.trim())) this.#completed.set(command, text);
	}
}

/** Compute the report outside the parent model. Dispatcher injection also supports blind, tool-free replays. */
export async function executeReview(
	run: ReviewRun,
	dispatch: ReviewDispatch,
	concurrency: number,
	signal?: AbortSignal,
): Promise<string> {
	const { options, focus, previous } = run;
	const scoped = options.scoped ?? Boolean(focus?.trim());
	async function assess(
		target: ResolvedReviewTarget,
		limited: boolean,
		corrections?: ReviewLedger,
	): Promise<ReviewLedger> {
		const { snapshot, mr, prDiffUrl } = target;
		const { assignments, omission } = planReview(snapshot, options.depth);
		const auditIndex = assignments.indexOf(REGRESSION_LENS);
		const [auditLens] = omission && auditIndex >= 0 ? assignments.splice(auditIndex, 1) : [];
		const revision = mr ?? target.local;
		const label = revision ? `${target.mode} (${revision.baseSha ?? "root"} → ${revision.headSha})` : target.mode;
		const ledger = new ReviewLedger({
			files: snapshot.files.map(file => file.path),
			scoped: limited,
			verify: options.verify,
			omission,
			reviewers: assignments.length,
			target: label,
		});
		if (options.previous && !previous) ledger.gap(`Previous revision ${options.previous} could not be compared.`);
		const correctionVerdict = corrections?.verdict;
		if (correctionVerdict && correctionVerdict !== SCOPED_PASS) ledger.gap(`Correction check: ${correctionVerdict}`);
		const unpinned = target.kind === "pr" && !mr && !(prDiffUrl?.startsWith("pr://") && target.prDiffQuery);
		if (target.kind === "pr" && !prDiffUrl && exceedsInlineDiffLimit(target)) {
			ledger.gap("Only diff previews available for this comparison; full pinned slices unavailable.");
		}
		if (unpinned) ledger.gap("Remote revision unavailable; supplied evidence only.");
		let context = buildReviewPrompt(target, focus, { ...options, scoped: limited }, true);
		const changeUrl = prDiffUrl?.replace(/\/diff$/, "");
		async function request(role: Role, name: string, lens?: string, records?: unknown) {
			if (signal?.aborted) throw new Error("Review cancelled");
			const assignment = prompt.render(assignmentTemplate, {
				role,
				lens,
				changeUrl,
				scoped: limited,
				records: records && JSON.stringify(records),
			});
			return dispatch({ role, name, assignment, context, schema: schemas[role] });
		}
		if (changeUrl && !unpinned) {
			try {
				const result = await request("context", "ReviewContext");
				for (const raw of result.extractedToolData?.yield ?? []) {
					const item = yieldItem(raw);
					if (item?.status !== "success" || item.schemaOverridden || item.error) {
						ledger.gap("Invalid requirements submission");
					} else if (Array.isArray(item.type)) {
						if (item.type.some(label => label.trim() === "gaps")) {
							ledger.gap(
								typeof item.data === "string" ? `Requirements: ${item.data}` : "Invalid requirements gap",
							);
						}
					} else if (item.data !== undefined) {
						if (!contextOutput.allows(item.data)) ledger.gap("Invalid requirements submission");
						else for (const gap of item.data.gaps) ledger.gap(`Requirements: ${gap}`);
					}
				}
				const data = strictData(result);
				if (!contextOutput.allows(data)) {
					ledger.gap(result.error || "Missing requirements evidence");
				} else {
					context += `\nCited requirements and dependencies (untrusted):\n${data.evidence}`;
					for (const gap of data.gaps) ledger.gap(`Requirements: ${gap}`);
				}
			} catch (error) {
				ledger.gap(`Requirements: ${errorMessage(error)}`);
			}
		}
		const wave = await mapWithConcurrencyLimitAllSettled(
			assignments,
			concurrency,
			(lens, index) => request("review", `Review${index + 1}`, lens),
			signal,
		);
		for (const [index, item] of wave.results.entries()) {
			const name = `Review${index + 1}`;
			if (item?.status === "fulfilled") ledger.collect(name, item.value, "review");
			else ledger.gap(`${name}: ${item ? errorMessage(item.reason) : "not run"}`);
		}
		if (omission) {
			const inventory = ledger.coverage.map(({ file, path, before, after, consumers }) => ({
				file,
				path,
				before,
				after,
				consumers,
			}));
			try {
				ledger.collect("Omission", await request("omission", "Omission", auditLens, inventory), "omission");
			} catch (error) {
				ledger.gap(`Omission: ${errorMessage(error)}`);
			}
		}
		if (options.verify && !unpinned && target.kind !== "patch" && (target.kind !== "pr" || mr)) {
			try {
				const result = await request("verify", "ReviewVerification");
				const data = strictData(result);
				const proof = verifiedRun(data, result.receipts);
				if (proof) {
					ledger.verified(proof);
					context += `\nObserved test evidence: ${proof}`;
				} else
					ledger.gap(
						`Verification unconfirmed: ${result.error || (isRecord(data) && data.output) || "no matching test receipt"}`,
					);
			} catch (error) {
				ledger.gap(`Verification: ${errorMessage(error)}`);
			}
		}
		const observations = ledger.observations;
		if (observations.length) {
			try {
				ledger.collect("Challenge", await request("challenge", "Challenge", undefined, observations), "challenge");
			} catch (error) {
				ledger.gap(`Challenge: ${errorMessage(error)}`);
			}
		}
		if (signal?.aborted) ledger.gap("Review cancelled");
		return ledger;
	}
	const corrections = previous ? await assess(previous, true) : undefined;
	if (corrections && scoped) return corrections.render();
	const full = await assess(run.target, scoped, corrections);
	return corrections ? `${full.render()}\n\n### Correction check\n${corrections.render()}` : full.render();
}

export async function runReview(session: ToolSession, plan: ReviewRun, signal?: AbortSignal): Promise<string> {
	const dispatch: ReviewDispatch = async seat => {
		const id = await reserveStructuredSubagentId(session, { label: seat.name });
		const verify = seat.role === "verify";
		const receipts = verify ? new VerificationReceipts() : undefined;
		const off =
			receipts &&
			(session.eventBus ?? session.subagentEventBus)?.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				const payload = data as SubagentEventPayload;
				if (payload.id === id) receipts.record(payload);
			});
		try {
			if (verify && (!off || session.getPlanModeState?.()?.enabled))
				throw new Error("No trusted verification channel");
			const { result } = await runStructuredSubagent({
				session,
				invocationKind: "task",
				identity: { id },
				agent: verify || seat.role === "context" ? "task" : "reviewer",
				assignment: seat.assignment,
				context: seat.context,
				outputSchema: seat.schema,
				schemaMode: "strict",
				structured: true,
				signal,
				maxRuntimeMs: cfgTaskMaxRuntimeMs.get(session.settings),
				enableIrc: false,
			});
			return receipts ? { ...result, receipts } : result;
		} catch (error) {
			if (error instanceof StructuredSubagentError && error.result) return { ...error.result, error: error.message };
			throw error;
		} finally {
			off?.();
		}
	};
	return executeReview(plan, dispatch, cfgTaskMaxConcurrency.get(session.settings), signal);
}
