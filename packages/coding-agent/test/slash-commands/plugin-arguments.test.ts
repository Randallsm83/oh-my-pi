import { afterEach, beforeEach, describe, expect, spyOn, test, vi } from "bun:test";
import * as os from "node:os";
import * as path from "node:path";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { __saveDirsForTests, getConfigRootDir, setAgentDir, TempDir } from "@oh-my-pi/pi-utils";

describe("plugin and skill argument completion", () => {
	let temp: TempDir;
	let restore: () => void;
	let root: string;
	beforeEach(() => {
		temp = TempDir.createSync("omp-plugin-arguments-");
		restore = __saveDirsForTests();
		spyOn(os, "homedir").mockReturnValue(temp.path());
		setAgentDir(temp.join("agent"));
		root = getConfigRootDir();
		if (!root.startsWith(temp.path() + path.sep)) throw new Error("Plugin fixture escaped its temporary home");
	});
	afterEach(() => {
		vi.restoreAllMocks();
		restore();
		temp.removeSync();
	});

	async function values(name: string, prefix: string, suffix = "") {
		const ctx = { sessionManager: { getCwd: () => temp.join("repo") } } as unknown as InteractiveModeContext;
		const command = buildTuiBuiltinSlashCommands({ ctx }).find(item => item.name === name)!;
		return (await command.getArgumentCompletions!(prefix, suffix))?.map(item => item.value) ?? [];
	}

	test("completes configured sources and qualifies plugins from readable cached catalogs only", async () => {
		const catalogPath = temp.join("catalog.json");
		const marketplaces = [
			{ name: "offline", catalogPath: temp.join("missing.json") },
			{ name: "tools", catalogPath },
		];
		await Bun.write(path.join(root, "marketplaces.json"), JSON.stringify({ version: 1, marketplaces }));
		await Bun.write(
			catalogPath,
			JSON.stringify({ name: "tools", owner: { name: "team" }, plugins: [{ name: "lint", source: "./lint" }] }),
		);
		expect(await values("marketplace", "discover off")).toEqual(["discover offline "]);
		expect(await values("marketplace", "rm to")).toEqual(["rm tools "]);
		expect(await values("marketplace", "install --force --scope project Li")).toEqual([
			"install --force --scope project lint@tools ",
		]);
		expect(await values("marketplace", "install lint@tools --", " --scope user")).toEqual([
			"install lint@tools --force",
		]);
		expect(await values("marketplace", "install --scope p")).toEqual(["install --scope project "]);
	});

	test("uses the selected registry on either side of the caret and disambiguates dual installs", async () => {
		const project = { scope: "project", installPath: temp.join("local") };
		const user = { scope: "user", installPath: temp.join("global") };
		await Bun.write(
			temp.join("repo", ".omp", "plugins", "installed_plugins.json"),
			JSON.stringify({ version: 2, plugins: { "lint@tools": [project], "local@tools": [project] } }),
		);
		await Bun.write(
			path.join(root, "plugins", "installed_plugins.json"),
			JSON.stringify({ version: 2, plugins: { "lint@tools": [user] } }),
		);
		expect(await values("marketplace", "uninstall lin")).toEqual([
			"uninstall lint@tools --scope project ",
			"uninstall lint@tools --scope user ",
		]);
		expect(await values("marketplace", "upgrade l", " --scope user")).toEqual(["upgrade lint@tools"]);
		expect(await values("plugins", "disable --scope project lo")).toEqual(["disable --scope project local@tools "]);
		expect(await values("plugins", "enable --scope u")).toEqual(["enable --scope user "]);
	});

	test("offers disabled npm plugins for toggling, not marketplace removal", async () => {
		const plugins = { "@team/formatter": { enabled: false, version: "1.0.0", enabledFeatures: null } };
		await Bun.write(path.join(root, "plugins", "omp-plugins.lock.json"), JSON.stringify({ plugins }));
		await Bun.write(
			path.join(root, "plugins", "node_modules", "@team", "formatter", "package.json"),
			JSON.stringify({ name: "@team/formatter", version: "1.0.0" }),
		);
		expect(await values("plugins", "enable @te")).toEqual(["enable @team/formatter "]);
		expect(await values("marketplace", "uninstall @te")).toEqual([]);
	});

	test("updates only unselected skills in the active manifest and accepts either global flag", async () => {
		const skills = { "@team/one": "latest", "@team/two": "^1.0.0" };
		await Bun.write(temp.join("repo", ".omp", "skills.json"), JSON.stringify({ skills }));
		await Bun.write(temp.join("agent", "skills.json"), JSON.stringify({ skills: { "@team/home": "latest" } }));
		expect(await values("skills", "update @team/one @")).toEqual(["update @team/one @team/two "]);
		expect(await values("skills", "update @", " -g")).toEqual(["update @team/home"]);
		expect(await values("skills", "update --global @")).toEqual(["update --global @team/home "]);
		expect(await values("skills", "install -")).toEqual(["install --global ", "install -g "]);
		expect(await values("skills", "update -g --")).toEqual([]);
	});

	test("offers only learned names for forget, never authored skills or a second target", async () => {
		for (const [dir, name] of [
			["managed-skills", "lint"],
			["managed-skills", "lint_invalid"],
			["skills", "lint-author"],
		]) {
			await Bun.write(temp.join("agent", dir, name, "SKILL.md"), `---\nname: ${name}\ndescription: Test\n---\nBody`);
		}
		await Bun.write(temp.join("agent", "managed-skills", "lint-empty", "README.md"), "");
		expect(await values("skills", "forget li")).toEqual(["forget lint "]);
		expect(await values("skills", "forget lint li")).toEqual([]);
		expect(await values("skills", "he")).toEqual(["help "]);
	});
});
