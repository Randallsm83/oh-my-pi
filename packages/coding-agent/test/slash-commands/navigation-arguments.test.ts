import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as path from "node:path";
import { PromptActionAutocompleteProvider } from "@oh-my-pi/pi-coding-agent/autocomplete/prompt-actions";
import { cfgModelPresets } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as sessionIndex from "@oh-my-pi/pi-coding-agent/session/session-index";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import type { VcsGitRepo } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { TempDir } from "@oh-my-pi/pi-utils";
import { tuiSlash } from "../helpers/codingagen-29";

function completions(members: object) {
	const { ctx } = tuiSlash(members);
	const commands = buildTuiBuiltinSlashCommands({ ctx });
	return (name: string, prefix: string, suffix?: string) =>
		commands.find(command => command.name === name)!.getArgumentCompletions!(prefix, suffix);
}

afterEach(() => vi.restoreAllMocks());

describe("navigation argument completions", () => {
	it("offers bare Git revisions, not git:// paths or commit subjects", async () => {
		using dir = TempDir.createSync("omp-navigation-git-");
		await Bun.write(path.join(dir.path(), "refs/tags/v2"), "a".repeat(40));
		spyOn(vcs, "git").mockReturnValue({
			info: () => ({ repoRoot: dir.path(), commonDir: dir.path(), isReftable: false }),
			listBranches: async () => ["feat/nav"],
			logOnelines: async () => ["d34db33 Keep the subject out of the revision"],
		} as unknown as VcsGitRepo);
		const complete = completions({});
		const items = await complete("git", "");
		expect(items?.map(item => item.value).sort()).toEqual(["HEAD ", "d34db33 ", "feat/nav ", "v2 "]);
		expect(await complete("git", "D34")).toMatchObject([{ value: "d34db33 ", requireSelectionOnEnter: true }]);
		expect(await complete("git", "HEAD ")).toBeNull();
	});

	it("offers branches and recent commits when Git stores refs in a reftable", async () => {
		using dir = TempDir.createSync("omp-reftable-");
		spyOn(vcs, "git").mockReturnValue({
			info: () => ({ repoRoot: dir.path(), isReftable: true }),
			listBranches: async () => ["stable"],
			tagsAt: async () => ["release"],
			logOnelines: async () => ["d34db33 message"],
		} as unknown as VcsGitRepo);
		const items = await completions({})("git", "");
		expect(items?.map(item => item.value).sort()).toEqual(["HEAD ", "d34db33 ", "release ", "stable "]);
	});

	it("limits pin and resume IDs to this session directory, including sessions without indexed titles", async () => {
		using dir = TempDir.createSync("omp-navigation-sessions-");
		spyOn(sessionIndex, "listSessionTitles").mockReturnValue(
			new Map([
				["nav-old", "Original title"],
				["nav-other", "Other project"],
			]),
		);
		for (const id of ["nav-old", "nav-new"]) {
			const file = path.join(dir.path(), `2026-06-27T00-00-00-000Z_${id}.jsonl`);
			await Bun.write(file, `${JSON.stringify({ type: "session", id, cwd: dir.path() })}\n`);
		}
		const complete = completions({ sessionManager: { getSessionDir: () => dir.path() } });
		for (const name of ["pin", "unpin", "resume"]) {
			expect((await complete(name, "nav-"))?.map(item => item.value).sort()).toEqual(["nav-new ", "nav-old "]);
		}
		expect(await complete("resume", "nav-o")).toMatchObject([{ value: "nav-old ", description: "Original title" }]);
		expect(await complete("pin", "@")).toBeNull();
	});

	it("looks up presets after the picker opens, only for switch and delete", async () => {
		const settings = Settings.isolated();
		const complete = completions({ settings });
		cfgModelPresets.setEntry(settings, "Deep", { modelRoles: { default: "work/worker" } });
		expect(await complete("modelpreset", "switch  de")).toMatchObject([{ value: "switch  Deep " }]);
		expect(await complete("modelpreset", "delete D")).toMatchObject([{ value: "delete Deep " }]);
		expect(await complete("modelpreset", "save D")).toBeNull();
	});

	it("keeps overlapping prewalk verbs and models, then completes only the two restart slots", async () => {
		const settings = Settings.isolated();
		settings.setModelRole("smol", "work/worker");
		const model = { provider: "research", id: "reader", name: "Reader" };
		const session = { scopedModels: [], modelRegistry: { getAvailable: () => [model] } };
		const complete = completions({ settings, session });
		const first = await complete("prewalk", "re");
		expect(first?.map(item => item.value).sort()).toEqual(["research/reader ", "restart "]);
		expect(await complete("prewalk", "restart @sm", " research/reader")).toMatchObject([
			{ value: "restart @smol", requireSelectionOnEnter: true },
		]);
		expect(await complete("prewalk", "restart @smol read")).toMatchObject([
			{ value: "restart @smol research/reader " },
		]);
		expect(await complete("prewalk", "restart @smol research/reader ")).toBeNull();
		expect(await complete("prewalk", "off ")).toBeNull();
	});

	it("inserts a prewalk selector with exactly one caret and one space", async () => {
		const model = { provider: "work", id: "worker", name: "Worker" };
		const { ctx } = tuiSlash({ settings: Settings.isolated(), session: { scopedModels: [{ model }] } });
		const source = new PromptActionAutocompleteProvider(
			[...buildTuiBuiltinSlashCommands({ ctx })],
			process.cwd(),
			[],
		);
		const line = "/prewalk ^wor";
		const result = await source.getSuggestions([line], 0, line.length);
		const applied = source.applyCompletion([line], 0, line.length, result!.items[0]!, result!.prefix);
		expect(applied.lines).toEqual(["/prewalk ^work/worker "]);
	});

	it("respects a local model scope and still offers roles when the unscoped catalog is unavailable", async () => {
		const settings = Settings.isolated({ modelRoles: { smol: "work/worker" } });
		const model = { provider: "work", id: "worker", name: "Worker" };
		const session = {
			scopedModels: [{ model }],
			modelRegistry: {
				getAvailable() {
					throw new Error("catalog unavailable");
				},
			},
		};
		const complete = completions({ settings, session });
		expect(await complete("prewalk", "^wor")).toMatchObject([{ value: "^work/worker " }]);
		session.scopedModels.length = 0;
		expect((await complete("prewalk", "restart "))?.map(item => item.value)).toContain("restart @smol ");
	});
});
