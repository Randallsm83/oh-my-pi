import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { InternalUrlRouter } from "@oh-my-pi/pi-coding-agent/internal-urls";
import { getOrFetchMrDiff, resetDefaultGitlabProjectMemoForTests } from "@oh-my-pi/pi-coding-agent/tools/glab-mr";
import { resetForTests as resetCacheForTests } from "@oh-my-pi/pi-coding-agent/tools/github-cache";
import { formatGlabFailure, gitlab } from "@oh-my-pi/pi-coding-agent/utils/gitlab";
import { removeWithRetries } from "@oh-my-pi/pi-utils";

const diffText = `diff --git a/src/one.ts b/src/one.ts
--- a/src/one.ts
+++ b/src/one.ts
@@ -1 +1 @@
-one
+uno
diff --git a/src/two.ts b/src/two.ts
--- a/src/two.ts
+++ b/src/two.ts
@@ -1 +1 @@
-two
+dos
`;
const secondSection = diffText.slice(diffText.indexOf("diff --git a/src/two.ts"));
const updatedDiffText = diffText.replaceAll("src/one.ts", "src/current.ts").replace("-one\n+uno", "-old\n+new");
const baseSha = "a".repeat(40);
const headSha = "b".repeat(40);
const nextSha = "c".repeat(40);
const mrMetadata = {
	sha: headSha,
	diff_refs: { base_sha: baseSha, head_sha: headSha, start_sha: "d".repeat(40) },
	title: "Rename one",
	description: "Update both translations.",
};
const movedMr = { ...mrMetadata, sha: nextSha, diff_refs: { ...mrMetadata.diff_refs, head_sha: nextSha } };
const pin = `?base=${baseSha}&head=${headSha}`;

const ENV_KEYS = [
	"OMP_GITHUB_CACHE_DB",
	"GITLAB_TOKEN",
	"GITLAB_ACCESS_TOKEN",
	"OAUTH_TOKEN",
	"GITLAB_HOST",
	"GITLAB_URI",
	"GITLAB_URL",
	"GL_HOST",
	"GLAB_CONFIG_DIR",
] as const;
const savedEnv: Partial<Record<(typeof ENV_KEYS)[number], string>> = {};
let tempDir: string;

beforeEach(async () => {
	tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "mr-protocol-"));
	for (const key of ENV_KEYS) {
		savedEnv[key] = process.env[key];
		delete process.env[key];
	}
	process.env.OMP_GITHUB_CACHE_DB = path.join(tempDir, "github-cache.db");
	process.env.GITLAB_TOKEN = "test-token";
	process.env.GITLAB_HOST = "gitlab.example.com";
	// Empty dir: no glab config.yml hosts unless a test writes one.
	process.env.GLAB_CONFIG_DIR = tempDir;
	resetCacheForTests();
	InternalUrlRouter.resetForTests();
	resetDefaultGitlabProjectMemoForTests();
});

afterEach(async () => {
	resetCacheForTests();
	InternalUrlRouter.resetForTests();
	resetDefaultGitlabProjectMemoForTests();
	for (const key of ENV_KEYS) {
		if (savedEnv[key] === undefined) delete process.env[key];
		else process.env[key] = savedEnv[key];
	}
	vi.restoreAllMocks();
	await removeWithRetries(tempDir);
});

