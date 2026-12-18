import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { runSkillCommand } from "@oh-my-pi/pi-coding-agent/cli/skill-cli";
import { SkillshareClient } from "@oh-my-pi/pi-coding-agent/skillshare/client";
import {
	installSkillPackages,
	PLAIN_PAINT,
	renderSkillSearch,
	type SkillInstallHooks,
	uninstallSkillPackages,
	updateSkillPackages,
} from "@oh-my-pi/pi-coding-agent/skillshare/installer";
import { parseSkillsShSpec, SKILLS_SH_ORIGIN_FILE } from "@oh-my-pi/pi-coding-agent/skillshare/skills-sh";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import { getAgentDir, setAgentDir } from "@oh-my-pi/pi-utils/dirs";

const SOURCE = "acme/agent-skills";
const SPEC = `${SOURCE}@pdf-tools`;
const SKILL_DIR = "skills/pdf-tools";

interface RepoFile {
	content: string;
	mode?: string;
}

/** A fake GitHub repository at one commit; `tree` SHAs change whenever a folder's files do. */
interface FakeRepo {
	commit: string;
	files: Record<string, RepoFile>;
	/** GitHub cut the listing short. */
	truncated?: boolean;
}

function skillMd(name: string, body: string): RepoFile {
	return { content: `---\nname: ${name}\ndescription: Works with PDFs\n---\n${body}\n` };
}

function treeListing(repo: FakeRepo): unknown {
	const dirs = new Set<string>();
	for (const file in repo.files) {
		const segments = file.split("/");
		for (let depth = 1; depth < segments.length; depth++) dirs.add(segments.slice(0, depth).join("/"));
	}
	const folderSha = (dir: string) =>
		Bun.hash(
			Object.keys(repo.files)
				.filter(file => file.startsWith(`${dir}/`))
				.sort()
				.map(file => `${file}\0${repo.files[file]!.mode ?? "100644"}\0${repo.files[file]!.content}`)
				.join("\0"),
		).toString(16);
	return {
		sha: "root-tree",
		truncated: repo.truncated === true,
		tree: [
			...[...dirs].map(dir => ({ path: dir, mode: "040000", type: "tree", sha: folderSha(dir) })),
			...Object.keys(repo.files).map(file => ({
				path: file,
				mode: repo.files[file]!.mode ?? "100644",
				type: "blob",
				sha: Bun.hash(repo.files[file]!.content).toString(16),
			})),
		],
	};
}

