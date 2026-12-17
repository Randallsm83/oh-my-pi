import { logger } from "@oh-my-pi/pi-utils";
import { LRUCache } from "@oh-my-pi/pi-utils/lru";
import type { AutocompleteItem } from "../autocomplete/autocomplete";
import { parseCommandArgs } from "../utils/command-args";
import type { SubcommandDef, TuiSlashCommandRuntime } from "./types";

export interface ArgumentInput {
	prefix: string;
	suffix: string;
	before: string;
	word: string;
	args: string[];
	after: string[];
	runtime?: TuiSlashCommandRuntime;
	subcommands?: readonly SubcommandDef[];
}

export type ArgumentCompleter = (
	input: ArgumentInput,
) => AutocompleteItem[] | null | Promise<AutocompleteItem[] | null>;

// Share in-flight directory reads across keystrokes, not across projects.
const listings = new LRUCache<string, Promise<AutocompleteItem[]>>({ max: 3, ttl: 2000 });

export function listArgumentChoices(key: string, load: () => Promise<AutocompleteItem[]>): Promise<AutocompleteItem[]> {
	const cached = listings.get(key);
	if (cached) return cached;
	const rows = load().catch(error => {
		logger.debug("Slash argument listing unavailable", { error: String(error) });
		return [];
	});
	listings.set(key, rows);
	return rows;
}

/** The editor replaces the entire prefix, but never the text after the caret. */
export function argumentInput(prefix: string, suffix = "", runtime?: TuiSlashCommandRuntime): ArgumentInput {
	const start = Math.max(prefix.lastIndexOf(" "), prefix.lastIndexOf("\t")) + 1;
	const before = prefix.slice(0, start);
	return {
		prefix,
		suffix,
		before,
		word: prefix.slice(start),
		args: parseCommandArgs(before),
		after: parseCommandArgs(suffix),
		runtime,
	};
}

export function completeChoices(
	{ before, word, suffix }: ArgumentInput,
	choices: readonly (string | AutocompleteItem)[],
): AutocompleteItem[] | null {
	if (word && /^\S/.test(suffix)) return null;
	const prefix = word.toLowerCase();
	const space = /^\s/.test(suffix) ? "" : " ";
	const matches: AutocompleteItem[] = [];
	for (const choice of choices) {
		const value = typeof choice === "string" ? choice : choice.value;
		if (prefix && !value.toLowerCase().startsWith(prefix)) continue;
		matches.push({
			requireSelectionOnEnter: true,
			...(typeof choice === "string" ? { label: value } : choice),
			value: before + value + space,
		});
	}
	return matches.length ? matches : null;
}

/** true: switch, string: free operand, array: finite operand. Never suggest a free operand. */
export function completeOptions(
	input: ArgumentInput,
	flags: Readonly<Record<string, true | string | readonly string[]>>,
	exclusive: readonly (readonly string[])[] = [],
	repeatable: readonly string[] = [],
): AutocompleteItem[] | null {
	const { args, after, word } = input;
	if (args.includes("--")) return null;
	const previous = args.at(-1);
	if (previous && Object.hasOwn(flags, previous)) {
		const operand = flags[previous];
		if (operand !== true) return typeof operand === "string" ? null : completeChoices(input, operand);
	}
	if (word && !word.startsWith("-")) return null;
	const used = new Set<string>();
	for (const tokens of [args, after]) {
		for (const token of tokens) {
			if (token.startsWith("-")) used.add(token.split("=", 1)[0]);
			if (token === "--") break;
		}
	}
	const choices: AutocompleteItem[] = [];
	for (const [flag, operand] of Object.entries(flags)) {
		if (used.has(flag) && !repeatable.includes(flag)) continue;
		if (exclusive.some(group => group.includes(flag) && group.some(other => used.has(other)))) continue;
		const description = operand === true ? undefined : typeof operand === "string" ? operand : operand.join(" | ");
		choices.push({ label: flag, value: flag, description });
	}
	return completeChoices(input, choices);
}

/** Remove defaults to the project. Qualify user-only names unless a scope follows the caret. */
export function completeScopedNames(
	input: ArgumentInput,
	projectNames: readonly string[],
	userNames: readonly string[],
	requireSelectionOnEnter = true,
): AutocompleteItem[] | null {
	const index = input.after.indexOf("--scope");
	const scope = index === -1 ? undefined : input.after[index + 1];
	const project = new Set(scope === "user" ? [] : projectNames);
	const names = new Set([...project, ...(scope === "project" ? [] : userNames)]);
	const choices = [...names].map(name => ({
		requireSelectionOnEnter,
		...(project.has(name) || index !== -1
			? { value: name, label: name }
			: { value: `${name} --scope user`, label: `${name} (user)` }),
	}));
	choices.sort((a, b) => a.label.localeCompare(b.label, undefined, { sensitivity: "base" }));
	return completeChoices(input, choices);
}