describe("mr:// diff family", () => {
	it("lists changed files of a nested-group project with per-file mr:// links", async () => {
		stubMrRevision();
		const textSpy = vi.spyOn(gitlab, "text").mockResolvedValue(diffText);

		const resource = await InternalUrlRouter.instance().resolve("mr://gitlab.example.com/acme/platform/api/7/diff");

		expect(resource.contentType).toBe("text/markdown");
		expect(resource.content).toContain("# Merge Request Diff: gitlab.example.com/acme/platform/api!7 (2 files)");
		expect(resource.content).toContain("mr://gitlab.example.com/acme/platform/api/7/diff/1");
		expect(resource.content).toContain("mr://gitlab.example.com/acme/platform/api/7/diff/2");
		const args = textSpy.mock.calls[0]![1] as string[];
		expect(args.slice(0, 5)).toEqual(["mr", "diff", "7", "-R", "https://gitlab.example.com/acme/platform/api"]);
	});

	it("serves full and sliced views from a shared patch and rejects out-of-range indices", async () => {
		stubMrRevision();
		const textSpy = vi.spyOn(gitlab, "text").mockResolvedValue(diffText);
		const router = InternalUrlRouter.instance();
		const base = "mr://gitlab.com/g/p/7/diff";
		const slice = await router.resolve(`${base}/2`);
		expect(slice.content).toBe(secondSection);
		expect(slice.notes?.[0]).toBe("Fetched live");
		const all = await router.resolve(`${base}/all`);
		expect(all.content).toBe(diffText);
		expect(all.notes?.[0]).toMatch(/^Cached:/);
		await expect(router.resolve(`${base}/3`)).rejects.toThrow(/MR has 2 files/);
		expect(textSpy).toHaveBeenCalledTimes(1);
	});

	it("returns live review metadata even when the patch is reused", async () => {
		const options = { cwd: tempDir, project: "gitlab.com/g/p", iid: 7 };
		const metadata = stubMrRevision();
		vi.spyOn(gitlab, "text").mockResolvedValue(diffText);
		const live = await getOrFetchMrDiff(options);
		expect(live.review).toEqual({ baseSha, headSha, title: "Rename one", description: "Update both translations." });
		expect(live.payload).not.toHaveProperty("review");

		metadata.mockResolvedValue({ ...mrMetadata, title: "Revised title", description: null });
		const cached = await getOrFetchMrDiff(options);
		expect(cached.status).toBe("fresh");
		expect(cached.payload.unified).toBe(diffText);
		expect(cached.review).toMatchObject({ baseSha, headSha, title: "Revised title" });
		expect(cached.review?.description).toBeUndefined();
	});

	it("verifies reviews without a cache identity but skips probes for plain uncached reads", async () => {
		delete process.env.GITLAB_TOKEN;
		const metadata = stubMrRevision();
		vi.spyOn(gitlab, "text").mockResolvedValueOnce(diffText).mockResolvedValue(updatedDiffText);
		const lookup = await getOrFetchMrDiff({ cwd: tempDir, project: "gitlab.com/g/p", iid: 7 });
		expect(lookup.status).toBe("disabled");
		expect(lookup.review).toMatchObject({ baseSha, headSha });

		metadata.mockClear();
		const live = await InternalUrlRouter.instance().resolve("mr://gitlab.com/g/p/7/diff/all");
		expect(live.content).toBe(updatedDiffText);
		expect(metadata).not.toHaveBeenCalled();
	});

	it.each([true, false])("keeps pins on linked slices and refuses base or head drift (cache: %s)", async enabled => {
		const settings = Settings.isolated({ "github.cache.enabled": enabled });
		const metadata = stubMrRevision();
		vi.spyOn(gitlab, "text").mockResolvedValue(diffText);
		const router = InternalUrlRouter.instance();
		const url = "mr://gitlab.com/g/p/7/diff";
		const listing = await router.resolve(`${url}${pin}`, { settings });
		expect(listing.content).toContain(`${url}/2${pin}`);
		const slice = await router.resolve(`${url}/2${pin}`, { settings });
		expect(slice.content).toBe(secondSection);
		expect(slice.notes).toContain(`Read all: ${url}/all${pin}`);
		expect((await router.resolve(`${url}/all${pin}`, { settings })).content).toBe(diffText);

		metadata.mockResolvedValue(movedMr);
		await expect(router.resolve(`${url}/2${pin}`, { settings })).rejects.toThrow(/revision changed/i);
		metadata.mockResolvedValue({ ...mrMetadata, diff_refs: { ...mrMetadata.diff_refs, base_sha: nextSha } });
		await expect(router.resolve(`${url}/all${pin}`, { settings })).rejects.toThrow(/revision changed/i);
	});

	it.each([true, false])(
		"does not tie a moving or unverifiable patch to its first probe (cache: %s)",
		async enabled => {
			const settings = Settings.isolated({ "github.cache.enabled": enabled });
			const options = { cwd: tempDir, project: "gitlab.com/g/p", iid: 7, settings };
			const metadata = stubMrRevision();
			vi.spyOn(gitlab, "text")
				.mockImplementationOnce(async () => {
					metadata.mockResolvedValue(movedMr);
					return diffText;
				})
				.mockImplementationOnce(async () => {
					metadata.mockRejectedValue(new Error("revision unavailable"));
					return updatedDiffText;
				});
			await expect(getOrFetchMrDiff(options)).rejects.toThrow(/revision changed/i);
			const unverified = await getOrFetchMrDiff(options);
			expect(unverified.payload.unified).toBe(updatedDiffText);
			expect(unverified.review).toBeUndefined();
		},
	);

	it("refuses pins while GitLab prepares new refs but keeps live diff-only reads available", async () => {
		const metadata = stubMrRevision();
		vi.spyOn(gitlab, "text").mockResolvedValueOnce(diffText).mockResolvedValue(updatedDiffText);
		const router = InternalUrlRouter.instance();
		const url = "mr://gitlab.com/g/p/7/diff/all";
		expect((await router.resolve(`${url}${pin}`)).content).toBe(diffText);
		metadata.mockResolvedValue({ ...mrMetadata, sha: nextSha });
		await expect(router.resolve(`${url}${pin}`)).rejects.toThrow(/could not be verified/i);
		metadata.mockResolvedValue({ sha: headSha, diff_refs: null });
		await expect(router.resolve(`${url}${pin}`)).rejects.toThrow(/could not be verified/i);
		expect((await router.resolve(url)).content).toBe(updatedDiffText);
	});

	it("rejects incomplete, abbreviated and ambiguous pins instead of reading the live diff", async () => {
		const router = InternalUrlRouter.instance();
		stubMrRevision();
		vi.spyOn(gitlab, "text").mockResolvedValue(diffText);
		const queries = [`?base=${baseSha}`, `?head=${headSha}`, `?base=a&head=${headSha}`, `${pin}&head=${nextSha}`];
		for (const query of queries) {
			await expect(router.resolve(`mr://gitlab.com/g/p/7/diff/1${query}`)).rejects.toThrow(
				/invalid mr:\/\/ diff revision/i,
			);
		}
	});

	it("refreshes the patch when the live refs change", async () => {
		const project = "gitlab.example.com/acme/api";
		let metadata = mrMetadata;
		vi.spyOn(gitlab, "json").mockImplementation(async (_cwd, args) => {
			if (args.join(" ") !== "api --hostname gitlab.example.com projects/acme%2Fapi/merge_requests/7") {
				throw new Error(`Unexpected glab json call: ${args.join(" ")}`);
			}
			return metadata as never;
		});
		const textSpy = vi.spyOn(gitlab, "text").mockResolvedValueOnce(diffText).mockResolvedValueOnce(updatedDiffText);
		const router = InternalUrlRouter.instance();
		const liveUrl = `mr://${project}/7/diff`;
		await router.resolve(liveUrl);

		metadata = movedMr;
		const updated = await router.resolve(liveUrl);

		expect(updated.content).toContain("src/current.ts");
		expect(textSpy).toHaveBeenCalledTimes(2);
	});

	it("resolves the short form against the project glab reports for the session cwd", async () => {
		const repoDir = path.join(tempDir, "repo");
		vi.spyOn(gitlab, "json").mockImplementation(async (cwd, args) => {
			if (args[0] === "repo") {
				if (cwd !== repoDir) throw new Error("not a git repository");
				return { web_url: "https://git.own.example/acme/platform/api" } as never;
			}
			return mrMetadata as never;
		});
		vi.spyOn(gitlab, "text").mockResolvedValue(diffText);

		const router = InternalUrlRouter.instance();
		const direct = await router.resolve("mr://7/diff", { cwd: repoDir });
		expect(direct.content).toContain("# Merge Request Diff: git.own.example/acme/platform/api!7 (2 files)");

		const context = { cwd: tempDir, activeRepoRoot: repoDir };
		await expect(router.resolve("mr://git.own.example/acme/platform/api/7/diff", context)).rejects.toThrow(
			/Refusing to send GitLab token environment variables/,
		);
		const fromWrapper = await router.resolve("mr://7/diff", context);
		expect(fromWrapper.content).toBe(direct.content);
	});

	it("rejects URLs without a group/project pair, invalid host, or plain host", async () => {
		const textSpy = vi.spyOn(gitlab, "text").mockResolvedValue(diffText);
		const router = InternalUrlRouter.instance();

		for (const suffix of [
			"gitlab.com",
			"gitlab.com/g/7/diff",
			"gitlab.com@evil.example/g/p/7/diff",
			"evil%1B%5D8%3B%3B.example/g/p/7/diff",
		]) {
			await expect(router.resolve(`mr://${suffix}`)).rejects.toThrow(/Invalid mr:\/\/ URL/);
		}
		expect(textSpy).not.toHaveBeenCalled();
	});

	it("retries without --raw when the instance has no raw diff endpoint", async () => {
		stubMrRevision();
		const textSpy = vi
			.spyOn(gitlab, "text")
			.mockRejectedValueOnce(new Error("could not obtain raw diff: 404 Not Found"))
			.mockResolvedValueOnce(diffText);

		const resource = await InternalUrlRouter.instance().resolve("mr://gitlab.com/g/p/7/diff");

		expect(resource.content).toContain("(2 files)");
		expect(textSpy).toHaveBeenCalledTimes(2);
		expect(textSpy.mock.calls[0]![1]).toContain("--raw");
		expect(textSpy.mock.calls[1]![1]).not.toContain("--raw");
	});

	it("fails with an upgrade hint instead of parsing an old glab's header-less diff", async () => {
		stubMrRevision();
		const textSpy = vi.spyOn(gitlab, "text").mockRejectedValue(new Error("unknown flag: --raw"));

		await expect(InternalUrlRouter.instance().resolve("mr://gitlab.com/g/p/7/diff")).rejects.toThrow(
			/too old for `glab mr diff --raw`/,
		);
		expect(textSpy).toHaveBeenCalledTimes(1);
	});

	it("keeps env tokens away from hosts the user has not configured", async () => {
		const textSpy = vi.spyOn(gitlab, "text").mockResolvedValue(diffText);
		vi.spyOn(gitlab, "json").mockResolvedValue({ web_url: "https://git.own.example/team/app" });
		const router = InternalUrlRouter.instance();
		const context = { cwd: tempDir };

		await expect(router.resolve("mr://attacker.example/a/b/1/diff", context)).rejects.toThrow(
			/Refusing to send GitLab token environment variables to attacker\.example/,
		);
		expect(textSpy).not.toHaveBeenCalled();

		const ownCheckout = await router.resolve("mr://git.own.example/team/app/1/diff", context);
		expect(ownCheckout.content).toContain("(2 files)");

		await Bun.write(path.join(tempDir, "config.yml"), "hosts:\n    git.corp.example:\n        token: stored\n");
		const configured = await router.resolve("mr://git.corp.example/a/b/1/diff", context);
		expect(configured.content).toContain("(2 files)");

		delete process.env.GITLAB_TOKEN;
		const withoutEnvToken = await router.resolve("mr://other.example/a/b/1/diff", context);
		expect(withoutEnvToken.content).toContain("(2 files)");
	});
});

