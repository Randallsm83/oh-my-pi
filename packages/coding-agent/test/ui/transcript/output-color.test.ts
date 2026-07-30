/**
 * `bash.color`: the styles the output sink kept (`OutputSink` `keepSgr`) show in the transcript,
 * on the agent's bash card and on a user `!` run, over the theme's output color.
 */
import { expect, test } from "bun:test";
import { createRoot, isUiNode, type JSXNode } from "@oh-my-pi/pi-tui";
import { paintNode, staticEnvironment } from "@oh-my-pi/pi-tui/term/paint";
import { cellRow } from "@oh-my-pi/pi-tui/testing/cells";
import { loadThemeSync } from "@oh-my-pi/pi-tui/theme/loader";
import "../../../src/ui/styles/tools";
import "../../../src/ui/styles/transcript/exec-run";
import { bashPresenter } from "../../../src/ui/tools/bash";
import { ExecRun, ExecRunBlock } from "../../../src/ui/transcript/exec-run";
import { ToolBlock, ToolCall } from "../../../src/ui/transcript/tool-block";

const theme = loadThemeSync("dark");
const env = staticEnvironment(theme);
/** What a `bash.color` run stores: a red word, a reset, then text in no color of its own. */
const COLORED = "\x1b[31mred\x1b[0mtail";

/** The rows `build`'s node paints at 100 cells. */
function paint(build: () => JSXNode): string[] {
	return createRoot(dispose => {
		try {
			const node = build();
			if (!isUiNode(node)) throw new Error("Expected one transcript node");
			return [...paintNode(env, node, 100).rows];
		} finally {
			dispose();
		}
	});
}

/** The foreground of each cell of `text`, on the first row that shows it. */
function fgOf(rows: readonly string[], text: string): string[] {
	for (const row of rows) {
		const cells = cellRow(row);
		const at = cells
			.map(cell => cell.ch)
			.join("")
			.indexOf(text);
		if (at !== -1) return cells.slice(at, at + text.length).map(cell => cell.fg);
	}
	throw new Error(`No row shows ${JSON.stringify(text)}`);
}

test.each([true, false])("the bash card paints a command's own colors over the output color (partial %p)", partial => {
	const call = new ToolCall({ id: "c1", name: "bash", presenter: bashPresenter, args: { command: "ls --color" } });
	call.setExecutionStarted();
	call.updateResult({ content: [{ type: "text", text: COLORED }] }, partial);
	const rows = paint(() => ToolBlock({ call }));
	expect(fgOf(rows, "red")).toEqual(["p1", "p1", "p1"]);
	expect(fgOf(rows, "tail")).toEqual(Array(4).fill(cellRow(theme.fg("toolOutput", "x"))[0]!.fg));
});

test("a user ! run keeps its colors while it streams and once it completes", () => {
	const run = new ExecRun({ kind: "bash", source: "ls --color" });
	const colors = (): string[][] => {
		const rows = paint(() => ExecRunBlock({ run }));
		return [fgOf(rows, "red"), fgOf(rows, "tail")];
	};
	const expected = [["p1", "p1", "p1"], Array(4).fill(cellRow(theme.fg("muted", "x"))[0]!.fg)];
	run.appendOutput(COLORED);
	expect(colors()).toEqual(expected);
	// Completion replaces what streamed with the final capture; a stray cursor control must not survive it.
	run.setComplete(0, false, { output: `${COLORED}\na\x1b[2Kb` });
	expect(colors()).toEqual(expected);
	const rows = paint(() => ExecRunBlock({ run }));
	expect(rows.join("\n")).not.toContain("\x1b[2K");
	expect(rows.map(row => Bun.stripANSI(row).trim())).toContain("ab");
});
