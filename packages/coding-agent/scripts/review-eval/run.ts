/** Run with one fixture ID. Exchange one JSON line per request/reply with a stateless, tool-free model driver. */
import { createInterface } from "node:readline";
import { executeReview } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/run";
import { createResolvedReviewTarget } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/target";
import { buildOutputValidator } from "@oh-my-pi/pi-coding-agent/tools/output-schema-validator";
import { cases } from "./fixtures";

const fixture = cases.find(item => item.id === process.argv[2]);
if (!fixture) throw new Error("Expected one case ID from fixtures.ts");
const target = createResolvedReviewTarget("patch", "Synthetic patch", fixture.diff, "empty");
const reviewer = await Bun.file(new URL("../../src/prompts/agents/reviewer.md", import.meta.url)).text();
const system = reviewer.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "");
const replies = createInterface({ input: process.stdin });
const lines = replies[Symbol.asyncIterator]();
try {
	const report = await executeReview(
		{ target, options: { depth: "auto", verify: false } },
		async seat => {
			const { validator, error } = buildOutputValidator(seat.schema);
			if (!validator) throw new Error(error ?? "Review schema unavailable");
			const prompt = `${seat.assignment}\nReview only the supplied self-contained evidence, no tools. Return concise JSON matching the schema.\n${seat.context}\nUnchanged source supplied with patch (complete fixture):\n${fixture.context}`;
			process.stdout.write(`${JSON.stringify({ role: seat.role, system, prompt, schema: seat.schema })}\n`);
			const reply = await lines.next();
			if (reply.done) throw new Error("Missing reviewer response");
			const data = validator.normalize(JSON.parse(reply.value));
			const status = validator.validate(data).success ? "valid" : "invalid";
			return { exitCode: 0, truncated: false, structuredOutput: { source: "caller", mode: "strict", status, data } };
		},
		1,
	);
	process.stdout.write(`${JSON.stringify({ report })}\n`);
} finally {
	replies.close();
}
