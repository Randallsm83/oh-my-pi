import { it, expect, vi } from "bun:test";
import { scheduler } from "node:timers/promises";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { createResolvedReviewTarget } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/target";
import { runReview } from "@oh-my-pi/pi-coding-agent/extensibility/custom-commands/bundled/review/run";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
import { mockDiscovery, quietWorkerSettings, taskSession, testAgent, useMockWorkspace } from "./helpers/Ucodingagen10";
import { mockSchedulerWaitWithClock } from "./helpers/mock-scheduler-clock";

const workspace = useMockWorkspace("omp-review-retry-", "test/review-retry", { jobs: true, headless: true });
const target = createResolvedReviewTarget(
	"commit",
	"fixture",
	`diff --git a/sample.ts b/sample.ts
--- a/sample.ts
+++ b/sample.ts
@@ -1 +1 @@
-const size = 2;
+const size = 3;
`,
	"empty",
);
const row = {
	file: "sample.ts",
	path: "size value",
	status: "examined",
	evidence: "sample.ts:1 value updated",
	before: "size was 2",
	after: "size is 3",
	consumers: "no readers",
	effects: "constant only",
	response: "no output",
	recovery: "no error",
	tests: "no tests in fixture",
};

// At 200s the retry needs more than the 135s budget plus its 60s backoff.
it.each([true, false])(
	"counts provider backoff but not ordinary model time toward review grace (retry: %s)",
	async retry => {
		const authStorage = createInMemoryAuthStorage();
		try {
			mockSchedulerWaitWithClock();
			authStorage.keys.setRuntime("mock", "test-key");
			let calls = 0;
			const model = createMockModel({
				handler: async ctx => {
					if (!ctx.tools?.some(t => t.name === "yield")) return { content: ["label"] };
					calls++;
					if (retry && calls === 1) return { throw: "503 Service temporarily unavailable; retry-after-ms=60000" };
					const step = calls - Number(retry);
					if (step === 1) await scheduler.wait(retry ? 140_000 : 200_000);
					if (step > 2) throw new Error("Unexpected reviewer request");
					return {
						content: [
							{
								type: "toolCall",
								name: "yield",
								arguments:
									step === 1
										? { type: ["coverage"], data: row }
										: { data: { observations: [], coverage: [] } },
							},
						],
					};
				},
			});
			const modelRegistry = new ModelRegistry(authStorage, workspace.join("models.yml"));
			vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([model]);
			mockDiscovery([{ ...testAgent("reviewer"), tools: ["read"] }]);
			const selector = `mock/${model.id}`;
			const session = taskSession(
				{},
				{
					cwd: workspace.join("home", "work"),
					settings: quietWorkerSettings({
						"task.isolation.enabled": false,
						"todo.enabled": false,
						"retry.enabled": true,
						"retry.modelFallback": false,
						"retry.maxDelayMs": 60000,
						modelRoles: { default: selector, task: selector, slow: selector },
					}),
					authStorage,
					modelRegistry,
					asyncJobManager: workspace.manager,
					enableMCP: false,
					enableLsp: false,
					enableIrc: false,
					getSessionFile: () => workspace.join("parent.jsonl"),
					getSessionAgents: () => [],
					skills: [],
					contextFiles: [],
					promptTemplates: [],
					rules: [],
					extensionPaths: [],
					customToolPaths: [],
				},
			);
			const start = Date.now();
			const report = await runReview(session, { target, options: { depth: "quick", verify: false } });
			expect(Date.now() - start).toBeGreaterThanOrEqual(200_000);
			expect(calls).toBe(retry ? 3 : 2);
			if (retry) expect(report).toStartWith("## Approve");
			else expect(report).toContain("Review1 timed out");
		} finally {
			authStorage.close();
		}
	},
	10000,
);
