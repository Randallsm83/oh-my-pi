import { expect, test } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils/temp";
import { cases } from "../scripts/review-eval/fixtures";
import { key } from "../scripts/review-eval/key";

const routing = `import { route } from "./route.js";
import { preview } from "./preview.js";
const pending = ["box"];
const bins = [];
const result = route("west", pending, bins);
process.stdout.write(JSON.stringify([preview("west"), result, pending, bins]));`;

const tickets = `import "./desk.test.js";
import { open } from "./desk.js";
import { tickets } from "./store.js";
let response;
try { response = JSON.parse(open("Lift")); } catch (error) { response = error.name; }
process.stdout.write(JSON.stringify([response, tickets.length]));`;

const labels = `import { edit } from "./editor.js";
const labels = ["old"];
const errors = [];
try { edit(labels, "replace", [" "]); } catch (error) { errors.push(error.name); }
try { edit(labels, "append", ["new", " "]); } catch (error) { errors.push(error.name); }
process.stdout.write(JSON.stringify([labels, errors]));`;

const printing = `import { print } from "./print.js";
const jobs = [];
const keys = new Set();
let attempts = 0;
await print({ id: "p1", pages: 4 }, async (job, key) => {
  if (!key || !keys.has(key)) jobs.push(job.id);
  keys.add(key);
  if (++attempts === 1) throw Object.assign(new Error(), { code: "TIMEOUT" });
});
let rejection;
try {
  await print({ id: "p2" }, () => Promise.reject(null));
} catch (error) {
  rejection = error === null ? "original" : "masked";
}
process.stdout.write(JSON.stringify([attempts, jobs, rejection]));`;

const lending = `import { quote, borrow } from "./loans.js";
import { stock } from "./stock.js";
const estimate = quote(10, 0);
const rejected = borrow(10, 0);
const accepted = borrow(10, 4);
process.stdout.write(JSON.stringify([estimate, rejected, accepted, stock]));`;

const recording = `import { record } from "./record.js";
const samples = [[3, 8], [5, 9]];
const immediate = [];
const buffered = [];
record(samples, { write(frame) { immediate.push([...frame]); } });
record(samples, { write(frame) { buffered.push(frame); } });
process.stdout.write(JSON.stringify([immediate, buffered.map(frame => [...frame])]));`;

const probes: Record<string, [string, unknown]> = {
	v7n: [routing, [null, 422, [], []]],
	k3p: [routing, [null, 422, ["box"], []]],
	d8w: [tickets, ["TypeError", 1]],
	s4j: [tickets, [{ ok: true, number: "2" }, 2]],
	r2f: [
		labels,
		[
			["old", "new"],
			["RangeError", "RangeError"],
		],
	],
	h6c: [labels, [["old"], ["RangeError", "RangeError"]]],
	x9m: [printing, [2, ["p1", "p1"], "original"]],
	b5t: [printing, [2, ["p1"], "original"]],
	n8q: [lending, [null, null, 14, { available: 1, dueDates: [14] }]],
	p4a: [
		recording,
		[
			[
				[3, 8],
				[5, 9],
			],
			[
				[5, 9],
				[5, 9],
			],
		],
	],
	w2e: [lending, [null, null, 14, { available: 0, dueDates: [14] }]],
	f7u: [
		recording,
		[
			[
				[3, 8],
				[5, 9],
			],
			[
				[3, 8],
				[5, 9],
			],
		],
	],
};

test("every blind review has exactly one scoring entry and executable probe", () => {
	const ids = cases.map(item => item.id).sort();
	expect(ids).toEqual(Object.keys(key).sort());
	expect(ids).toEqual(Object.keys(probes).sort());
});

for (const { id, context, diff } of cases) {
	test(`review ${id}: applying the supplied patch reproduces the scored outcome`, async () => {
		using dir = TempDir.createSync("review-fixture-");
		for (const block of context.split(/^\/\/ (?=[\w.-]+\.js$)/m).slice(1)) {
			const end = block.indexOf("\n");
			await Bun.write(dir.join(block.slice(0, end)), block.slice(end + 1));
		}
		// Each fixture hunk spans the whole base file. Let git validate and apply the actual patch.
		for (const patch of diff
			.trimEnd()
			.split(/^diff --git a\//m)
			.slice(1)) {
			const file = patch.slice(0, patch.indexOf(" "));
			const lines = patch.split("\n").slice(4);
			const base = lines.filter(line => line.startsWith(" ") || line.startsWith("-")).map(line => line.slice(1));
			await Bun.write(dir.join(file), `${base.join("\n")}\n`);
		}
		const cwd = dir.path();
		const apply = Bun.spawnSync(["git", "apply", "-"], { cwd, stdin: Buffer.from(diff) });
		expect(apply.exitCode, apply.stderr.toString()).toBe(0);
		const [source, expected] = probes[id];
		const run = Bun.spawnSync([process.execPath, "-e", source], { cwd });
		expect(run.exitCode, run.stderr.toString()).toBe(0);
		expect(JSON.parse(run.stdout.toString())).toEqual(expected);
	});
}
