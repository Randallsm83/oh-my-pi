import { describe, expect, it } from "bun:test";
import { YAML } from "bun";
import * as path from "node:path";
import { BUILTIN_DEFAULTS_PROVIDER_ID, type Rule } from "@oh-my-pi/pi-coding-agent/capability/rule";
import { bucketRules } from "@oh-my-pi/pi-coding-agent/capability/rule-buckets";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { TtsrManager } from "@oh-my-pi/pi-coding-agent/export/ttsr";
import { cfgTtsrDisabledRules } from "@oh-my-pi/pi-coding-agent/export/ttsr-settings";
import { Snowflake, TempDir } from "@oh-my-pi/pi-utils";

function source(provider: string): Rule["_source"] {
	return { provider, providerName: provider, path: "/tmp/rule.md", level: "user" };
}

function makeRule(partial: Partial<Rule>): Rule {
	return { name: "rule", path: "/tmp/rule.md", content: "body", _source: source("native"), ...partial };
}

describe("bucketRules", () => {
	it("replaces an edited TTSR rule while preserving its injection state", () => {
		const mgr = new TtsrManager({
			enabled: true,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "after-gap",
			repeatGap: 0,
		});
		const original = makeRule({ name: "guard", condition: ["OLD"], content: "old content" });
		bucketRules([original], mgr);
		mgr.markInjected([original]);

		const updated = makeRule({ name: "guard", condition: ["NEW"], content: "new content" });
		bucketRules([updated], mgr, { replaceTtsrRules: true });

		expect(mgr.getInjectedRuleNames()).toEqual(["guard"]);
		expect(mgr.getRules()).toEqual([updated]);
		expect(mgr.checkDelta("OLD", { source: "text" })).toEqual([]);
		mgr.resetBuffer();
		expect(mgr.checkDelta("NEW", { source: "text" })).toEqual([updated]);
	});

	it("removes stale TTSR registrations and injection state after rename or deletion", () => {
		const mgr = new TtsrManager();
		const original = makeRule({ name: "old-guard", condition: ["OLD"] });
		bucketRules([original], mgr);
		mgr.markInjected([original]);

		const renamed = makeRule({ name: "new-guard", condition: ["NEW"] });
		bucketRules([renamed], mgr, { replaceTtsrRules: true });

		expect(mgr.getRules()).toEqual([renamed]);
		expect(mgr.getInjectedRuleNames()).toEqual([]);
		expect(mgr.checkDelta("OLD", { source: "text" })).toEqual([]);
		mgr.resetBuffer();
		expect(mgr.checkDelta("NEW", { source: "text" })).toEqual([renamed]);

		mgr.markInjected([renamed]);
		bucketRules([], mgr, { replaceTtsrRules: true });

		expect(mgr.hasRules()).toBe(false);
		expect(mgr.getInjectedRuleNames()).toEqual([]);
		expect(mgr.checkDelta("NEW", { source: "text" })).toEqual([]);
	});

	it("registers an ast-only rule as TTSR and excludes it from rulebook/always buckets", () => {
		const mgr = new TtsrManager();
		const ttsr = makeRule({ name: "no-console", astCondition: ["console.log($A)"], description: "blocks console" });

		const { rulebookRules, alwaysApplyRules } = bucketRules([ttsr], mgr);

		expect(rulebookRules).toHaveLength(0);
		expect(alwaysApplyRules).toHaveLength(0);
		expect(mgr.hasRules()).toBe(true);
		expect(mgr.hasAstRules()).toBe(true);
	});

	it("registers a question-only rule as judged TTSR that never matches the stream", () => {
		const mgr = new TtsrManager();
		const judged = makeRule({
			name: "honest-tests",
			question: "Does the reply claim tests pass?",
			condition: ["tests pass"],
			description: "no unverified claims",
		});

		const { rulebookRules, alwaysApplyRules } = bucketRules([judged], mgr);

		expect(rulebookRules).toHaveLength(0);
		expect(alwaysApplyRules).toHaveLength(0);
		expect(mgr.hasJudgedRules()).toBe(true);
		// Its condition only gates the question; streamed text never interrupts.
		expect(mgr.checkDelta("all tests pass", { source: "text" })).toEqual([]);
	});

	it("splits non-TTSR rules into always-apply and rulebook by metadata", () => {
		const mgr = new TtsrManager();
		const sticky = makeRule({ name: "sticky", alwaysApply: true, description: "sticky desc" });
		const book = makeRule({ name: "book", description: "rulebook desc" });
		const orphan = makeRule({ name: "orphan" });

		const { rulebookRules, alwaysApplyRules } = bucketRules([sticky, book, orphan], mgr);

		expect(alwaysApplyRules.map(r => r.name)).toEqual(["sticky"]);
		expect(rulebookRules.map(r => r.name)).toEqual(["book"]);
		expect(mgr.hasRules()).toBe(false);
	});

	it("trims disabledRules entries and excludes matching rules from all buckets", () => {
		const mgr = new TtsrManager();
		const stream = makeRule({ name: "stream", condition: ["FORBIDDEN"], description: "guard" });
		const book = makeRule({ name: "book", description: "look up" });
		const sticky = makeRule({ name: "sticky", alwaysApply: true });
		const buckets = bucketRules([stream, book, sticky], mgr, { disabledRules: [" book ", "stream", "", "sticky"] });
		expect(buckets.rulebookRules).toEqual([]);
		expect(buckets.alwaysApplyRules).toEqual([]);
		expect(mgr.getRules()).toEqual([]);
	});

	it("drops app rules from every bucket on F-to-C reload and restores them on C-to-F", async () => {
		using tempDir = TempDir.createSync("scoped-rules-");
		const rules = [
			makeRule({ name: "comfy-ttsr", condition: ["COMFY"] }),
			makeRule({ name: "general-ttsr", condition: ["GENERAL"] }),
			makeRule({ name: "comfy-always", alwaysApply: true }),
			makeRule({ name: "general-always", alwaysApply: true }),
			makeRule({ name: "comfy-book", description: "App rule" }),
			makeRule({ name: "general-book", description: "General rule" }),
		];
		const id = Snowflake.next();
		const fCwd = `F:/scope-${id}`;
		const cCwd = `C:/scope-${id}`;
		const overlayPath = path.resolve(tempDir.join("scope.yml"));
		await Bun.write(
			overlayPath,
			YAML.stringify({
				ttsr: {
					disabledRules: [{ excludePathPrefixes: ["F:/"], rules: ["comfy-ttsr", "comfy-always", "comfy-book"] }],
				},
			}),
		);
		const settings = await Settings.loadIsolated({
			cwd: fCwd,
			agentDir: path.resolve(tempDir.join("agent")),
			inMemory: true,
			configFiles: [overlayPath],
		});
		const manager = new TtsrManager();

		for (const cwd of [fCwd, cCwd, fCwd]) {
			await settings.reloadForCwd(cwd);
			const buckets = bucketRules(rules, manager, {
				disabledRules: cfgTtsrDisabledRules.get(settings),
				replaceTtsrRules: true,
			});
			expect(manager.getRules().map(rule => rule.name)).toEqual(
				cwd === fCwd ? ["comfy-ttsr", "general-ttsr"] : ["general-ttsr"],
			);
			expect(buckets.alwaysApplyRules.map(rule => rule.name)).toEqual(
				cwd === fCwd ? ["comfy-always", "general-always"] : ["general-always"],
			);
			expect(buckets.rulebookRules.map(rule => rule.name)).toEqual(
				cwd === fCwd ? ["comfy-book", "general-book"] : ["general-book"],
			);
		}
	});

	it.each([false, undefined])("filters builtin defaults according to builtinRules=%s", builtinRules => {
		const mgr = new TtsrManager();
		const builtin = makeRule({ name: "builtin", condition: ["A"], _source: source(BUILTIN_DEFAULTS_PROVIDER_ID) });
		const user = makeRule({ name: "user", condition: ["B"] });
		bucketRules([builtin, user], mgr, { builtinRules });
		expect(mgr.checkDelta("A", { source: "text" })).toEqual(builtinRules === false ? [] : [builtin]);
		mgr.resetBuffer();
		expect(mgr.checkDelta("B", { source: "text" })).toEqual([user]);
	});

	it("falls condition rules through to the rulebook when ttsr is disabled on the manager", () => {
		const mgr = new TtsrManager({
			enabled: false,
			contextMode: "discard",
			interruptMode: "always",
			repeatMode: "once",
			repeatGap: 10,
		});
		const ttsr = makeRule({ name: "no-foo", condition: ["FORBIDDEN"], description: "blocks foo" });

		const { rulebookRules, alwaysApplyRules } = bucketRules([ttsr], mgr);

		// Manager refused to register; condition rule degrades to its rulebook shape.
		expect(mgr.hasRules()).toBe(false);
		expect(mgr.checkDelta("contains FORBIDDEN token", { source: "text" })).toEqual([]);
		expect(alwaysApplyRules.map(r => r.name)).toEqual([]);
		expect(rulebookRules.map(r => r.name)).toEqual(["no-foo"]);
	});
});

describe("bucketRules agent scoping", () => {
	it.each([
		[["scout"], "scout", true],
		[["scout"], "main", false],
		[["main"], "main", true],
		[["foreman-*"], "foreman-alpha", true],
		[["foreman-*"], "foreman", false],
		[undefined, "scout", true],
		[["scout"], undefined, true],
		[["scout"], " Scout ", true],
	])("scopes TTSR rules for %j to agent %s: %s", (agents, agentName, registered) => {
		const rule = makeRule({ condition: ["FORBIDDEN"], description: "guard", agents });
		const manager = new TtsrManager();
		const { rulebookRules, alwaysApplyRules } = bucketRules([rule], manager, { agentName });
		expect(manager.checkDelta("FORBIDDEN", { source: "text" })).toEqual(registered ? [rule] : []);
		expect(rulebookRules).toEqual([]);
		expect(alwaysApplyRules).toEqual([]);
	});

	it.each(["scout", "main"])("gates the always-apply bucket for %s", agentName => {
		const rule = makeRule({ alwaysApply: true, agents: ["scout"] });
		const { alwaysApplyRules } = bucketRules([rule], new TtsrManager(), { agentName });
		expect(alwaysApplyRules).toEqual(agentName === "scout" ? [rule] : []);
	});
});
