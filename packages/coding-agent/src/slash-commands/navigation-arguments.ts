import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { getProjectDir, logger, sanitizeText } from "@oh-my-pi/pi-utils";
import type { AutocompleteItem } from "../autocomplete/autocomplete";
import { getModelPresetNames } from "../config/model-presets";
import { formatModelStringWithRouting } from "../config/model-resolver";
import { listGitTags } from "../internal-urls/git-protocol";
import type { AgentSession } from "../session/agent-session";
import { modelMentionSelector, modelMentionToken } from "../session/model-mention-syntax";
import { listSessionTitles } from "../session/session-index";
import { parseSessionFileName } from "../session/session-listing";
import {
	type ArgumentCompleter,
	type ArgumentInput,
	completeChoices,
	listArgumentChoices,
} from "./argument-completion";
import { buildModelRoleCompletions } from "./builtin-completions";

async function revisions(repo: VcsGitRepo): Promise<AutocompleteItem[]> {
	const [branches, tags, commits] = await Promise.all([
		repo.listBranches(false).catch(() => []),
		listGitTags(repo),
		repo.logOnelines(20).catch(() => []),
	]);
	const rows: AutocompleteItem[] = [{ value: "HEAD", label: "HEAD" }];
	const seen = new Set(["HEAD"]);
	for (const [kind, names] of [
		["branch", branches],
		["tag", tags],
	] as const) {
		for (const value of names) {
			if (seen.has(value)) continue;
			seen.add(value);
			rows.push({ value, label: sanitizeText(value), description: kind });
		}
	}
	for (const line of commits) {
		const space = line.indexOf(" ");
		const value = space < 0 ? line : line.slice(0, space);
		if (!value || seen.has(value)) continue;
		rows.push({ value, label: value, description: space < 0 ? "commit" : sanitizeText(line.slice(space + 1)) });
	}
	return rows;
}

async function projectSessions(dir: string): Promise<AutocompleteItem[]> {
	// Generated names also cover untitled sessions. The picker would start a background transcript scan.
	const files = await Array.fromAsync(new Bun.Glob("*.jsonl").scan({ cwd: dir, followSymlinks: true }));
	const titles = listSessionTitles();
	const rows: AutocompleteItem[] = [];
	const seen = new Set<string>();
	for (const file of files.sort().reverse()) {
		const id = parseSessionFileName(file)?.id;
		if (!id || !/^[\w-]+$/.test(id) || seen.has(id)) continue;
		seen.add(id);
		const title = titles.get(id);
		rows.push({ value: id, label: id, description: title && sanitizeText(title) });
	}
	return rows;
}

async function sessionTargets(input: ArgumentInput, sources: readonly string[] = []) {
	if (input.args.length || input.after.length) return null;
	if (input.word.startsWith("@")) return completeChoices(input, sources);
	const dir = input.runtime?.ctx.sessionManager.getSessionDir();
	if (!dir) return completeChoices(input, sources);
	const sessions = await listArgumentChoices(`sessions:${dir}`, () => projectSessions(dir));
	return completeChoices(input, !input.word && sources.length ? [...sources, ...sessions] : sessions);
}

function prewalkModels({ scopedModels, modelRegistry }: AgentSession) {
	if (scopedModels.length) return scopedModels.map(entry => entry.model);
	try {
		return modelRegistry.getAvailable();
	} catch (error) {
		logger.debug("Prewalk model catalog unavailable", { error: String(error) });
		return [];
	}
}

export const navigationArguments: Record<string, ArgumentCompleter> = {
	git: async input => {
		if (input.args.length || input.after.length) return null;
		try {
			const repo = vcs.git(getProjectDir());
			if (!repo) return null;
			const info = repo.info();
			return completeChoices(input, await listArgumentChoices(`git:${info.repoRoot}`, () => revisions(repo)));
		} catch (error) {
			if (!vcs.isVcsError(error)) throw error;
			return null;
		}
	},
	pin: sessionTargets,
	unpin: sessionTargets,
	resume: input => sessionTargets(input, ["@claude", "@codex", "@agy"]),
	modelpreset: input => {
		const { args, after, runtime } = input;
		if (!runtime || args.length !== 1 || after.length || (args[0] !== "switch" && args[0] !== "delete")) return null;
		return completeChoices(input, getModelPresetNames(runtime.ctx.settings));
	},
	prewalk: input => {
		const { args, after, word, runtime } = input;
		if (!runtime || (word && /^\S/.test(input.suffix))) return null;
		const restart = args[0]?.toLowerCase() === "restart";
		if (args.length + after.length > (restart ? 2 : 0)) return null;
		const rows: AutocompleteItem[] = [];
		if (!word || word.startsWith("@")) {
			for (const role of buildModelRoleCompletions(runtime)(word || "@") ?? []) {
				rows.push({ ...role, value: role.value.trimEnd() });
			}
		}
		if (!word.startsWith("@")) {
			const prefix = modelMentionSelector(word).toLowerCase();
			for (const model of prewalkModels(runtime.ctx.session)) {
				const selector = formatModelStringWithRouting(model);
				if (!selector.toLowerCase().startsWith(prefix) && !model.id.toLowerCase().startsWith(prefix)) continue;
				const value = word.startsWith("^") ? modelMentionToken(selector) : selector;
				rows.push({ value, label: selector, description: model.name });
			}
		}
		return completeChoices({ ...input, word: "" }, rows);
	},
};
