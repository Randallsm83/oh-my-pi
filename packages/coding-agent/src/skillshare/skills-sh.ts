/**
 * skills.sh adapter. skills.sh is a catalog, not a Skillshare registry: it has
 * no scopes, semver, or tarballs. A skill is a folder in a GitHub repository,
 * addressed as `owner/repo@skill` and versioned by that folder's git tree SHA.
 *
 * Installs go to `.agents/skills/<name>`, the directory the `skills` CLI
 * itself writes and omp already discovers. Every installed directory carries
 * {@link SKILLS_SH_ORIGIN_FILE}, so updates need no central lockfile.
 */
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { OmpErrors, type } from "@oh-my-pi/omptype";
import {
	$env,
	errorMessage,
	formatNumber,
	hasFsCode,
	isEnoent,
	isRecord,
	parseFrontmatter,
	renameWithRetries,
	USER_AGENT,
} from "@oh-my-pi/pi-utils";
import type { SkillSearchSort } from "@oh-my-pi/pi-wire/skillshare";
import type { SkillChange, SkillInstallHooks, SkillOutputPaint } from "./installer";
import { getProjectSkillsInstallPaths } from "./manifest";

export const SKILLS_SH_URL = "https://skills.sh";
/** Hidden file in every installed skill dir recording its origin; written last, so its presence means the copy completed. */
export const SKILLS_SH_ORIGIN_FILE = ".skills-sh.json";

