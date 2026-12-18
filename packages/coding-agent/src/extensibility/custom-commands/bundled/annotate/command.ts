import type { CustomCommand, CustomCommandAPI, CustomCommandContext } from "../../types";
import { ReviewCommand } from "../review";
import type * as Runtime from "./index";

/** Admission and execution must recognize the same raw command, including multiline input. */
export const ANNOTATE_CODE_REVIEW = /^\s*code-review(?:\s+|$)/;

/** Metadata advertised at startup; the annotation UI loads on completion or execution. */
export class AnnotateCommand implements CustomCommand {
	readonly name = "annotate";
	readonly description = "Annotate a diff or text from a file, prompt, latest reply, or session";
	#runtime: Runtime.AnnotationRuntime | undefined;
	#review: ReviewCommand | undefined;

	constructor(private readonly api: CustomCommandAPI) {}

	/** Complete review flags without treating the review target or focus as an annotation file. */
	async getArgumentCompletions(argumentPrefix: string, cwd: string, argumentSuffix?: string) {
		const mode = argumentPrefix.match(ANNOTATE_CODE_REVIEW)?.[0];
		if (mode && /\s$/.test(mode)) {
			this.#review ??= new ReviewCommand(this.api);
			const items = await this.#review.getArgumentCompletions(
				argumentPrefix.slice(mode.length),
				cwd,
				argumentSuffix,
			);
			return items?.map(item => ({ ...item, value: mode + item.value, requireSelectionOnEnter: true })) ?? null;
		}
		return this.#load().getArgumentCompletions(argumentPrefix, cwd);
	}

	/** Run annotation against the current session using the original argument text. */
	async execute(args: string[], ctx: CustomCommandContext, rawArgs?: string): Promise<string | undefined> {
		return this.#load().execute(args, ctx, rawArgs);
	}

	#load(): Runtime.AnnotationRuntime {
		if (!this.#runtime) {
			// A literal, lazy Bun require also keeps this command available in compiled builds.
			const { AnnotationRuntime }: typeof Runtime = require("./index");
			this.#runtime = new AnnotationRuntime(this.api);
		}
		return this.#runtime;
	}
}
