import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { getAgentDir } from "@oh-my-pi/pi-utils";

const OVERLAY = path.join(getAgentDir(), "incognito.yml");

describe("parseArgs — --incognito flag", () => {
	it("does not save the session, stays off other providers, and consumes no value", () => {
		expect(parseArgs(["--incognito", "prompt"])).toMatchObject({
			noSession: true,
			offline: true,
			config: [OVERLAY],
			messages: ["prompt"],
		});
	});

	it.each([[["--incognito", "--config", "mine.yml"]], [["--config", "mine.yml", "--incognito"]]])(
		"loads incognito.yml after every other overlay: %p",
		argv => {
			expect(parseArgs(argv).config).toEqual(["mine.yml", OVERLAY]);
		},
	);

	it("leaves an ordinary launch saved, with no overlay", () => {
		const args = parseArgs(["prompt"]);
		expect(args.noSession).toBeUndefined();
		expect(args.offline).toBeUndefined();
		expect(args.config).toBeUndefined();
	});
});