const GITHUB_API_URL = "https://api.github.com";
const GITHUB_RAW_URL = "https://raw.githubusercontent.com";
/** `owner/repo@skill`, the install string skills.sh prints. Registry ids start with `@`, so the two never collide. */
const SKILLS_SH_SPEC_RE = /^([A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?)\/([A-Za-z0-9._-]+)@(.+)$/;
/** Directories the `skills` CLI never copies. */
const SKIPPED_DIRS = [".git", "__pycache__", "__pypackages__"];
const DOWNLOAD_CONCURRENCY = 8;
/** One page, the size a Skillshare registry returns; skills.sh answers with 100 fuzzy matches otherwise. */
const SEARCH_LIMIT = 20;
/** Terminal control characters: remote names and paths holding them are never printed or written. */
const CONTROL_CHARS_RE = /\p{Cc}/u;

const OriginSchema = type({
	source: "string > 0",
	skill: "string > 0",
	path: "string",
	commit: "string > 0",
	tree: "string > 0",
});

// ─── Specs ────────────────────────────────────────────────────────────────────

export interface SkillsShSpec {
	owner: string;
	repo: string;
	/** Frontmatter `name` (or folder name) of the skill inside the repository. */
	skill: string;
}

/** Install directory for a skill name, as the `skills` CLI derives it. Also the form names are compared in. */
function skillDirName(name: string): string {
	return name
		.toLowerCase()
		.replace(/[^a-z0-9._]+/g, "-")
		.replace(/^[.-]+|[.-]+$/g, "");
}

/** Parse `owner/repo@skill`; null when the spec does not name a skills.sh skill. */
export function parseSkillsShSpec(spec: string): SkillsShSpec | null {
	const match = SKILLS_SH_SPEC_RE.exec(spec.trim());
	if (!match) return null;
	const [, owner, repo, skill] = match;
	if (repo === "." || repo === ".." || skillDirName(skill) === "") return null;
	return { owner, repo, skill };
}

/** True when `registryUrl` is the skills.sh catalog rather than a Skillshare registry. */
export function isSkillsShRegistry(registryUrl: string): boolean {
	const host = URL.parse(registryUrl)?.hostname;
	return host === "skills.sh" || host === "www.skills.sh";
}

// ─── HTTP ─────────────────────────────────────────────────────────────────────

/** GET `url`; network failures and non-2xx answers become errors naming `service`. */
async function get(url: string, service: string, headers: Record<string, string> = {}): Promise<Response> {
	let response: Response;
	try {
		response = await fetch(url, { headers, redirect: "follow" });
	} catch (error) {
		throw new Error(`cannot reach ${service}: ${errorMessage(error)}`);
	}
	if (response.ok) return response;
	if (response.status === 404) throw new Error(`${service}: ${url} was not found`);
	const rateLimited = url.startsWith(GITHUB_API_URL) && (response.status === 403 || response.status === 429);
	throw new Error(
		`${service} answered ${response.status} for ${url}${rateLimited ? "; anonymous GitHub API calls are limited to 60 an hour, set GITHUB_TOKEN or GH_TOKEN for more" : ""}`,
	);
}

function getGitHub(url: string, accept: string): Promise<Response> {
	const headers: Record<string, string> = { Accept: accept, "User-Agent": USER_AGENT };
	const token = $env.GITHUB_TOKEN || $env.GH_TOKEN;
	if (token) headers.Authorization = `Bearer ${token}`;
	return get(url, "GitHub", headers);
}

// ─── Search ───────────────────────────────────────────────────────────────────

export interface SkillsShHit {
	/** `owner/repo` on GitHub, or a bare hostname for a site that publishes skills itself. */
	source: string;
	name: string;
	installs: number;
}

export interface SkillsShSearchResponse {
	query: string;
	skills: SkillsShHit[];
}

/** Search the skills.sh catalog. It ranks by relevance; `downloads` re-sorts the returned page by installs. */
export async function searchSkillsSh(
	query: string,
	sort: SkillSearchSort = "relevance",
	registryUrl = SKILLS_SH_URL,
): Promise<SkillsShSearchResponse> {
	if (sort === "recent") throw new Error("skills.sh cannot sort by recent; use relevance or downloads");
	const url = new URL("/api/search", registryUrl);
	url.searchParams.set("q", query);
	url.searchParams.set("limit", String(SEARCH_LIMIT));
	const payload: unknown = await (
		await get(url.href, "skills.sh", { "User-Agent": USER_AGENT })
	)
		.json()
		.catch(() => null);
	if (!isRecord(payload) || !Array.isArray(payload.skills)) {
		throw new Error(`unexpected search response from ${registryUrl}`);
	}
	const skills: SkillsShHit[] = [];
	for (const hit of payload.skills) {
		if (!isRecord(hit) || typeof hit.source !== "string" || typeof hit.name !== "string") continue;
		if (CONTROL_CHARS_RE.test(hit.source) || CONTROL_CHARS_RE.test(hit.name)) continue;
		skills.push({
			source: hit.source,
			name: hit.name,
			installs: typeof hit.installs === "number" ? hit.installs : 0,
		});
	}
	if (sort === "downloads") skills.sort((a, b) => b.installs - a.installs);
	return { query, skills };
}

/** One line per hit, led by the `owner/repo@skill` string `install` accepts. */
export function formatSkillsShSearch(response: SkillsShSearchResponse, paint: SkillOutputPaint): string {
	if (response.skills.length === 0) return "No skills found.";
	return response.skills
		.map(hit => {
			const installs = paint.dim(`${formatNumber(hit.installs)} installs`);
			// Names are matched hyphenated, so print them that way: the spec then pastes into `install` unquoted.
			const spec = `${hit.source}@${hit.name.trim().replace(/\s+/g, "-")}`;
			// A bare hostname is a site publishing its own skills; only GitHub repositories install.
			return hit.source.includes("/")
				? `${paint.name(spec)} ${installs}`
				: `${spec} ${installs} ${paint.warn("(not on GitHub; cannot be installed)")}`;
		})
		.join("\n");
}

// ─── Resolution ───────────────────────────────────────────────────────────────

interface GitTreeEntry {
	path: string;
	mode: string;
	type: string;
	sha: string;
}

/** One repository at one commit. */
interface RepoSnapshot {
	commit: string;
	rootTree: string;
	entries: GitTreeEntry[];
	/** GitHub cut the listing short, so a missing skill may only be out of view. */
	truncated: boolean;
}

/** One listing per repository, however many of its skills an operation touches. */
type RepoCache = Map<string, Promise<RepoSnapshot>>;

export interface SkillsShFile {
	/** POSIX path relative to the skill folder. */
	path: string;
	executable: boolean;
}

/** A skill located in its repository at the current default-branch commit. */
export interface SkillsShSkill {
	/** `owner/repo@name`. */
	id: string;
	/** `owner/repo`. */
	source: string;
	/** Frontmatter `name`; the folder name when the frontmatter has none. */
	name: string;
	description: string;
	commit: string;
	/** Repository-relative folder; empty when `SKILL.md` sits at the repository root. */
	path: string;
	/** Git tree SHA of the folder: it changes exactly when the folder's contents do. */
	tree: string;
	files: SkillsShFile[];
	/** Executables and everything under `scripts/`. */
	scripts: SkillsShFile[];
}

async function loadRepo(owner: string, repo: string): Promise<RepoSnapshot> {
	const base = `${GITHUB_API_URL}/repos/${owner}/${repo}`;
	const commit = (await (await getGitHub(`${base}/commits/HEAD`, "application/vnd.github.sha")).text()).trim();
	if (!/^[0-9a-f]{40}$/.test(commit)) throw new Error(`GitHub returned no commit for ${owner}/${repo}`);
	const payload: unknown = await (
		await getGitHub(`${base}/git/trees/${commit}?recursive=1`, "application/vnd.github+json")
	).json();
	if (!isRecord(payload) || typeof payload.sha !== "string" || !Array.isArray(payload.tree)) {
		throw new Error(`GitHub returned no file listing for ${owner}/${repo}`);
	}
	const entries: GitTreeEntry[] = [];
	for (const entry of payload.tree) {
		if (
			isRecord(entry) &&
			typeof entry.path === "string" &&
			typeof entry.mode === "string" &&
			typeof entry.type === "string" &&
			typeof entry.sha === "string"
		) {
			entries.push({ path: entry.path, mode: entry.mode, type: entry.type, sha: entry.sha });
		}
	}
	return { commit, rootTree: payload.sha, entries, truncated: payload.truncated === true };
}

async function fetchRaw(spec: SkillsShSpec, commit: string, repoPath: string): Promise<Response> {
	const encoded = repoPath.split("/").map(encodeURIComponent).join("/");
	return getGitHub(`${GITHUB_RAW_URL}/${spec.owner}/${spec.repo}/${commit}/${encoded}`, "*/*");
}

/** Files of the skill folder `dir`, minus what the `skills` CLI skips. Throws on paths that could escape the install dir. */
function collectFiles(
	snapshot: RepoSnapshot,
	dir: string,
	id: string,
	warn: (message: string) => void,
): SkillsShFile[] {
	const prefix = dir === "" ? "" : `${dir}/`;
	const files: SkillsShFile[] = [];
	for (const entry of snapshot.entries) {
		if (entry.type !== "blob" || !entry.path.startsWith(prefix)) continue;
		const relative = entry.path.slice(prefix.length);
		// A root-level skill is its SKILL.md alone; the rest of the repository is not the skill.
		if (dir === "" && relative !== "SKILL.md") continue;
		const segments = relative.split("/");
		if (segments.some(segment => SKIPPED_DIRS.includes(segment)) || segments.at(-1) === "metadata.json") continue;
		if (entry.mode === "120000") {
			warn(`${id}: skipped symlink ${relative}`);
			continue;
		}
		if (
			relative === SKILLS_SH_ORIGIN_FILE ||
			segments.some(segment => segment === "" || segment === "." || segment === ".." || /[\\:\p{Cc}]/u.test(segment))
		) {
			throw new Error(`${id}: refusing unsafe path ${JSON.stringify(entry.path)}`);
		}
		files.push({ path: relative, executable: entry.mode === "100755" });
	}
	return files;
}

/**
 * Locate `spec` in its repository at the default branch's current commit.
 * A folder named like the skill wins; otherwise the frontmatter `name` of
 * every `SKILL.md` is compared.
 */
export async function resolveSkillsShSkill(
	spec: SkillsShSpec,
	warn: (message: string) => void,
	repos: RepoCache = new Map(),
): Promise<SkillsShSkill> {
	const source = `${spec.owner}/${spec.repo}`;
	const cacheKey = source.toLowerCase();
	let pending = repos.get(cacheKey);
	if (!pending) {
		pending = loadRepo(spec.owner, spec.repo);
		repos.set(cacheKey, pending);
	}
	const snapshot = await pending;
	const wanted = skillDirName(spec.skill);

	const named: string[] = [];
	const others: string[] = [];
	for (const entry of snapshot.entries) {
		// A symlinked SKILL.md is another folder's skill, and symlinks are never copied.
		if (entry.type !== "blob" || entry.mode === "120000" || path.posix.basename(entry.path) !== "SKILL.md") continue;
		const dir = entry.path === "SKILL.md" ? "" : path.posix.dirname(entry.path);
		(skillDirName(path.posix.basename(dir)) === wanted ? named : others).push(dir);
	}
	// shortcut: frontmatter names are read one request at a time; batch them if packs with hundreds of renamed folders show up.
	for (const dir of [...named, ...others]) {
		const skillFile = dir === "" ? "SKILL.md" : `${dir}/SKILL.md`;
		const text = await (await fetchRaw(spec, snapshot.commit, skillFile)).text();
		const { frontmatter } = parseFrontmatter(text, { source: `${source}/${skillFile}`, level: "off" });
		const declared = typeof frontmatter.name === "string" ? frontmatter.name.trim() : "";
		// A declared name that leaves no directory name, or carries control characters, yields to the folder's.
		const usable = skillDirName(declared) !== "" && !CONTROL_CHARS_RE.test(declared);
		const name = (usable && declared) || path.posix.basename(dir) || spec.repo;
		if (!named.includes(dir) && skillDirName(name) !== wanted) continue;
		// Installing from a cut-off listing would pin an incomplete folder as current.
		if (snapshot.truncated) {
			throw new Error(`${source} is too large for GitHub to list in full, so its skills cannot be installed`);
		}

		const tree =
			dir === ""
				? snapshot.rootTree
				: snapshot.entries.find(entry => entry.type === "tree" && entry.path === dir)?.sha;
		if (!tree) throw new Error(`GitHub listed no folder ${dir} in ${source}`);
		const id = `${source}@${name}`;
		const files = collectFiles(snapshot, dir, id, warn);
		return {
			id,
			source,
			name,
			description:
				typeof frontmatter.description === "string" ? frontmatter.description.replace(/\p{Cc}+/gu, " ").trim() : "",
			commit: snapshot.commit,
			path: dir,
			tree,
			files,
			scripts: files.filter(file => file.executable || file.path.startsWith("scripts/")),
		};
	}
	throw new Error(
		`${source} has no skill named "${spec.skill}"${snapshot.truncated ? " in the part of the repository GitHub listed (the listing was truncated)" : ""}`,
	);
}

/** Skill summary for `omp skill info owner/repo@skill`. */
export function formatSkillsShInfo(skill: SkillsShSkill, paint: SkillOutputPaint): string {
	const lines = [`${paint.name(skill.id)} · ${skill.commit.slice(0, 7)}`];
	if (skill.description) lines.push(skill.description);
	lines.push("", `repository: https://github.com/${skill.source}/tree/${skill.commit}/${skill.path}`);
	lines.push(`files: ${skill.files.map(file => file.path).join(", ")}`);
	if (skill.scripts.length > 0) {
		lines.push(paint.warn(`ships scripts: ${skill.scripts.map(file => file.path).join(", ")}`));
	}
	return lines.join("\n");
}

// ─── Installed skills ─────────────────────────────────────────────────────────

/** Contents of {@link SKILLS_SH_ORIGIN_FILE}. */
interface SkillsShOrigin {
	/** `owner/repo`. */
	source: string;
	skill: string;
	path: string;
	commit: string;
	tree: string;
}

export interface InstalledSkillsShSkill extends SkillsShOrigin {
	/** Installed directory. */
	dir: string;
}

/** `.agents/skills` for the user (`global`) or for the project containing `cwd`. */
async function getSkillsShDir(opts: { global: boolean; cwd: string }): Promise<string> {
	if (opts.global) return path.join(os.homedir(), ".agents", "skills");
	// `<root>/.omp` → `<root>/.agents/skills`
	return path.join(path.dirname((await getProjectSkillsInstallPaths(opts.cwd)).dir), ".agents", "skills");
}

/** Origin of an installed skill dir; null when the dir is absent or was not installed from skills.sh. */
async function readOrigin(dir: string): Promise<SkillsShOrigin | null> {
	let parsed: unknown;
	try {
		parsed = await Bun.file(path.join(dir, SKILLS_SH_ORIGIN_FILE)).json();
	} catch (error) {
		if (isEnoent(error) || hasFsCode(error, "ENOTDIR") || error instanceof SyntaxError) return null;
		throw error;
	}
	const checked = OriginSchema(parsed);
	return checked instanceof OmpErrors ? null : checked;
}

async function listInstalledIn(skillsDir: string): Promise<InstalledSkillsShSkill[]> {
	let names: string[];
	try {
		names = await fs.readdir(skillsDir);
	} catch (error) {
		if (isEnoent(error)) return [];
		throw error;
	}
	const installed: InstalledSkillsShSkill[] = [];
	for (const name of names.sort()) {
		// Dot-prefixed entries are staging dirs of an interrupted install.
		if (name.startsWith(".")) continue;
		const dir = path.join(skillsDir, name);
		const origin = await readOrigin(dir);
		// A marker in a directory of another name is a copy the user made, not the install.
		if (origin && skillDirName(origin.skill) === name) installed.push({ ...origin, dir });
	}
	return installed;
}

function findInstalled(installed: InstalledSkillsShSkill[], name: string, skillsDir: string): InstalledSkillsShSkill {
	const spec = parseSkillsShSpec(name);
	const source = spec ? `${spec.owner}/${spec.repo}`.toLowerCase() : "";
	const wanted = spec ? skillDirName(spec.skill) : "";
	// The spec that installed a skill may name its folder rather than its frontmatter name.
	const found = installed.find(
		entry =>
			entry.source.toLowerCase() === source &&
			(skillDirName(entry.skill) === wanted || skillDirName(path.posix.basename(entry.path)) === wanted),
	);
	if (!found) throw new Error(`${name} is not installed from skills.sh (${skillsDir})`);
	return found;
}

/** skills.sh installs in the project (when `cwd` is inside one) and the user home, one line each; empty when there are none. */
export async function formatInstalledSkillsSh(cwd: string, paint: SkillOutputPaint): Promise<string> {
	const userDir = await getSkillsShDir({ global: true, cwd });
	const projectDir = await getSkillsShDir({ global: false, cwd }).catch(() => null);
	const lines: string[] = [];
	for (const [scope, dir] of [
		["project", projectDir],
		["user", userDir],
	] as const) {
		if (!dir || (scope === "project" && dir === userDir)) continue;
		for (const skill of await listInstalledIn(dir)) {
			lines.push(
				`${paint.name(`${skill.source}@${skill.skill}`)} ${skill.commit.slice(0, 7)} ${paint.dim(`(${scope}, skills.sh)`)}`,
			);
		}
	}
	return lines.join("\n");
}

// ─── Install / update / uninstall ─────────────────────────────────────────────

async function installResolved(
	spec: SkillsShSpec,
	skill: SkillsShSkill,
	skillsDir: string,
	yes: boolean,
	hooks: SkillInstallHooks,
): Promise<SkillChange | null> {
	const target = path.join(skillsDir, skillDirName(skill.name));
	const origin = await readOrigin(target);
	if (!origin) {
		// Never replace a skill the user wrote or another tool installed.
		const occupied = await fs.lstat(target).then(
			() => true,
			error => {
				if (isEnoent(error)) return false;
				throw error;
			},
		);
		if (occupied) throw new Error(`${target} already exists and was not installed from skills.sh; remove it first`);
	} else if (origin.source.toLowerCase() !== skill.source.toLowerCase()) {
		throw new Error(`${target} holds ${origin.source}@${origin.skill}; uninstall it before installing ${skill.id}`);
	} else if (origin.tree === skill.tree) {
		return null;
	}

	const version = skill.commit.slice(0, 7);
	if (
		skill.scripts.length > 0 &&
		!yes &&
		!(await hooks.confirmScripts({ id: skill.id, version, files: skill.scripts }))
	) {
		throw new Error(`Installation of ${skill.id} was declined`);
	}

	await fs.mkdir(skillsDir, { recursive: true });
	const staging = await fs.mkdtemp(path.join(skillsDir, `.${path.basename(target)}.tmp-`));
	try {
		for (let start = 0; start < skill.files.length; start += DOWNLOAD_CONCURRENCY) {
			await Promise.all(
				skill.files.slice(start, start + DOWNLOAD_CONCURRENCY).map(async file => {
					const repoPath = skill.path === "" ? file.path : `${skill.path}/${file.path}`;
					const dest = path.join(staging, ...file.path.split("/"));
					await Bun.write(dest, await (await fetchRaw(spec, skill.commit, repoPath)).bytes());
					await fs.chmod(dest, file.executable ? 0o755 : 0o644);
				}),
			);
		}
		const marker: SkillsShOrigin = {
			source: skill.source,
			skill: skill.name,
			path: skill.path,
			commit: skill.commit,
			tree: skill.tree,
		};
		await Bun.write(path.join(staging, SKILLS_SH_ORIGIN_FILE), `${JSON.stringify(marker, null, 2)}\n`);
		await fs.rm(target, { recursive: true, force: true });
		await renameWithRetries(staging, target);
	} catch (error) {
		await fs.rm(staging, { recursive: true, force: true });
		throw error;
	}
	return { id: skill.id, from: origin?.commit.slice(0, 7), to: version, range: skill.source, restored: false };
}

export interface SkillsShInstallOptions {
	/** `owner/repo@skill` specs. */
	specs: string[];
	global: boolean;
	yes: boolean;
	cwd: string;
}

/**
 * Install skills from GitHub into `.agents/skills`, replacing an earlier
 * skills.sh install whose folder changed upstream. Returns only actual changes.
 * `skipFailures` reports a failing skill through `hooks.warn` and moves on.
 */
export async function installSkillsShSkills(
	opts: SkillsShInstallOptions,
	hooks: SkillInstallHooks,
	skipFailures = false,
): Promise<SkillChange[]> {
	if (opts.specs.length === 0) return [];
	const skillsDir = await getSkillsShDir(opts);
	const repos: RepoCache = new Map();
	const changes: SkillChange[] = [];
	for (const raw of opts.specs) {
		try {
			const spec = parseSkillsShSpec(raw);
			if (!spec) throw new Error(`Invalid skills.sh spec "${raw}": expected owner/repo@skill`);
			const skill = await resolveSkillsShSkill(spec, hooks.warn, repos);
			const change = await installResolved(spec, skill, skillsDir, opts.yes, hooks);
			if (change) changes.push(change);
		} catch (error) {
			if (!skipFailures) throw error;
			hooks.warn(`${raw}: ${errorMessage(error)}`);
		}
	}
	return changes;
}

/**
 * Reinstall skills.sh installs whose folder changed upstream. Without `names`
 * every install in the scope is checked, and one skill that was deleted or
 * renamed upstream does not stop the rest.
 */
export async function updateSkillsShSkills(
	opts: { names: string[]; global: boolean; cwd: string; yes: boolean },
	hooks: SkillInstallHooks,
): Promise<SkillChange[]> {
	const skillsDir = await getSkillsShDir(opts);
	const installed = await listInstalledIn(skillsDir);
	const targets =
		opts.names.length > 0 ? opts.names.map(name => findInstalled(installed, name, skillsDir)) : installed;
	return installSkillsShSkills(
		{ ...opts, specs: targets.map(target => `${target.source}@${target.skill}`) },
		hooks,
		opts.names.length === 0,
	);
}

/** Delete skills.sh installs. Returns the removed names. */
export async function uninstallSkillsShSkills(opts: {
	names: string[];
	global: boolean;
	cwd: string;
}): Promise<string[]> {
	if (opts.names.length === 0) return [];
	const skillsDir = await getSkillsShDir(opts);
	const installed = await listInstalledIn(skillsDir);
	const targets = opts.names.map(name => findInstalled(installed, name, skillsDir));
	for (const target of targets) await fs.rm(target.dir, { recursive: true, force: true });
	return opts.names;
}