describe("skills.sh adapter", () => {
	let tempHome: string;
	let project: string;
	let originalAgentDir: string;
	let client: SkillshareClient;
	let repo: FakeRepo;
	let requested: string[];
	let confirmations: string[];
	let warnings: string[];
	let approve: boolean;
	let hooks: SkillInstallHooks;

	const installed = (...segments: string[]) => path.join(project, ".agents", "skills", ...segments);

	beforeEach(async () => {
		originalAgentDir = getAgentDir();
		tempHome = await fs.mkdtemp(path.join(os.tmpdir(), "omp-skills-sh-"));
		project = path.join(tempHome, "work", "proj");
		await fs.mkdir(path.join(project, ".git"), { recursive: true });
		vi.spyOn(os, "homedir").mockReturnValue(tempHome);
		setAgentDir(path.join(tempHome, ".omp", "agent"));
		client = await SkillshareClient.create({ registryUrl: "https://skills.sh" });
		repo = {
			commit: "1".repeat(40),
			files: {
				"README.md": { content: "repo readme" },
				[`${SKILL_DIR}/SKILL.md`]: skillMd("pdf-tools", "# PDF v1"),
				[`${SKILL_DIR}/reference/forms.md`]: { content: "forms" },
				[`${SKILL_DIR}/metadata.json`]: { content: "{}" },
				[`${SKILL_DIR}/__pycache__/x.pyc`]: { content: "bytecode" },
				"skills/other/SKILL.md": skillMd("other", "# Other"),
			},
		};
		requested = [];
		vi.spyOn(globalThis, "fetch").mockImplementation((async (input: string | URL | Request) => {
			const url = new URL(input instanceof Request ? input.url : String(input));
			requested.push(url.href);
			if (url.origin === "https://api.github.com") {
				if (url.pathname === `/repos/${SOURCE}/commits/HEAD`) return new Response(repo.commit);
				if (url.pathname === `/repos/${SOURCE}/git/trees/${repo.commit}`) return Response.json(treeListing(repo));
			}
			const rawPrefix = `/${SOURCE}/${repo.commit}/`;
			if (url.origin === "https://raw.githubusercontent.com" && url.pathname.startsWith(rawPrefix)) {
				const file = repo.files[decodeURIComponent(url.pathname.slice(rawPrefix.length))];
				if (file) return new Response(file.content);
			}
			if (url.href === "https://skills.sh/api/search?q=pdf&limit=20") {
				return Response.json({
					query: "pdf",
					skills: [
						{ id: `${SOURCE}/pdf-tools`, source: SOURCE, skillId: "pdf-tools", name: "pdf-tools", installs: 120 },
						{ id: "docs.example/pdf", source: "docs.example", skillId: "pdf", name: "pdf", installs: 9000 },
						{
							id: `${SOURCE}/pdf-form`,
							source: SOURCE,
							skillId: "pdf-form",
							name: "PDF Form Filler",
							installs: 50,
						},
					],
				});
			}
			if (url.href === "https://registry.test/api/v1/search?q=pdf&sort=relevance") {
				return Response.json({ total: 0, page: 1, perPage: 20, hits: [] });
			}
			return new Response("not found", { status: 404 });
		}) as typeof fetch);
		confirmations = [];
		warnings = [];
		approve = true;
		hooks = {
			warn: message => warnings.push(message),
			confirmScripts: async request => {
				confirmations.push(`${request.id}@${request.version}:${request.files.map(f => f.path).join(",")}`);
				return approve;
			},
		};
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		setAgentDir(originalAgentDir);
		await removeWithRetries(tempHome);
	});

	function install(spec = SPEC, yes = false) {
		return installSkillPackages(client, { specs: [spec], global: false, yes, cwd: project }, hooks);
	}

	it("installs the skill folder into .agents/skills without the files the skills CLI skips or a registry manifest", async () => {
		const changes = await install();

		expect(changes).toEqual([{ id: SPEC, from: undefined, to: "1111111", range: SOURCE, restored: false }]);
		expect(await Bun.file(installed("pdf-tools", "SKILL.md")).text()).toContain("# PDF v1");
		expect(await Bun.file(installed("pdf-tools", "reference", "forms.md")).text()).toBe("forms");
		expect((await fs.readdir(installed("pdf-tools"))).sort()).toEqual([
			SKILLS_SH_ORIGIN_FILE,
			"SKILL.md",
			"reference",
		]);
		expect(await fs.readdir(installed())).toEqual(["pdf-tools"]);
		expect(await Bun.file(path.join(project, ".omp", "skills.json")).exists()).toBe(false);
		expect(confirmations).toEqual([]);
	});

	it("finds a skill by its frontmatter name when the folder is named differently", async () => {
		repo.files = { "plugins/pdf/SKILL.md": skillMd("PDF Tools", "# Renamed folder") };

		const changes = await install(`${SOURCE}@PDF Tools`);

		expect(changes.map(change => change.id)).toEqual([`${SOURCE}@PDF Tools`]);
		expect(await Bun.file(installed("pdf-tools", "SKILL.md")).text()).toContain("# Renamed folder");
	});

	it("installs under the folder name when the declared name leaves no directory name", async () => {
		repo.files[`${SKILL_DIR}/SKILL.md`] = skillMd("中文写作", "# Unnamed");

		const changes = await install();

		expect(changes.map(change => change.id)).toEqual([SPEC]);
		expect(await fs.readdir(installed())).toEqual(["pdf-tools"]);
	});

	it("skips a symlinked SKILL.md and installs the real folder", async () => {
		repo.files = {
			".claude/skills/pdf-tools/SKILL.md": { content: "../../../skills/pdf-tools/SKILL.md", mode: "120000" },
			...repo.files,
		};

		await install();

		expect(await Bun.file(installed("pdf-tools", "SKILL.md")).text()).toContain("# PDF v1");
	});

	it("refuses to install from a repository listing GitHub truncated", async () => {
		repo.truncated = true;

		await expect(install()).rejects.toThrow("too large for GitHub to list in full");
		expect(await fs.readdir(path.join(project, ".agents")).catch(() => [])).toEqual([]);
	});

	it("-g installs into the user's ~/.agents/skills and leaves the project alone", async () => {
		await installSkillPackages(client, { specs: [SPEC], global: true, yes: false, cwd: project }, hooks);

		expect(await Bun.file(path.join(tempHome, ".agents", "skills", "pdf-tools", "SKILL.md")).text()).toContain(
			"# PDF v1",
		);
		expect(await fs.readdir(project)).toEqual([".git"]);
	});

	it("update leaves an unchanged folder alone, then replaces a changed one and drops files removed upstream", async () => {
		await install();
		repo.commit = "2".repeat(40);
		repo.files["README.md"] = { content: "only the readme moved" };
		const downloadsBefore = requested.filter(url => url.startsWith("https://raw.githubusercontent.com")).length;

		expect(await updateSkillPackages(client, { names: [], global: false, cwd: project }, hooks)).toEqual([]);
		// Only SKILL.md is re-read to locate the skill; nothing is downloaded again.
		expect(requested.filter(url => url.startsWith("https://raw.githubusercontent.com"))).toHaveLength(
			downloadsBefore + 1,
		);

		repo.commit = "3".repeat(40);
		repo.files[`${SKILL_DIR}/SKILL.md`] = skillMd("pdf-tools", "# PDF v2");
		delete repo.files[`${SKILL_DIR}/reference/forms.md`];
		const changes = await updateSkillPackages(client, { names: [SPEC], global: false, cwd: project }, hooks);

		expect(changes).toEqual([{ id: SPEC, from: "1111111", to: "3333333", range: SOURCE, restored: false }]);
		expect(await Bun.file(installed("pdf-tools", "SKILL.md")).text()).toContain("# PDF v2");
		expect(await Bun.file(installed("pdf-tools", "reference", "forms.md")).exists()).toBe(false);
	});

	it("update of everything installed warns about a skill deleted upstream and still updates the rest", async () => {
		await install();
		await install(`${SOURCE}@other`);
		repo.commit = "4".repeat(40);
		delete repo.files[`${SKILL_DIR}/SKILL.md`];
		repo.files["skills/other/SKILL.md"] = skillMd("other", "# Other v2");

		const changes = await updateSkillPackages(client, { names: [], global: false, cwd: project }, hooks);

		expect(changes.map(change => change.id)).toEqual([`${SOURCE}@other`]);
		expect(warnings).toEqual([`${SPEC}: ${SOURCE} has no skill named "pdf-tools"`]);
		expect(await Bun.file(installed("pdf-tools", "SKILL.md")).text()).toContain("# PDF v1");
	});

	it("refuses to replace a directory it did not install", async () => {
		await Bun.write(installed("pdf-tools", "SKILL.md"), "my own skill");

		await expect(install()).rejects.toThrow("was not installed from skills.sh");
		expect(await Bun.file(installed("pdf-tools", "SKILL.md")).text()).toBe("my own skill");
	});

	it("asks before installing scripts, installs nothing when declined, and skips the question with --yes", async () => {
		repo.files[`${SKILL_DIR}/scripts/run.sh`] = { content: "#!/bin/sh\n", mode: "100755" };
		approve = false;

		await expect(install()).rejects.toThrow("was declined");
		expect(confirmations).toEqual([`${SPEC}@1111111:scripts/run.sh`]);
		expect(await fs.readdir(path.join(project, ".agents")).catch(() => [])).toEqual([]);

		await install(SPEC, true);
		expect(confirmations).toHaveLength(1);
		expect(await Bun.file(installed("pdf-tools", "scripts", "run.sh")).text()).toBe("#!/bin/sh\n");
	});

	it("rejects a repository path that would leave the install directory", async () => {
		repo.files[`${SKILL_DIR}/..\\..\\evil.md`] = { content: "escape" };

		await expect(install()).rejects.toThrow("refusing unsafe path");
		expect(await fs.readdir(path.join(project, ".agents")).catch(() => [])).toEqual([]);
	});

	it("uninstall removes a skills.sh install and rejects one that is not installed", async () => {
		await install();

		expect(await uninstallSkillPackages({ names: [SPEC], global: false, cwd: project })).toEqual([SPEC]);
		expect(await fs.readdir(installed())).toEqual([]);
		await expect(uninstallSkillPackages({ names: [SPEC], global: false, cwd: project })).rejects.toThrow(
			"is not installed from skills.sh",
		);
	});

	it("uninstalls by the folder name a skill was installed with when its declared name differs", async () => {
		repo.files[`${SKILL_DIR}/SKILL.md`] = skillMd("PDF Toolkit", "# Toolkit");
		await install();
		expect(await fs.readdir(installed())).toEqual(["pdf-toolkit"]);

		await uninstallSkillPackages({ names: [SPEC], global: false, cwd: project });

		expect(await fs.readdir(installed())).toEqual([]);
	});

	it("uninstall deletes the install, not a copy of it the user made under another name", async () => {
		await install();
		await fs.cp(installed("pdf-tools"), installed("my-pdf"), { recursive: true });

		await uninstallSkillPackages({ names: [SPEC], global: false, cwd: project });

		expect(await fs.readdir(installed())).toEqual(["my-pdf"]);
	});

	it("searches the skills.sh catalog when it is the registry, printing installable specs", async () => {
		const text = await renderSkillSearch(client, { query: "pdf", sort: "downloads" }, PLAIN_PAINT);

		expect(text.split("\n")).toEqual([
			"docs.example@pdf 9K installs (not on GitHub; cannot be installed)",
			`${SPEC} 120 installs`,
			`${SOURCE}@PDF-Form-Filler 50 installs`,
		]);
		expect(requested).toEqual(["https://skills.sh/api/search?q=pdf&limit=20"]);
	});

	it("omp skill search --registry queries that registry, not the configured one", async () => {
		const written: string[] = [];
		vi.spyOn(process.stdout, "write").mockImplementation(chunk => {
			written.push(String(chunk));
			return true;
		});

		const exitCode = await runSkillCommand({
			action: "search",
			args: ["pdf"],
			cwd: project,
			flags: { registry: "https://registry.test", json: true },
		});

		expect(exitCode).toBe(0);
		expect(requested).toEqual(["https://registry.test/api/v1/search?q=pdf&sort=relevance"]);
		expect(JSON.parse(written.join(""))).toEqual({ total: 0, page: 1, perPage: 20, hits: [] });
	});
});

describe("parseSkillsShSpec", () => {
	it.each([
		["acme/agent-skills@pdf-tools", { owner: "acme", repo: "agent-skills", skill: "pdf-tools" }],
		["acme/skills.repo@react:components", { owner: "acme", repo: "skills.repo", skill: "react:components" }],
		["@alice/pdf-tools", null],
		["@alice/pdf-tools@^1.2", null],
		["acme/agent-skills", null],
		["acme/..@pdf", null],
		["acme/agent-skills@...", null],
	])("%s", (spec, expected) => {
		expect(parseSkillsShSpec(spec)).toEqual(expected);
	});
});
