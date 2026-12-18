import { type } from "@oh-my-pi/omptype";
import { canonicalJson } from "@oh-my-pi/pi-agent-core";
import { isRecord } from "@oh-my-pi/pi-utils";
import type { SingleResult } from "../../../../task/task-details";
import { yieldItem } from "../../../../task/yield-sections";

const nonblank = type(/\S/);
const observation = type({
	"+": "reject",
	kind: "'finding' | 'risk' | 'gap'",
	priority: "0 | 1 | 2 | 3",
	summary: nonblank,
	evidence: nonblank,
});
const details = {
	before: "string",
	after: "string",
	consumers: "string",
	effects: "string",
	response: "string",
	recovery: "string",
	tests: "string",
} as const;
const detailFields = Object.keys(details) as (keyof typeof details)[];
// Keep one shape for constrained decoding; only examined paths require the entire contract locally.
const coverage = type({
	"+": "reject",
	file: nonblank,
	path: nonblank,
	status: "'examined' | 'excluded' | 'unresolved'",
	evidence: nonblank,
	...details,
}).narrow(row => row.status !== "examined" || detailFields.every(field => nonblank.allows(row[field])));
const decision = type({
	"+": "reject",
	id: nonblank,
	disposition: "'confirmed' | 'refuted' | 'duplicate' | 'unresolved' | 'deferred' | 'out-of-scope'",
	evidence: nonblank,
	unverifiedPremises: nonblank.array(),
	owner: "string",
	duplicateOf: "string",
});
const reviewOutput = type({ "+": "reject", observations: observation.array(), coverage: coverage.array() });
const challengeOutput = type({ "+": "reject", decisions: decision.array() });

/** Closed caller schemas. Incremental yields carry one item from the named array. */
export const reviewSchema = reviewOutput.toJsonSchema();
export const challengeSchema = challengeOutput.toJsonSchema();

interface ReviewPlan {
	files: string[];
	scoped: boolean;
	verify: boolean;
	omission: boolean;
	reviewers: number;
	target: string;
}

type Role = "review" | "omission" | "challenge";
export type ReviewSubmission = Pick<
	SingleResult,
	"exitCode" | "structuredOutput" | "error" | "aborted" | "truncated" | "extractedToolData"
>;
export const SCOPED_PASS = "Scoped verification passed";
export const INSUFFICIENT_EVIDENCE = "Insufficient evidence";
type Observation = typeof observation.infer & { id: string; seat: string };
type Coverage = typeof coverage.infer & { seat: string };
type Decision = typeof decision.infer & { seat: string };

const phrase = /\p{L}+\P{L}+\p{L}/u;

function hasReason(text: string, requireLocation: boolean, contract?: string): boolean {
	const reason = text.replace(
		/(?:^|\s)(?:[A-Za-z]:[\\/])?(?=[^:\s]*[\p{L}_./\\])[^:\s]+:[1-9]\d*\b(?:[:–-]\d+)?/gu,
		" ",
	);
	if (requireLocation && reason === text) return false;
	return phrase.test(reason) || (contract !== undefined && phrase.test(contract));
}

/** Reviewer output is evidence, not report structure. Keep each record on its own line. */
function line(text: string): string {
	return text
		.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ")
		.replaceAll("<", "&lt;")
		.trim();
}

/** The host owns IDs, completeness and the verdict. No subsequent model can rewrite the originals. */
export class ReviewLedger {
	readonly #plan: ReviewPlan;
	readonly #files: Set<string>;
	readonly #seats = new Map<string, Role>();
	readonly #observations = new Map<string, Observation>();
	readonly #coverage: Coverage[] = [];
	readonly #decisions = new Map<string, Decision | undefined>();
	readonly #checks = new Map<string, Set<string>>();
	readonly #gaps = new Set<string>();
	readonly #unsupported = new Map<string, string>();
	readonly #verification = new Set<string>();

	constructor(plan: ReviewPlan) {
		this.#plan = plan;
		this.#files = new Set(plan.files);
	}

