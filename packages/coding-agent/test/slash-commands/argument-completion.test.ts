import { expect, test } from "bun:test";
import { PromptActionAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/prompt-actions";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import {
	BUILTIN_SLASH_COMMANDS,
	buildTuiBuiltinSlashCommands,
} from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { createRoot } from "@oh-my-pi/pi-tui";
import { Composer } from "../../src/ui/composer";
import { typeKeys } from "../helpers/tcodingagen30-composer";
import { settle } from "../ui/composer/harness";

const provider = new PromptActionAutocompleteProvider([...BUILTIN_SLASH_COMMANDS], process.cwd(), []);

test.each([
	"fast",
	"ultrafast",
	"slow",
	"computer",
	"cleanse",
	"loop",
	"handoff",
	"stats",
	"export",
	"copy",
	"open",
	"resume",
])("Enter submits bare /%s without accepting an optional argument", async name => {
	const submitted: string[] = [];
	const editor = createRoot(() => new Composer({ autocomplete: provider, onSubmit: text => submitted.push(text) }));
	const line = `/${name} `;
	typeKeys(editor, line);
	await settle();
	typeKeys(editor, "\r");
	expect(submitted).toEqual([line]);
});

test.each(["fast", "ultrafast", "slow", "computer"])("/%s offers both choices before typing a prefix", async name => {
	const line = `/${name} `;
	const result = await provider.getSuggestions([line], 0, line.length);
	expect(result?.items.map(item => item.label)).toEqual(["on", "off"]);
	const editor = createRoot(() => new Composer({ autocomplete: provider }));
	typeKeys(editor, line);
	await settle();
	typeKeys(editor, "\t");
	expect(editor.text()).toBe(`${line}on `);
});

test.each([
	["/fast of", "/fast off "],
	["/ultrafast on", "/ultrafast on "],
	["/slow of", "/slow off "],
	["/computer on", "/computer on "],
	["/cleanse fix types  --ag", "/cleanse fix types  --agents "],
	["/loop 2 minutes --un", "/loop 2 minutes --until "],
	["/loop --wh", "/loop --while "],
	["/stats --port=9000 --ho", "/stats --port=9000 --host "],
	["/handoff --l", "/handoff --local "],
	['/export "a b.html" --th', '/export "a b.html" --themes '],
	["/copy cm", "/copy cmd "],
	["/open ur", "/open url "],
	["/resume @cla", "/resume @claude "],
	["/collab star", "/collab start "],
	["/memory mm sh", "/memory mm show "],
	["/advisor dump r", "/advisor dump raw "],
	["/goal budget o", "/goal budget off "],
	["/sampling top_k de", "/sampling top_k default "],
])("Tab completes %s without losing prior arguments", async (line, expected) => {
	const result = await provider.getSuggestions([line], 0, line.length);
	expect(result).not.toBeNull();
	const applied = provider.applyCompletion([line], 0, line.length, result!.items[0]!, result!.prefix);
	expect(applied.lines).toEqual([expected]);
	expect(applied.cursorCol).toBe(expected.length);
});

test("cleanse does not open an options menu between words of a request", async () => {
	const editor = createRoot(() => new Composer({ autocomplete: provider }));
	typeKeys(editor, "/cleanse fix the failing tests ");
	await settle();
	expect(editor.completing()).toBe(false);
	typeKeys(editor, "--te");
	await settle();
	typeKeys(editor, "\t");
	expect(editor.text()).toBe("/cleanse fix the failing tests --tests ");
});

test("Tab preserves later options, filters aliases and leaves values and prose alone", async () => {
	const line = "/cleanse -t  -- --agents 4";
	const col = line.indexOf(" --agents");
	const result = await provider.getSuggestions([line], 0, col);
	expect(result?.items.map(item => item.label).sort()).toEqual(["--all", "--model"]);
	const all = result!.items.find(item => item.label === "--all")!;
	expect(provider.applyCompletion([line], 0, col, all, result!.prefix).lines).toEqual([
		"/cleanse -t  --all --agents 4",
	]);
	for (const [name, prefix, suffix] of [
		["stats", "--host ", ""],
		["stats", "--port=3000 --p", ""],
		["cleanse", "--model ", ""],
		["cleanse", "--te", "sts"],
		["loop", "--while 'check' ", ""],
		["loop", "write tests --", ""],
		["loop", "--u", " --while check"],
		["handoff", "notes --", ""],
		["sampling", "unknown d", ""],
		["export", "--themes --", ""],
	]) {
		const command = BUILTIN_SLASH_COMMANDS.find(c => c.name === name)!;
		expect(await command.getArgumentCompletions!(prefix, suffix)).toBeNull();
	}
});

test.each(["/force:re", "/force re"])("%s inserts only the tool name and preserves the prompt", async prefix => {
	const ctx = { session: { getActiveToolNames: () => ["read", "write"] } } as unknown as InteractiveModeContext;
	const commands = buildTuiBuiltinSlashCommands({ ctx }).filter(command => command.name === "force");
	const source = new PromptActionAutocompleteProvider(commands, process.cwd(), []);
	const line = `${prefix} notes`;
	expect(source.trySyncSlashCompletion(prefix)).toBeNull();
	const result = await source.getSuggestions([line], 0, prefix.length);
	expect(result?.items.map(item => item.label)).toEqual(["read"]);
	expect(source.applyCompletion([line], 0, prefix.length, result!.items[0]!, result!.prefix).lines).toEqual([
		`${prefix}ad notes`,
	]);
});

test("nested submitted completions are not executable choices inside a draft", () => {
	const ctx = {} as InteractiveModeContext;
	const commands = buildTuiBuiltinSlashCommands({ ctx }, () => {
		throw new Error("unexpected inline action");
	});
	const advisor = commands.find(command => command.name === "advisor")!;
	expect(advisor.getInlineArgumentCompletions?.("dump r")).toBeNull();
});
