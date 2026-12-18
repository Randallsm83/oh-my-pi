import { type } from "@oh-my-pi/omptype";
import { errorMessage, isRecord, logger, prompt, spillUrl, withTimeout } from "@oh-my-pi/pi-utils";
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
	signal: AbortSignal;
	maxRuntimeMs: number;
	onProgress: (data: Submission["extractedToolData"], retry?: { startedAtMs: number; delayMs: number }) => void;
}
type SeatResult = Submission & { receipts?: VerificationReceipts };
export type ReviewDispatch = (seat: ReviewSeat) => Promise<SeatResult>;

interface ReviewLimits {
	deadline?: number;
	maxRuntimeMs?: number;
	save?: (text: string) => Promise<string>;
}

export const REVIEW_TIMEOUT_MS = 300_000;
const REVIEW_SEAT_MS = 135_000;
const RETRY_HEADROOM_MS = 15_000;
const SEAT_MS: Record<Role, number> = {
	context: 30_000,
	review: REVIEW_SEAT_MS,
	omission: REVIEW_SEAT_MS,
	verify: 60_000,
	challenge: 90_000,
};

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
	limits: ReviewLimits = {},
): Promise<string> {
	const { options, focus, previous } = run;
	const scoped = options.scoped ?? Boolean(focus?.trim());
	const start = Date.now();
	const deadline = Math.min(start + REVIEW_TIMEOUT_MS, limits.deadline ?? Infinity);
	async function assess(
		target: ResolvedReviewTarget,
		limited: boolean,
		passDeadline: number,
		corrections?: ReviewLedger,
	): Promise<ReviewLedger> {
		const { snapshot, mr, prDiffUrl } = target;
		const { assignments, omission, shardEnds = [] } = planReview(snapshot, options.depth);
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
		const verify = options.verify && !unpinned && target.kind !== "patch" && (target.kind !== "pr" || mr);
		const singleWave = concurrency <= 0 || concurrency >= assignments.length + Number(omission);
		const retryDeadline = passDeadline - SEAT_MS.challenge - (verify ? SEAT_MS.verify : 0);
		async function request(
			role: Role,
			name: string,
			lens?: string,
			records?: unknown,
			files?: number[],
		): Promise<SeatResult> {
			if (signal?.aborted) throw new Error("Review cancelled");
			const now = Date.now();
			const remaining = passDeadline - now;
			if (remaining <= 0) throw new Error("Review deadline reached");
			// Give the worker a hard stop that can accommodate backoff, but only the host grants retry time.
			const canBorrow = singleWave && (role === "review" || role === "omission");
			const maxRuntimeMs = Math.min(
				remaining,
				canBorrow ? Math.max(SEAT_MS[role], retryDeadline - now) : SEAT_MS[role],
				limits.maxRuntimeMs && limits.maxRuntimeMs > 0 ? limits.maxRuntimeMs : Infinity,
			);
			let expiresAt = now + Math.min(maxRuntimeMs, SEAT_MS[role]);
			let lastRetryAt = -1;
			const assignment = prompt.render(assignmentTemplate, {
				role,
				lens,
				files: files?.join(", "),
				seconds: Math.ceil((expiresAt - now) / 1000),
				local: target.kind !== "pr" && target.kind !== "patch",
				changeUrl,
				scoped: limited,
				records: records && JSON.stringify(records),
			});
			const controller = new AbortController();
			const seatSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
			let extractedToolData: Submission["extractedToolData"];
			const timeout = new Error(expiresAt === passDeadline ? "Review deadline reached" : `${name} timed out`);
			try {
				const work = dispatch({
					role,
					name,
					assignment,
					context,
					schema: schemas[role],
					signal: seatSignal,
					maxRuntimeMs,
					onProgress: (data, retry) => {
						if (data?.yield) extractedToolData = data;
						// A retry snapshot can appear in many progress updates. Credit its delay only once.
						if (
							canBorrow &&
							retry &&
							retry.startedAtMs > lastRetryAt &&
							retry.delayMs > 0 &&
							Date.now() < expiresAt
						) {
							// Leave room to resume once, never more than the wait or the remaining discovery budget.
							const headroom = lastRetryAt < 0 ? Math.min(retry.delayMs, RETRY_HEADROOM_MS) : 0;
							lastRetryAt = retry.startedAtMs;
							expiresAt = Math.min(now + maxRuntimeMs, expiresAt + retry.delayMs + headroom);
						}
					},
				});
				// Include admission and teardown, even if a provider never acknowledges abort.
				let result: SeatResult;
				for (;;) {
					const until = expiresAt;
					try {
						result = await withTimeout(work, Math.max(0, until - Date.now()), timeout, signal);
						break;
					} catch (error) {
						// Keep waiting on the same dispatch only if a retry moved its deadline.
						if (error !== timeout || until === expiresAt || Date.now() >= expiresAt) throw error;
					}
				}
				const submission =
					extractedToolData && !result.extractedToolData?.yield ? { ...result, extractedToolData } : result;
				if (Date.now() < expiresAt) return submission;
				return { ...submission, exitCode: 1, error: timeout.message };
			} catch (error) {
				controller.abort(error);
				return { exitCode: 1, truncated: false, error: errorMessage(error), extractedToolData };
			}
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
		type Inspection = { role: "review" | "omission"; name: string; lens: string | undefined; files: number[] };
		const seats = assignments.map((lens, index): Inspection => ({
			role: "review",
			name: `Review${index + 1}`,
			lens,
			files: [],
		}));
		let shard = 0;
		for (const [index, file] of snapshot.files.entries()) {
			if (shard < shardEnds.length - 1 && file.diffIndex > shardEnds[shard]!) shard++;
			const owner = shardEnds.length ? seats.length - shardEnds.length + shard : index % seats.length;
			seats[owner]!.files.push(file.diffIndex);
		}
		if (omission) seats.splice(1, 0, { role: "omission", name: "Omission", lens: auditLens, files: [] });
		const wave = await mapWithConcurrencyLimitAllSettled(
			seats,
			concurrency,
			({ role, name, lens, files }) => request(role, name, lens, undefined, files),
			signal,
		);
		for (const [index, item] of wave.results.entries()) {
			const { name, role } = seats[index]!;
			if (item?.status === "fulfilled") ledger.collect(name, item.value, role);
			else ledger.gap(`${name}: ${item ? errorMessage(item.reason) : "not run"}`);
		}
		if (verify) {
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
				const unresolvedPaths = ledger.coverage
					.filter(row => row.status === "unresolved")
					.map(({ file, path, evidence }) => ({ file, path, evidence }));
				const result = await request("challenge", "Challenge", undefined, { observations, unresolvedPaths });
				ledger.collect("Challenge", result, "challenge");
			} catch (error) {
				ledger.gap(`Challenge: ${errorMessage(error)}`);
			}
		}
		if (signal?.aborted) ledger.gap("Review cancelled");
		return ledger;
	}
	const correctionDeadline = scoped ? deadline : start + Math.floor((deadline - start) / 3);
	const corrections = previous ? await assess(previous, true, correctionDeadline) : undefined;
	const full = corrections && scoped ? corrections : await assess(run.target, scoped, deadline, corrections);
	function render(compact: boolean): string {
		let report = full.render(compact);
		if (options.evidence?.length) {
			report += `\n\n### Supplied dependency sources\n${options.evidence.map(row => `- \`${row.citation}\``).join("\n")}`;
		}
		return corrections && corrections !== full
			? `${report}\n\n### Correction check\n${corrections.render(compact)}`
			: report;
	}
	const evidence = render(false);
	if (!limits.save || signal?.aborted) return evidence;
	try {
		const id = await withTimeout(
			limits.save(evidence),
			Math.max(100, Math.min(2_000, deadline - Date.now())),
			"Ledger save timed out",
			signal,
		);
		return `${render(true)}\n\nFull review evidence: ${spillUrl(id)}`;
	} catch (error) {
		logger.warn("Review evidence could not be saved; showing full report", { error: errorMessage(error) });
		return evidence;
	}
}

