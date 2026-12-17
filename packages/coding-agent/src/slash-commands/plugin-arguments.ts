import * as path from "node:path";
import { expandTilde, getConfigRootDir, getPluginsDir, getProjectDir } from "@oh-my-pi/pi-utils";
import type { AutocompleteItem } from "../autocomplete/autocomplete";
import { getManagedSkillsDir, isValidManagedSkillName } from "../autolearn/managed-skills";
import { resolveActiveProjectRegistryPath } from "../discovery/helpers";
import { getSkillsInstallPaths, readSkillsManifest } from "../skillshare/manifest";
import {
	type ArgumentCompleter,
	type ArgumentInput,
	completeChoices,
	completeOptions,
	listArgumentChoices,
} from "./argument-completion";
import { loadMarketplaceModule, loadPluginManager } from "./builtin-marketplace";

const scopeOptions = { "--scope": ["user", "project"] };
const installOptions = { "--force": true, ...scopeOptions } as const;
const globalOptions = { "--global": true, "-g": true } as const;

async function marketplaceNames(plugins: boolean): Promise<string[]> {
	const { buildPluginId, isValidNameSegment, parseMarketplaceCatalog, readMarketplacesRegistry } =
		await loadMarketplaceModule();
	// getMarketplacesRegistryPath() can migrate the legacy file. Tab must never write it.
	const current = path.join(path.dirname(getPluginsDir()), "marketplaces.json");
	const legacy = path.join(getConfigRootDir(), "marketplaces.json");
	let registry = await readMarketplacesRegistry(current);
	if (current !== legacy && !registry.marketplaces.length && !(await Bun.file(current).exists())) {
		registry = await readMarketplacesRegistry(legacy);
	}
	const sources = registry.marketplaces.filter(
		entry => typeof entry?.name === "string" && isValidNameSegment(entry.name),
	);
	if (!plugins) return sources.map(entry => entry.name);

	// One stale cache entry must not hide plugins from the remaining catalogs.
	const catalogs = await Promise.allSettled(
		sources.map(async ({ name, catalogPath }) => {
			const file = expandTilde(catalogPath);
			if (!path.isAbsolute(file) || /^[/\\]{2}/.test(file)) return [];
			const catalog = parseMarketplaceCatalog(await Bun.file(file).text(), file);
			return catalog.plugins.map(plugin => buildPluginId(plugin.name, name));
		}),
	);
	return catalogs.flatMap(result => (result.status === "fulfilled" ? result.value : []));
}

async function installedNames(cwd: string, scope: string | undefined, includeNpm: boolean): Promise<string[]> {
	const { getInstalledPluginsRegistryPath, parsePluginId, readInstalledPluginsRegistry } =
		await loadMarketplaceModule();
	const readIds = async (file: string | null) => {
		if (!file) return [];
		const { plugins } = await readInstalledPluginsRegistry(file);
		return Object.keys(plugins).filter(id => parsePluginId(id) && plugins[id]?.length);
	};
	const [project, user, npm] = await Promise.all([
		scope === "user"
			? []
			: resolveActiveProjectRegistryPath(cwd)
					.then(readIds)
					.catch(() => []),
		scope === "project" ? [] : readIds(getInstalledPluginsRegistryPath()).catch(() => []),
		includeNpm && scope !== "project"
			? loadPluginManager()
					.then(Manager => new Manager(cwd).list())
					.catch(() => [])
			: [],
	]);
	// An ID installed in both registries requires an explicit scope, even when one copy is disabled.
	const projectIds = new Set(project);
	const userIds = new Set(user);
	const names = project.map(id => (userIds.has(id) ? `${id} --scope project` : id));
	for (const id of user) names.push(projectIds.has(id) ? `${id} --scope user` : id);
	for (const plugin of npm) names.push(plugin.name);
	return names;
}

function withOptions(input: ArgumentInput, names: string[], options: AutocompleteItem[] | null) {
	const matches = completeChoices(input, names);
	if (matches && options) matches.push(...options);
	return matches ?? options;
}

async function completePlugin(input: ArgumentInput, action: "install" | "installed" | "toggle") {
	const options = completeOptions(input, action === "install" ? installOptions : scopeOptions);
	if (input.word.startsWith("-") || input.args.at(-1) === "--scope") return options;
	const tokens = input.args.slice(1).concat(input.after);
	let scope: string | undefined;
	for (let i = 0; i < tokens.length; i++) {
		if (tokens[i] === "--scope") scope = tokens[++i];
		else if (tokens[i] !== "--force" || action !== "install") return options;
	}
	const names =
		action === "install"
			? await marketplaceNames(true).catch(() => [])
			: await installedNames(
					input.runtime?.ctx.sessionManager?.getCwd() ?? getProjectDir(),
					scope,
					action === "toggle",
				);
	return withOptions(input, names, options);
}

export const pluginArguments: Record<string, ArgumentCompleter> = {
	async marketplace(input) {
		switch (input.args[0]) {
			case "remove":
			case "rm":
			case "discover":
			case "update":
				if (input.args.length !== 1 || input.after.length) return null;
				return completeChoices(input, await marketplaceNames(false).catch(() => []));
			case "install":
				return completePlugin(input, "install");
			case "uninstall":
			case "upgrade":
				return completePlugin(input, "installed");
			default:
				return null;
		}
	},
	plugins(input) {
		const verb = input.args[0]?.toLowerCase();
		return verb === "enable" || verb === "disable" ? completePlugin(input, "toggle") : null;
	},
	async skills(input) {
		const verb = input.args[0]?.toLowerCase();
		if (verb === "forget" && input.args.length === 1 && !input.after.length) {
			const dir = getManagedSkillsDir();
			const learned = await listArgumentChoices(`skills:${dir}`, async () => {
				const rows: AutocompleteItem[] = [];
				for await (const file of new Bun.Glob("*/SKILL.md").scan({ cwd: dir, followSymlinks: false })) {
					const name = path.dirname(file);
					if (isValidManagedSkillName(name)) rows.push({ label: name, value: name });
				}
				return rows;
			});
			return completeChoices(input, learned);
		}
		if (verb !== "install" && verb !== "update") return null;
		const options = completeOptions(input, globalOptions, [["--global", "-g"]]);
		if (verb === "install" || input.word.startsWith("-") || input.args.includes("--")) return options;
		const selected = new Set([...input.args, ...input.after]);
		const global = selected.has("--global") || selected.has("-g");
		const cwd = input.runtime?.ctx.sessionManager?.getCwd() ?? getProjectDir();
		const manifest = await getSkillsInstallPaths({ cwd, global })
			.then(paths => readSkillsManifest(paths.manifest))
			.catch(() => null);
		if (!manifest) return options;
		return withOptions(
			input,
			Object.keys(manifest.skills).filter(id => !selected.has(id)),
			options,
		);
	},
};
