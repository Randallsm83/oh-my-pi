import { describe, expect, it } from "bun:test";
import { BUILTIN_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import {
	__saveDirsForTests,
	getProjectDir,
	getSSHConfigPath,
	setAgentDir,
	setProjectDir,
	TempDir,
} from "@oh-my-pi/pi-utils";

function completer(name: string) {
	const complete = BUILTIN_SLASH_COMMANDS.find(command => command.name === name)?.getArgumentCompletions;
	if (!complete) throw new Error(`Missing /${name} completions`);
	return complete;
}

const security = completer("security");
const ssh = completer("ssh");
const mcp = completer("mcp");

describe("/security arguments", () => {
	it("completes cloud operations and offers repository options only for start", async () => {
		expect((await security("cl"))?.map(item => item.value)).toEqual(["cloud "]);
		expect((await security("cloud st"))?.map(item => item.value)).toEqual(["cloud start ", "cloud status "]);
		expect((await security("cloud start --repo-id 42 --re"))?.map(item => item.value)).toEqual([
			"cloud start --repo-id 42 --repo-url ",
		]);
		expect((await security("cloud start --lookback a"))?.map(item => item.value)).toEqual([
			"cloud start --lookback all ",
		]);
		expect((await security("cloud pull config-id --"))?.map(item => item.value)).toEqual([
			"cloud pull config-id --credential ",
		]);
	});

	it("keeps repeatable paths available but not inside diff operands or after a plan ID", async () => {
		expect(await security("plan --diff ")).toBeNull();
		expect(await security("plan --diff main ")).toBeNull();
		expect((await security("plan --diff main HEAD --path src --pa"))?.map(item => item.value)).toEqual([
			"plan --diff main HEAD --path src --path ",
		]);
		expect(await security("scan --working-tree --di")).toBeNull();
		expect((await security("scan --ar"))?.map(item => item.value)).toEqual(["scan --archive-existing "]);
		expect(await security("scan secplan_example --")).toBeNull();
	});

	it("completes export formats and finding statuses only at their argument positions", async () => {
		expect(await security("export ")).toBeNull();
		expect((await security("export scan-id --format s"))?.map(item => item.value)).toEqual([
			"export scan-id --format sarif ",
		]);
		expect((await security("disposition scan-id finding-id ac"))?.map(item => item.value)).toEqual([
			"disposition scan-id finding-id accepted_risk ",
		]);
		expect(await security("disposition scan-id finding-id accepted_risk ")).toBeNull();
	});
});

describe("/ssh arguments", () => {
	it("completes host options and removal scopes without repeating options after the caret", async () => {
		expect((await ssh("add box --ho"))?.map(item => item.value)).toEqual(["add box --host "]);
		expect((await ssh("add box --host dev --c"))?.map(item => item.value)).toEqual(["add box --host dev --compat "]);
		expect(await ssh("add box --sc", " --scope user")).toBeNull();
		expect((await ssh("remove box --scope p"))?.map(item => item.value)).toEqual(["remove box --scope project "]);
	});

	it("inserts the removable alias and its scope, not the configured address", async () => {
		using temp = TempDir.createSync("omp-ssh-completion-");
		const restore = __saveDirsForTests();
		const project = getProjectDir();
		try {
			setAgentDir(temp.join("agent"));
			setProjectDir(temp.path());
			await Bun.write(getSSHConfigPath("project"), JSON.stringify({ hosts: { dev: { host: "dev.example" } } }));
			await Bun.write(getSSHConfigPath("user"), JSON.stringify({ hosts: { desk: { host: "desk.example" } } }));
			expect((await ssh("remove de"))?.map(item => item.value).sort()).toEqual([
				"remove desk --scope user ",
				"remove dev ",
			]);
			expect((await ssh("rm de", " --scope user"))?.map(item => item.value)).toEqual(["rm desk"]);
			await Bun.write(getSSHConfigPath("project"), "{");
			expect((await ssh("remove de"))?.map(item => item.value)).toEqual(["remove desk --scope user "]);
		} finally {
			setProjectDir(project);
			restore();
		}
	});
});

describe("/mcp arguments", () => {
	it("keeps transport options separate from the server command and its own flags", async () => {
		expect((await mcp("add tools --"))?.map(item => item.value)).toContain("add tools -- ");
		expect(await mcp("add tools -- node server --sc")).toBeNull();
		expect((await mcp("add tools --", " -- node server --scope"))?.map(item => item.value)).toEqual([
			"add tools --scope",
		]);
		expect((await mcp("add tools --url https://example.org --"))?.map(item => item.label)).not.toContain("--");
		expect((await mcp("add tools --transport s"))?.map(item => item.value)).toEqual(["add tools --transport sse "]);
		expect((await mcp("remove tools --scope u"))?.map(item => item.value)).toEqual(["remove tools --scope user "]);
	});

	it("offers the token flag but never suggests or displays its value", async () => {
		const prefix = "add tools --url https://example.org";
		expect((await mcp(`${prefix} --to`))?.map(item => item.label)).toEqual(["--token"]);
		expect(await mcp(`${prefix} --token `)).toBeNull();
		expect((await mcp(`${prefix} --token secret-input --sc`))?.map(item => item.label)).toEqual(["--scope"]);
	});
});
