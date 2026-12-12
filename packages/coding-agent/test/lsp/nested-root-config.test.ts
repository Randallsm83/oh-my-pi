// A server whose root marker sits below the session cwd (a monorepo package)
// serves files under that marker instead of reporting "no language server".
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import * as syncFs from "node:fs";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { describeMissingServers, getServersForFile, loadConfig } from "@oh-my-pi/pi-coding-agent/lsp/config";
import { resolveEquivalentPath, TempDir } from "@oh-my-pi/pi-utils";

const SERVER = {
	command: process.execPath,
	fileTypes: [".xyz"],
	rootMarkers: ["xyz.project"],
};

describe("nested project roots", () => {
	let tempDir: TempDir | undefined;
	afterEach(() => {
		tempDir?.removeSync();
		tempDir = undefined;
	});

	async function project(): Promise<string> {
		tempDir = TempDir.createSync("omp-lsp-nested-root-");
		const root = tempDir.path();
		await Bun.write(path.join(root, ".omp", "lsp.json"), JSON.stringify({ servers: { "xyz-ls": SERVER } }));
		await Bun.write(path.join(root, "apps", "web", "xyz.project"), "");
		await Bun.write(path.join(root, "apps", "web", "src", "main.xyz"), "");
		await Bun.write(path.join(root, "scripts", "loose.xyz"), "");
		return root;
	}

	test("enables a server for files under a marker below the cwd", async () => {
		const root = await project();
		const config = loadConfig(root);
		expect(config.servers["xyz-ls"]).toBeUndefined();

		const servers = getServersForFile(config, path.join(root, "apps", "web", "src", "main.xyz"));
		expect(servers.map(([name]) => name)).toEqual(["xyz-ls"]);
		expect(config.servers["xyz-ls"]?.resolvedCommand).toBe(process.execPath);
	});

	test("a mounted workspace and its real path select the same nested repository and binary", async () => {
		tempDir = TempDir.createSync("omp-lsp-mounted-");
		const root = await fs.realpath(tempDir.path());
		const workspace = path.join(root, "workspace");
		const alias = path.join(root, "mount");
		const repo = path.join(workspace, "repo");
		const command = "omp-fixture-local-xyz";
		const server = { ...SERVER, command, rootMarkers: ["package.json"] };
		await Bun.write(path.join(workspace, "lsp.json"), JSON.stringify({ servers: { xyz: server } }));
		await fs.symlink(workspace, alias, "junction");
		await fs.mkdir(path.join(repo, ".git"), { recursive: true });
		await Bun.write(path.join(repo, "package.json"), "{}");
		const binary = path.join(repo, "node_modules", ".bin", command);
		await Bun.write(binary, "");
		const config = loadConfig(alias);
		const restricted = loadConfig(alias, { projectConfig: true, localBinaries: false });
		for (const parent of [workspace, alias]) {
			const file = path.join(parent, "repo", "src", "new.xyz");
			expect(getServersForFile(config, file)[0]?.[1]).toMatchObject({
				workspaceRoot: { path: repo },
				resolvedCommand: binary,
			});
			expect(getServersForFile(restricted, file)).toEqual([]);
		}
	});

	test.skipIf(process.platform !== "win32")(
		"a volume mount alias and its drive share a checkout without changing session identity",
		async () => {
			tempDir = TempDir.createSync("omp-lsp-volume-");
			const root = await fs.realpath(tempDir.path());
			const mount = path.join(root, "mount");
			const drive = path.join(root, "drive");
			const repo = path.join(drive, "repo");
			await Bun.write(path.join(mount, "lsp.json"), JSON.stringify({ servers: { xyz: SERVER } }));
			await fs.mkdir(path.join(repo, ".git"), { recursive: true });
			await Bun.write(path.join(repo, "xyz.project"), "");

			// Unlike junctions, Bun's non-native realpathSync leaves a volume mount spelled as the alias.
			const resolver: { native(input: syncFs.PathLike): string } = syncFs.realpathSync;
			const native = resolver.native;
			const volume = spyOn(resolver, "native").mockImplementation(input => {
				if (typeof input === "string" && (input === mount || input.startsWith(mount + path.sep))) {
					return native(drive + input.slice(mount.length));
				}
				return native(input);
			});
			try {
				const config = loadConfig(mount);
				for (const parent of [mount, drive]) {
					const file = path.join(parent, "repo", "missing", "new.xyz");
					expect(getServersForFile(config, file)[0]?.[1].workspaceRoot).toEqual({
						path: repo,
						localBinaries: true,
					});
				}
				expect(resolveEquivalentPath(mount)).toBe(mount);
			} finally {
				volume.mockRestore();
			}
		},
	);

	test("a package in the mounted session uses its local server through both spellings without a nested checkout", async () => {
		tempDir = TempDir.createSync("omp-lsp-mounted-package-");
		const root = await fs.realpath(tempDir.path());
		const workspace = path.join(root, "workspace");
		const alias = path.join(root, "mount");
		const command = "omp-fixture-package-xyz";
		const server = { ...SERVER, command, rootMarkers: ["package.json"] };
		await Bun.write(path.join(workspace, "lsp.json"), JSON.stringify({ servers: { xyz: server } }));
		await fs.symlink(workspace, alias, "junction");
		await Bun.write(path.join(workspace, "scripts", "package.json"), "{}");
		const binary = path.join(workspace, "scripts", "node_modules", ".bin", command);
		await Bun.write(binary, "");
		const config = loadConfig(alias);
		for (const parent of [workspace, alias]) {
			const server = getServersForFile(config, path.join(parent, "scripts", "new.xyz"))[0]?.[1];
			expect(server?.resolvedCommand).toBe(binary);
			expect(server?.workspaceRoot).toBeUndefined();
		}
	});

	test("names the missing marker when no ancestor has one", async () => {
		const root = await project();
		const config = loadConfig(root);
		const loose = path.join(root, "scripts", "loose.xyz");

		expect(getServersForFile(config, loose)).toEqual([]);
		expect(describeMissingServers(config, loose)).toContain("xyz-ls: no xyz.project");
	});

	test("finds a marker created in the cwd after the config loaded, for a relative path", async () => {
		const root = await project();
		const config = loadConfig(root);
		const loose = path.join("scripts", "loose.xyz");
		expect(getServersForFile(config, loose)).toEqual([]);

		await Bun.write(path.join(root, "xyz.project"), "");
		expect(getServersForFile(config, loose).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("finds a marker above a cwd that is a project subdirectory", async () => {
		const root = await project();
		await Bun.write(path.join(root, "xyz.project"), "");
		const cwd = path.join(root, "scripts");
		await Bun.write(path.join(cwd, ".omp", "lsp.json"), JSON.stringify({ servers: { "xyz-ls": SERVER } }));
		const config = loadConfig(cwd);

		expect(getServersForFile(config, path.join(cwd, "loose.xyz")).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("serves a file outside the cwd once its project gains the server's marker", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-later-");
		const root = tempDir.path();
		const other = { command: process.execPath, fileTypes: [".abc"], rootMarkers: ["abc.project"] };
		await Bun.write(
			path.join(root, "session", ".omp", "lsp.json"),
			JSON.stringify({ servers: { "xyz-ls": SERVER, "abc-ls": other } }),
		);
		await Bun.write(path.join(root, "checkout", "abc.project"), "");
		const config = loadConfig(path.join(root, "session"));
		expect(getServersForFile(config, path.join(root, "checkout", "a.abc")).map(([name]) => name)).toEqual(["abc-ls"]);

		const external = path.join(root, "checkout", "src", "main.xyz");
		expect(describeMissingServers(config, external)).toContain("xyz-ls: no xyz.project");
		await Bun.write(path.join(root, "checkout", "xyz.project"), "");
		expect(getServersForFile(config, external).map(([name]) => name)).toEqual(["xyz-ls"]);
	});

	test("finds the marker above a file outside the cwd but never runs that project's local binary", async () => {
		tempDir = TempDir.createSync("omp-lsp-external-root-");
		const root = tempDir.path();
		const server = { command: "xyz-ls", fileTypes: [".xyz"], rootMarkers: ["pyproject.toml"] };
		await Bun.write(
			path.join(root, "session", ".omp", "lsp.json"),
			JSON.stringify({ servers: { "xyz-ls": server } }),
		);
		await Bun.write(path.join(root, "a", "pyproject.toml"), "");
		await Bun.write(path.join(root, "a", ".venv", "bin", "xyz-ls"), "");
		const config = loadConfig(path.join(root, "session"));
		const external = path.join(root, "a", "src", "main.xyz");
		const loose = path.join(root, "loose", "main.xyz");

		// The marker is found (the reason is the binary, not the marker), and the project's `.venv` is not used.
		expect(getServersForFile(config, external)).toEqual([]);
		expect(describeMissingServers(config, external)).toContain("xyz-ls: `xyz-ls` not found on PATH");
		expect(describeMissingServers(config, loose)).toContain("xyz-ls: no pyproject.toml");
	});
});