	get observations(): readonly Observation[] {
		return [...this.#observations.values()];
	}

	get coverage(): readonly Coverage[] {
		return this.#coverage;
	}

	gap(reason: string): void {
		this.#gaps.add(reason.trim() || "Unspecified review gap");
	}

	verified(evidence: string): void {
		if (evidence.trim()) this.#verification.add(evidence.trim());
	}

	collect(seat: string, result: ReviewSubmission, role: Role): void {
		if (!seat.trim() || this.#seats.has(seat)) this.gap(`Invalid or repeated ${role} seat: ${seat}`);
		else this.#seats.set(seat, role);
		const output = result.structuredOutput;
		const error = result.error ?? output?.error;
		const failed = result.exitCode !== 0 || result.aborted || result.truncated || error !== undefined;
		const valid = output?.status === "valid" && output.source === "caller" && output.mode === "strict";
		if (failed || !valid) {
			const reason = result.aborted ? "aborted" : result.truncated ? "truncated" : `exit ${result.exitCode}`;
			this.gap(`${role} ${seat}: ${error || (failed ? reason : "missing or invalid strict output")}`);
			if (role === "challenge") return;
		}

		const initialCoverage = this.#coverage.length;
		const finalData = output?.data;
		const finals = new Set<string>();
		if (role === "challenge") {
			if (!challengeOutput.allows(finalData)) {
				this.gap(`${seat}: malformed challenge decisions`);
				return;
			}
			for (const row of finalData.decisions) {
				finals.add(canonicalJson(row));
				this.#decide({ ...row, seat });
			}
		}

		// A data-bearing terminal replaces previous sections in ordinary task assembly. Preserve
		// those originals first, coalescing only exact echoes from this same seat.
		const seen = new Set<string>();
		const record = (label: string, row: unknown) => {
			if (role === "challenge") {
				if (label !== "decisions" || !decision.allows(row)) {
					this.gap(`${seat}: malformed incremental decision`);
				} else if (seen.has(row.id) || !finals.has(canonicalJson(row))) {
					this.#decide({ ...row, seat }, true);
				} else seen.add(row.id);
			} else if (label === "observations" && observation.allows(row)) {
				const key = canonicalJson(row);
				if (seen.has(key)) return;
				seen.add(key);
				const id = `O${this.#observations.size + 1}`;
				this.#observations.set(id, { ...row, id, seat });
			} else if (label === "coverage" && coverage.allows(row)) {
				const key = canonicalJson(row);
				if (seen.has(key)) return;
				seen.add(key);
				if (!this.#files.has(row.file)) return this.gap(`${seat}: unexpected coverage file ${row.file}`);
				if (row.status === "examined" && !hasReason(row.evidence, true, row.after)) {
					return this.gap(`${seat}: ${row.file} — ${row.path} needs file:line and rationale`);
				}
				if (row.status === "excluded" && !hasReason(row.evidence, false)) {
					return this.gap(`${seat}: unjustified exclusion ${row.file} — ${row.path}`);
				}
				if (row.status === "unresolved")
					this.gap(`${seat}: unresolved path ${row.file} — ${row.path}: ${row.evidence}`);
				this.#coverage.push({ ...row, seat });
			} else this.gap(`${seat}: malformed ${label} record`);
		};
		const report = (data: unknown) => {
			if (role === "challenge") {
				if (!challengeOutput.allows(data)) {
					this.gap(`${seat}: malformed terminal challenge decisions`);
					return;
				}
				seen.clear();
				for (const row of data.decisions) record("decisions", row);
				seen.clear();
				return;
			}
			if (!reviewOutput.allows(data)) this.gap(`${seat}: malformed review output`);
			if (!isRecord(data)) return;
			for (const label of ["observations", "coverage"]) {
				const rows = data[label];
				if (Array.isArray(rows)) for (const row of rows) record(label, row);
			}
		};
		for (const raw of result.extractedToolData?.yield ?? []) {
			const item = yieldItem(raw);
			if (item?.status !== "success" || item.schemaOverridden || item.error) {
				this.gap(`${seat}: aborted or invalid yield`);
				continue;
			}
			if (Array.isArray(item.type)) {
				for (const label of item.type) record(label.trim(), item.data);
			} else if (item.data !== undefined) report(item.data);
		}
		if (role !== "challenge") {
			report(finalData);
			if (this.#coverage.length === initialCoverage) this.gap(`${role} ${seat}: no path coverage`);
		}
	}

	#conflict(row: Decision): void {
		const other = this.#decisions.get(row.id);
		const prior = other ? `; ${other.seat} ${other.disposition}: ${other.evidence}` : "";
		this.gap(`${row.id}: duplicate or superseded decision — ${row.seat} ${row.disposition}: ${row.evidence}${prior}`);
		this.#decisions.set(row.id, undefined);
	}

	#decide(row: Decision, conflict = false): void {
		const { id, seat, disposition, evidence, owner, duplicateOf } = row;
		const anchored = disposition !== "unresolved" && disposition !== "deferred";
		if (!this.#observations.has(id)) return this.gap(`${seat}: unknown observation ${id} (${disposition})`);
		// Keep missing proof even if this ruling conflicts or cannot be accepted.
		for (const premise of row.unverifiedPremises) {
			const check = line(premise);
			let ids = this.#checks.get(check);
			if (!ids) this.#checks.set(check, (ids = new Set()));
			ids.add(id);
		}
		if (conflict || this.#decisions.has(id)) this.#conflict(row);
		else if (row.unverifiedPremises.length && anchored && disposition !== "duplicate") {
			// It cannot settle the observation, but its evidence and open checks stay on record.
			this.#unsupported.set(id, disposition);
			this.#decisions.set(id, { ...row, disposition: "unresolved" });
		} else if (!hasReason(evidence, anchored)) this.gap(`${seat}: ${id} lacks evidence for ${disposition}`);
		else if (disposition === "deferred" && !owner.trim()) this.gap(`${seat}: ${id} deferred without an owner`);
		else if ((disposition === "duplicate") !== Boolean(duplicateOf))
			this.gap(`${seat}: invalid duplicate link for ${id}`);
		else {
			if (!anchored && !row.unverifiedPremises.some(check => phrase.test(check))) {
				this.gap(`${id}: ${disposition} needs a specific check`);
			}
			this.#decisions.set(id, row);
		}
	}

	#survivor(row: Observation, duplicateOf: string): Observation | undefined {
		const survivor = this.#observations.get(duplicateOf);
		const target = this.#decisions.get(duplicateOf);
		if (!survivor || !target || target.disposition === "duplicate" || survivor.priority > row.priority) return;
		if (row.kind !== "finding" && survivor.kind === "finding" && survivor.priority > 1) return;
		return survivor;
	}

	#assessment(): { verdict: string; gaps: Set<string> } {
		const gaps = new Set(this.#gaps);
		const roles = [...this.#seats.values()];
		const reviewers = roles.filter(role => role === "review").length;
		if (!reviewers || reviewers !== this.#plan.reviewers)
			gaps.add(`Reviewer seats: ${reviewers}/${this.#plan.reviewers}`);
		if (this.#plan.omission && !roles.includes("omission")) gaps.add("Missing omission review");
		if (this.#plan.verify && !this.#verification.size) gaps.add("Required verification unavailable");
		const covered = new Set(this.#coverage.map(row => row.file));
		for (const file of this.#files) if (!covered.has(file)) gaps.add(`Missing path coverage: ${file}`);
		if (!this.#coverage.some(row => row.status === "examined")) gaps.add("No changed path examined");

		let blocking = false;
		for (const row of this.#observations.values()) {
			const { id, kind, priority } = row;
			const ruling = this.#decisions.get(id);
			const material = kind !== "finding" || priority <= 1;
			const unsupported = this.#unsupported.get(id);
			if (!ruling) gaps.add(`${id}: missing valid decision`);
			else if (unsupported) gaps.add(`${id}: unsupported ${unsupported}`);
			else if (ruling.disposition === "duplicate") {
				if (!this.#survivor(row, ruling.duplicateOf)) {
					gaps.add(`${id}: no surviving equivalent for duplicate of ${ruling.duplicateOf}`);
				} else if (ruling.unverifiedPremises.length) {
					gaps.add(`${id}: duplicate of ${ruling.duplicateOf} has unverified premises`);
				}
			} else if (ruling.disposition === "confirmed") {
				if (kind !== "finding") gaps.add(`${id}: confirmed ${kind}`);
				else if (priority <= 1) blocking = true;
			} else if (
				material &&
				ruling.disposition !== "refuted" &&
				!(ruling.disposition === "out-of-scope" && this.#plan.scoped)
			) {
				gaps.add(`${id}: material ${kind} ${ruling.disposition}`);
			}
		}
		const pass = this.#plan.scoped ? SCOPED_PASS : "Approve";
		return { verdict: blocking ? "Changes requested" : gaps.size ? INSUFFICIENT_EVIDENCE : pass, gaps };
	}

	get verdict(): string {
		return this.#assessment().verdict;
	}

	render(compact = false): string {
		const { verdict, gaps } = this.#assessment();
		const seats = [...this.#seats].map(([seat, role]) => `${role}: ${seat}`);
		const verification = this.#verification.size
			? [...this.#verification].join("; ")
			: this.#plan.verify
				? "missing"
				: "not requested";
		const lines = [
			`## ${verdict}`,
			"",
			`Target: ${line(this.#plan.target)} (${this.#plan.scoped ? "scoped" : "whole change"})`,
			`Seats: ${line(seats.join("; ")) || "none"}`,
			`Verification: ${line(verification)}`,
		];
		if (gaps.size) {
			lines.push("", "### Material gaps");
			for (const gap of gaps) lines.push(`- ${line(gap)}`);
		}
		if (this.#checks.size) {
			lines.push("", "### Evidence needed");
			for (const [check, ids] of this.#checks) lines.push(`- ${[...ids].join(", ")}: ${check}`);
		}
		lines.push("", "### Observations");
		if (!this.#observations.size) lines.push("No observations recorded.");
		let refuted = 0;
		let duplicates = 0;
		for (const row of [...this.#observations.values()].sort((a, b) => a.priority - b.priority)) {
			const ruling = this.#decisions.get(row.id);
			const original = ruling?.disposition === "duplicate" ? this.#survivor(row, ruling.duplicateOf) : undefined;
			if (compact && ruling?.disposition === "refuted") {
				refuted++;
				continue;
			}
			if (compact && original && !ruling?.unverifiedPremises.length && !this.#unsupported.has(original.id)) {
				duplicates++;
				continue;
			}
			const disposition = ruling?.disposition ?? "unresolved";
			const link = ruling?.duplicateOf ? ` of ${ruling.duplicateOf}` : "";
			const title = !compact && original?.summary === row.summary ? "" : ` — ${row.summary}`;
			lines.push(`- ${line(`${row.id} [P${row.priority} ${row.kind}, ${row.seat}] ${disposition}${link}${title}`)}`);
			if (compact || original?.evidence !== row.evidence) lines.push(`  - Evidence: ${line(row.evidence)}`);
			if (ruling) {
				const owner = ruling.owner ? `; owner: ${ruling.owner}` : "";
				lines.push(`  - ${line(`${ruling.seat}: ${ruling.evidence}${owner}`)}`);
			}
		}
		if (compact) {
			if (refuted || duplicates) lines.push(`Refuted: ${refuted}; duplicates: ${duplicates}.`);
			const counts = { examined: 0, excluded: 0, unresolved: 0 };
			for (const row of this.#coverage) counts[row.status]++;
			lines.push(
				"",
				`Path records: ${counts.examined} examined, ${counts.excluded} excluded, ${counts.unresolved} unresolved.`,
			);
			return lines.join("\n");
		}
		lines.push("", "### Path coverage");
		const paths = new Map<string, string[]>();
		for (const row of this.#coverage) {
			let text = `${row.file} — ${row.path} (${row.status}): ${row.evidence}`;
			for (const field of detailFields) {
				if (row[field]) text += `; ${field}: ${row[field]}`;
			}
			const sources = paths.get(text);
			if (sources) sources.push(row.seat);
			else paths.set(text, [row.seat]);
		}
		for (const [text, sources] of paths) lines.push(`- ${line(`[${sources.join(", ")}] ${text}`)}`);
		return lines.join("\n");
	}
}
