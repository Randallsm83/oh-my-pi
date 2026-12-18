import { describe, expect, it } from "bun:test";
import { diffServerIdentity, type LspServerParams, muxServerKey } from "@oh-my-pi/pi-coding-agent/lsp/mux/protocol";

const base: LspServerParams = {
	command: "typescript-language-server",
	args: ["--stdio"],
	cwd: "/workspace/project",
};

const typescript = { settings: {}, watchFiles: true };

describe("muxServerKey", () => {
	it("keeps the original unit key for clients without TypeScript multiplexing", () => {
		const legacy = '["typescript-language-server",["--stdio"],"/workspace/project",{},{}]';
		expect(muxServerKey(base)).toBe(`sha256:${Bun.SHA256.hash(legacy, "hex")}`);
	});

	it.each<[string, Partial<LspServerParams>, Partial<LspServerParams>]>([
		["equal-by-value args", {}, { args: [...base.args] }],
		["env key order", { env: { A: "1", B: "2" } }, { env: { B: "2", A: "1" } }],
		["an absent env and an empty one", {}, { env: {} }],
		[
			"initialization option key order at every depth",
			{ initializationOptions: { a: 1, nested: { x: 1, y: 2 } } },
			{ initializationOptions: { nested: { y: 2, x: 1 }, a: 1 } },
		],
		["absent initialization options and the empty options the client sends", {}, { initializationOptions: {} }],
		[
			"TypeScript settings key order",
			{ typescript: { ...typescript, settings: { format: { tabSize: 3, insertSpaces: false } } } },
			{ typescript: { ...typescript, settings: { format: { insertSpaces: false, tabSize: 3 } } } },
		],
	])("ignores %s", (_label, a, b) => {
		expect(muxServerKey({ ...base, ...a })).toBe(muxServerKey({ ...base, ...b }));
	});

	// The registry reuses a server purely by key: incompatible clients need different processes.
	it.each<[string, Partial<LspServerParams>, Partial<LspServerParams>]>([
		["command", {}, { command: "rust-analyzer" }],
		["cwd", {}, { cwd: "/workspace/other" }],
		["args only", {}, { args: ["--stdio", "--log-level", "4"] }],
		["split and joined arguments", { args: ["--log-level", "4"] }, { args: ["--log-level 4"] }],
		["env only", {}, { env: { NODE_OPTIONS: "--max-old-space-size=8192" } }],
		["exclusive vs shared TypeScript sessions", {}, { typescript }],
		["TypeScript watch capabilities", { typescript }, { typescript: { ...typescript, watchFiles: false } }],
		["TypeScript language ID", { typescript }, { typescript: { ...typescript, languageId: "javascript" } }],
	])("separates servers by %s", (_label, a, b) => {
		expect(muxServerKey({ ...base, ...a })).not.toBe(muxServerKey({ ...base, ...b }));
	});

	it("isolates different TypeScript settings and reports only the changed path", () => {
		const secret = "secret-language-server-token";
		const a = { ...base, typescript: { ...typescript, settings: { plugin: { token: secret } } } };
		const b = { ...base, typescript: { ...typescript, settings: { plugin: { token: "other" } } } };
		expect(muxServerKey(a)).not.toBe(muxServerKey(b));
		expect(muxServerKey(a)).not.toContain(secret);
		expect(diffServerIdentity(a, b)).toEqual({ fields: ["typescript"], keys: ["typescript.settings.plugin.token"] });
	});

	it("does not expose environment values in the externally visible key", () => {
		const secret = "secret-language-server-token";
		expect(muxServerKey({ ...base, env: { LANGUAGE_SERVER_TOKEN: secret } })).not.toContain(secret);
	});
});