export async function runReview(
	session: ToolSession,
	plan: ReviewRun,
	signal?: AbortSignal,
	deadline?: number,
): Promise<string> {
	const dispatch: ReviewDispatch = async seat => {
		const id = await reserveStructuredSubagentId(session, { label: seat.name });
		seat.signal.throwIfAborted();
		const verify = seat.role === "verify";
		const discovery = seat.role === "review" || seat.role === "omission";
		const receipts = verify ? new VerificationReceipts() : undefined;
		const off =
			receipts &&
			(session.eventBus ?? session.subagentEventBus)?.on(TASK_SUBAGENT_EVENT_CHANNEL, data => {
				const payload = data as SubagentEventPayload;
				if (payload.id === id) receipts.record(payload);
			});
		if (off) seat.signal.addEventListener("abort", off, { once: true });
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
				signal: seat.signal,
				onProgress: progress => seat.onProgress(progress.extractedToolData, progress.retryState),
				maxRuntimeMs: seat.maxRuntimeMs,
				checkpointByRequest: discovery ? 3 : undefined,
				softRequestCeiling: plan.options.depth === "deep" ? 8 : discovery ? 5 : 4,
				effort: plan.options.depth === "deep" ? undefined : "med",
				enableIrc: false,
			});
			return receipts ? { ...result, receipts } : result;
		} catch (error) {
			if (error instanceof StructuredSubagentError && error.result) return { ...error.result, error: error.message };
			throw error;
		} finally {
			if (off && !seat.signal.aborted) {
				seat.signal.removeEventListener("abort", off);
				off();
			}
		}
	};
	const artifacts = session.getArtifactManager?.();
	return executeReview(plan, dispatch, cfgTaskMaxConcurrency.get(session.settings), signal, {
		deadline: deadline === undefined ? undefined : deadline - 250,
		maxRuntimeMs: cfgTaskMaxRuntimeMs.get(session.settings),
		save: artifacts?.sessionDir ? text => artifacts.save(text) : undefined,
	});
}
