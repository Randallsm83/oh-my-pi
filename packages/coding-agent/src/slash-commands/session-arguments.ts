import { getOAuthProviders } from "@oh-my-pi/pi-ai/oauth";
import { type ArgumentCompleter, completeChoices } from "./argument-completion";
import { findTaskFuzzy } from "./helpers/todo";

const oauthProviders: ArgumentCompleter = input => {
	if (input.args.length || input.after.length) return null;
	return completeChoices(
		input,
		getOAuthProviders().map(({ id, name }) => ({ value: id, label: id, description: name })),
	);
};

export const sessionArguments: Record<string, ArgumentCompleter> = {
	jobs: input => {
		if (input.args.length !== 1 || input.args[0]?.toLowerCase() !== "kill" || input.after.length) return null;
		const snapshot = input.runtime?.ctx.session.getAsyncJobSnapshot({ recentLimit: 0 });
		const targets = ["all"];
		for (const job of snapshot?.running ?? []) targets.push(job.id);
		return completeChoices(input, targets);
	},
	schedule: input => {
		if (input.args.length !== 1 || input.args[0]?.toLowerCase() !== "cancel" || input.after.length) return null;
		const hash = input.word.startsWith("#") ? "#" : "";
		const targets = ["all"];
		for (const prompt of input.runtime?.ctx.session.scheduledPrompts?.prompts ?? [])
			targets.push(`${hash}${prompt.id}`);
		return completeChoices(input, targets);
	},
	todo: input => {
		const match = /^\s*(append|start|done|drop|rm)\s+/i.exec(input.prefix);
		const phases = input.runtime?.ctx.todoPhases;
		if (!match || !phases?.length) return null;
		const before = match[0];
		const verb = match[1]!.toLowerCase();
		const word = input.prefix.slice(before.length);
		if (verb === "append") {
			// Only append tokenizes the phase separately from the following task text.
			const prefix = word.toLowerCase();
			const choices = [];
			for (const { name } of phases) {
				const value = /[\s"\\]/.test(name) ? JSON.stringify(name) : name;
				if (name.toLowerCase().startsWith(prefix) || value.toLowerCase().startsWith(prefix)) {
					choices.push({ value, label: name });
				}
			}
			return completeChoices({ ...input, before, word: "" }, choices);
		}
		const targets: string[] = [];
		const prefix = word.toLowerCase();
		for (const phase of phases) {
			// The controller resolves tasks before phases, even for an exact phase name.
			if (verb !== "start" && phase.name.toLowerCase().startsWith(prefix) && !findTaskFuzzy(phases, phase.name)) {
				targets.push(phase.name);
			}
			for (const task of phase.tasks) targets.push(task.content);
		}
		return completeChoices({ ...input, before, word }, targets);
	},
	force: input => {
		if (input.args.length || !input.runtime) return null;
		return completeChoices(input, input.runtime.ctx.session.getActiveToolNames());
	},
	login: input => (input.runtime?.ctx.oauthManualInput?.hasPending() ? null : oauthProviders(input)),
	logout: oauthProviders,
};