const spyGitlabJson = (handler: (cwd: string, args: string[]) => Promise<unknown>) =>
	vi.spyOn(gitlab, "json").mockImplementation((cwd, args) => handler(cwd, args) as Promise<never>);

const stubMrRevision = () => vi.spyOn(gitlab, "json").mockResolvedValue(mrMetadata);

describe("mr:// list and single-MR views", () => {
	const sampleMr = {
		id: 1001,
		iid: 7,
		title: "Add GitLab MR protocol support",
		description: "Full overview with discussions.",
		state: "opened",
		draft: false,
		source_branch: "feat/mr",
		target_branch: "main",
		detailed_merge_status: "mergeable",
		has_conflicts: false,
		blocking_discussions_resolved: false,
		author: { username: "alice", name: "Alice" },
		assignees: [{ username: "alice", name: "Alice" }],
		reviewers: [{ username: "bob", name: "Bob" }],
		labels: ["enhancement"],
		head_pipeline: { id: 99, status: "running", web_url: "https://gitlab.example.com/acme/api/-/pipelines/99" },
		web_url: "https://gitlab.example.com/acme/api/-/merge_requests/7",
		created_at: "2026-04-01T00:00:00Z",
		updated_at: "2026-04-02T00:00:00Z",
	};

	const sampleDiscussions = [
		{
			id: "disc1111aaaa2222bbbb3333cccc4444dddd5555",
			notes: [
				{
					id: 10,
					body: "Please handle empty input.",
					author: { username: "bob" },
					created_at: "2026-04-01T10:00:00Z",
					system: false,
					resolvable: true,
					resolved: false,
					position: { new_path: "src/app.ts", new_line: 42 },
				},
			],
		},
		{
			id: "disc2222aaaa2222bbbb3333cccc4444dddd5555",
			notes: [
				{
					id: 11,
					body: "Looks good now.",
					author: { username: "bob" },
					created_at: "2026-04-01T11:00:00Z",
					system: false,
					resolvable: true,
					resolved: true,
				},
			],
		},
		{
			id: "disc3333aaaa2222bbbb3333cccc4444dddd5555",
			notes: [
				{
					id: 12,
					body: "assigned to @alice",
					author: { username: "alice" },
					created_at: "2026-04-01T09:00:00Z",
					system: true,
				},
			],
		},
	];

	it("resolves mr://<host>/<group>/<project>/<iid>, caches it, and filters ?unresolved=1 from cache", async () => {
		const jsonSpy = spyGitlabJson(async (_cwd, args) => {
			const endpoint = args.find(arg => arg.startsWith("projects/"));
			if (endpoint === "projects/acme%2Fapi/merge_requests/7") return sampleMr;
			if (endpoint === "projects/acme%2Fapi/merge_requests/7/approvals") {
				return { approvals_required: 2, approved_by: [{ user: { username: "bob" } }] };
			}
			if (endpoint === "projects/acme%2Fapi/merge_requests/7/discussions") return sampleDiscussions;
			throw new Error(`Unexpected glab json call: ${args.join(" ")}`);
		});

		const router = InternalUrlRouter.instance();
		const first = await router.resolve("mr://gitlab.example.com/acme/api/7");
		expect(first.notes).toContain("Fetched live");
		expect(first.notes).toContain("Diff: mr://gitlab.example.com/acme/api/7/diff");
		expect(first.content).toContain("# Merge Request !7: Add GitLab MR protocol support");
		expect(first.content).toContain("Approvals: 1 / 2 required (@bob)");
		expect(first.content).toContain("[UNRESOLVED] Discussion `disc1111aaaa2222bbbb3333cccc4444dddd5555` (disc1111)");
		expect(first.content).toContain("Location: src/app.ts:42");
		expect(first.content).toContain("[RESOLVED] Discussion `disc2222aaaa2222bbbb3333cccc4444dddd5555`");
		expect(first.content).not.toContain("assigned to @alice");

		const unresolvedOnly = await router.resolve("mr://gitlab.example.com/acme/api/7?unresolved=1");
		expect(unresolvedOnly.notes?.[0]).toMatch(/^Cached:/);
		expect(unresolvedOnly.content).toContain("Please handle empty input.");
		expect(unresolvedOnly.content).not.toContain("Looks good now.");
		expect(jsonSpy).toHaveBeenCalledTimes(3);
	});

	it("skips discussions API when ?comments=0 is passed", async () => {
		const jsonSpy = spyGitlabJson(async (_cwd, args) => {
			const endpoint = args.find(arg => arg.startsWith("projects/"));
			if (endpoint === "projects/acme%2Fapi/merge_requests/7") return sampleMr;
			if (endpoint === "projects/acme%2Fapi/merge_requests/7/approvals")
				return { approvals_required: 1, approved_by: [] };
			throw new Error(`Unexpected glab json call: ${args.join(" ")}`);
		});

		const resource = await InternalUrlRouter.instance().resolve("mr://gitlab.example.com/acme/api/7?comments=0");
		expect(resource.notes).toContain("Comments disabled");
		expect(resource.content).not.toContain("## Discussions");
		expect(jsonSpy).toHaveBeenCalledTimes(2);
	});

	it("lists MRs for bare mr:// and explicit mr://<host>/<group>/<project> with query filters", async () => {
		const jsonSpy = spyGitlabJson(async (_cwd, args) => {
			if (args[0] === "repo" && args[1] === "view") {
				return { web_url: "https://gitlab.example.com/acme/api" };
			}
			if (args[0] === "api") {
				return [sampleMr];
			}
			throw new Error(`Unexpected glab json call: ${args.join(" ")}`);
		});

		const router = InternalUrlRouter.instance();
		const bare = await router.resolve("mr://", { cwd: tempDir });
		expect(bare.content).toContain("# Merge Requests in gitlab.example.com/acme/api (opened, up to 30)");
		expect(bare.content).toContain("mr://gitlab.example.com/acme/api/7");

		const filtered = await router.resolve("mr://gitlab.example.com/acme/api?state=merged&limit=5&author=alice");
		expect(filtered.content).toContain("# Merge Requests in gitlab.example.com/acme/api (merged, up to 5)");
		const lastArgs = jsonSpy.mock.calls.at(-1)![1] as string[];
		expect(lastArgs).toContain("state=merged");
		expect(lastArgs).toContain("per_page=5");
		expect(lastArgs).toContain("author_username=alice");
	});

	it("rejects invalid ?state= on mr:// listing", async () => {
		await expect(
			InternalUrlRouter.instance().resolve("mr://gitlab.example.com/acme/api?state=bogus"),
		).rejects.toThrow(/Invalid mr:\/\/ list state 'bogus'/);
	});

	it("handles projects named 'diff' for both list and single MR URLs and preserves single-label hosts", async () => {
		process.env.GITLAB_HOST = "gitlab";
		const hostsSeen: string[] = [];
		spyGitlabJson(async (_cwd, args) => {
			const hostIdx = args.indexOf("--hostname");
			if (hostIdx >= 0) hostsSeen.push(args[hostIdx + 1]!);
			const endpoint = args.find(arg => arg.startsWith("projects/")) ?? "";
			if (endpoint === "projects/acme%2Fdiff/merge_requests") return [sampleMr];
			if (endpoint.endsWith("/merge_requests/7")) return sampleMr;
			if (endpoint.endsWith("/approvals")) return { approvals_required: 0, approved_by: [] };
			if (endpoint.endsWith("/discussions")) return [];
			throw new Error(`Unexpected glab json call: ${args.join(" ")}`);
		});

		const router = InternalUrlRouter.instance();
		const diffList = await router.resolve("mr://gitlab.com/acme/diff");
		expect(diffList.content).toContain("# Merge Requests in gitlab.com/acme/diff");

		const diffSingle = await router.resolve("mr://gitlab.com/acme/diff/7");
		expect(diffSingle.content).toContain("# Merge Request !7:");

		const singleLabel = await router.resolve("mr://gitlab/acme/api/7");
		expect(singleLabel.content).toContain("# Merge Request !7:");
		expect(hostsSeen).toContain("gitlab");
	});

	it("surfaces host-specific glab auth login guidance on OAuth invalid_grant errors", async () => {
		delete process.env.GITLAB_TOKEN;
		delete process.env.GITLAB_HOST;
		vi.spyOn(gitlab, "run").mockResolvedValue({
			exitCode: 1,
			stdout: "",
			stderr: 'oauth2: "invalid_grant" "The provided authorization grant is invalid, expired, revoked"',
		});

		await expect(InternalUrlRouter.instance().resolve("mr://gitlab.example.com/acme/api/7/diff")).rejects.toThrow(
			"GitLab CLI is not authenticated for gitlab.example.com. Run `glab auth login --hostname gitlab.example.com`.",
		);
	});

	it("extracts host from -R repo URL when glab mr diff fails with invalid_grant", async () => {
		delete process.env.GITLAB_TOKEN;
		delete process.env.GITLAB_HOST;
		stubMrRevision();
		vi.spyOn(gitlab, "run").mockResolvedValue({
			exitCode: 1,
			stdout: "",
			stderr: 'oauth2: "invalid_grant"',
		});

		await expect(InternalUrlRouter.instance().resolve("mr://gitlab.example.com/acme/api/7/diff")).rejects.toThrow(
			"GitLab CLI is not authenticated for gitlab.example.com. Run `glab auth login --hostname gitlab.example.com`.",
		);
	});

	it("formats OAuth invalid_grant failures using stderr URL, generic fallback, or raw non-auth errors", () => {
		delete process.env.GITLAB_HOST;
		expect(
			formatGlabFailure(
				["repo", "view", "-F", "json"],
				"",
				'Post "https://gitlab.example.com/oauth/token": oauth2: "invalid_grant"',
			),
		).toBe(
			"GitLab CLI is not authenticated for gitlab.example.com. Run `glab auth login --hostname gitlab.example.com`.",
		);

		expect(formatGlabFailure(["repo", "view", "-F", "json"], "", 'oauth2: "invalid_grant"')).toBe(
			"GitLab CLI is not authenticated. Run `glab auth login`.",
		);

		expect(formatGlabFailure(["api", "projects/1"], "", "404 Not Found")).toBe("404 Not Found");
	});
});
