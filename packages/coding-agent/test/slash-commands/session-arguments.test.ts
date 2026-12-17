import { describe, expect, it } from "bun:test";
import type { AsyncJobSnapshotItem } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { buildTuiBuiltinSlashCommands } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
import { tokenize } from "@oh-my-pi/pi-coding-agent/slash-commands/helpers/todo";
import { type ContextOverrides, createInteractiveModeContext } from "../helpers/interactive-mode-context";

function completions(overrides: ContextOverrides = {}) {
	const ctx = createInteractiveModeContext(overrides);
	const commands = buildTuiBuiltinSlashCommands({ ctx });
	return async (name: string, prefix: string, suffix = "") => {
		const command = commands.find(item => item.name === name)!;
		const items = await command.getArgumentCompletions!(prefix, suffix);
		return items?.map(item => item.value) ?? null;
	};
}

describe("session argument completion", () => {
	it("offers only running jobs and stops naming a job as soon as it finishes", async () => {
		const running: AsyncJobSnapshotItem[] = [
			{ id: "bash-1", type: "bash", status: "running", label: "build", startTime: 0 },
		];
		const complete = completions({
			session: {
				getAsyncJobSnapshot: () => ({
					running,
					recent: [{ id: "bash-2", type: "bash", status: "completed", label: "test", startTime: 0 }],
					delivery: { queued: 0, delivering: false, pendingJobIds: [] },
				}),
			},
		});
		expect(await complete("jobs", "kill ba")).toEqual(["kill bash-1 "]);
		running.pop();
		expect(await complete("jobs", "kill ")).toEqual(["kill all "]);
		expect(await complete("jobs", "kill all ")).toBeNull();
	});

	it("completes schedule times and cancel IDs with or without the displayed #, not prompt text", async () => {
		const prompts = [{ id: 17, text: "check progress", createdAt: 0, dueAt: 1000 }];
		const complete = completions({ session: { scheduledPrompts: { prompts } } });
		expect(await complete("schedule", "res")).toEqual(["reset "]);
		expect(await complete("schedule", "lim")).toEqual(["limit "]);
		expect(await complete("schedule", "cancel a")).toEqual(["cancel all "]);
		expect(await complete("schedule", "cancel 1")).toEqual(["cancel 17 "]);
		expect(await complete("schedule", "cancel #1")).toEqual(["cancel #17 "]);
		expect(await complete("schedule", "reset ")).toBeNull();
	});

	it("completes the whole target, restricting start to tasks and append to one quoted phase", async () => {
		const complete = completions({
			todoPhases: [{ name: "Release prep", tasks: [{ content: "Review final changes", status: "pending" }] }],
		});
		expect(await complete("todo", "he")).toEqual(["help "]);
		expect(await complete("todo", "?")).toEqual(["? "]);
		expect(await complete("todo", "start  re")).toEqual(["start  Review final changes "]);
		expect(await complete("todo", "done review f")).toEqual(["done Review final changes "]);
		expect(await complete("todo", "drop release p")).toEqual(["drop Release prep "]);
		expect(await complete("todo", "rm rev")).toEqual(["rm Review final changes "]);
		expect(await complete("todo", "append rev")).toBeNull();
		const appended = await complete("todo", "append release p");
		expect(tokenize(`${appended?.[0]}Ship`)).toEqual(["append", "Release prep", "Ship"]);
	});

	it("does not offer a phase when the same input would change a task instead", async () => {
		const complete = completions({
			todoPhases: [{ name: "Release", tasks: [{ content: "Prepare release", status: "pending" }] }],
		});
		for (const verb of ["done", "drop", "rm"]) {
			expect(await complete("todo", `${verb} re`)).toBeNull();
			expect(await complete("todo", `${verb} pr`)).toEqual([`${verb} Prepare release `]);
		}
		expect(await complete("todo", "append re")).toEqual(["append Release "]);
	});

	it("completes only the forced tool, leaving an existing prompt in place", async () => {
		const complete = completions({ session: { getActiveToolNames: () => ["read", "grep"] } });
		expect(await complete("force", "gr", " find this")).toEqual(["grep"]);
		expect(await complete("force", "grep re")).toBeNull();
	});

	it("leaves login callback entry alone without suppressing logout provider IDs", async () => {
		let pending = false;
		const complete = completions({ oauthManualInput: { hasPending: () => pending } });
		expect(await complete("login", "kag")).toContain("kagi ");
		pending = true;
		expect(await complete("login", "kag")).toBeNull();
		expect(await complete("logout", "kag")).toContain("kagi ");
	});
});
