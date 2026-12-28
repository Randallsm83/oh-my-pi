/**
 * A tab that slept must still deliver Ctrl+C as a key. The retiring runtime puts back the console mode it
 * started under, and there Ctrl+C is a signal that kills every process in the tab.
 */
import { describe, expect, it } from "bun:test";
import * as path from "node:path";
import { IsolatedDaemon, waitFor } from "./fixtures/daemon-harness";
import { useTempAgentDir } from "./helpers/session-dirs-3";

describe.skipIf(process.platform !== "win32")("hibernating in a Windows console", () => {
	const dirs = useTempAgentDir("omp-park-console-");

	it("delivers Ctrl+C to the woken session instead of killing the tab", async () => {
		await using _daemon = await IsolatedDaemon.running();
		let output = "";
		const proc = Bun.spawn({
			cmd: [process.execPath, path.join(import.meta.dir, "fixtures/hibernate-console.ts"), "supervisor", dirs.cwd],
			cwd: path.join(import.meta.dir, ".."),
			env: { ...process.env, PI_CODING_AGENT_DIR: dirs.dir },
			terminal: {
				cols: 100,
				rows: 30,
				data(_terminal, bytes) {
					output += Buffer.from(bytes).toString("utf8");
				},
			},
		});
		const shows = (text: string) => waitFor(() => output.includes(text) || proc.exitCode !== null, text);
		try {
			await shows("Type to resume");
			proc.terminal!.write("a");
			await shows("awake");
			await shows("input 61");
			proc.terminal!.write("\x03");
			await shows("input 03");

			expect(output).toContain("input 03");
			expect(await proc.exited, output).toBe(0);
		} finally {
			if (proc.exitCode === null) proc.kill();
			await proc.exited;
			proc.terminal!.close();
		}
	}, 60_000);
});
