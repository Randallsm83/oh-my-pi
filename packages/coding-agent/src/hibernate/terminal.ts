import { PassThrough } from "node:stream";
import type { InputEvent, TerminalDriverOptions } from "@oh-my-pi/pi-tui/driver/index";
import type { InteractiveMode } from "../modes/interactive-mode";
import type { Channel } from "./link";

interface ConsoleChunk {
	text: string;
	columns?: number;
	rows?: number;
}

let pending: (() => boolean) | undefined;

export function terminalBusy(): boolean {
	return pending?.() ?? true;
}

/** Probe replies must reach the decoder immediately, but Enter needs a waiting submission callback. */
export function holdWakeInput(mode: InteractiveMode): () => void {
	const events: InputEvent[] = [];
	const release = mode.interceptInput(event => {
		if ((event.type !== "key" && event.type !== "paste") || mode.shell.overlays.open()) return false;
		// Setup, login and extension dialogs can block startup until the user answers.
		if (
			mode.editorAreaDialogOpen() ||
			mode.approvalOwnsComposer ||
			mode.composerOwner ||
			mode.shell.focused() !== mode.composer.field
		)
			return false;
		if (event.type === "key" && event.key.id === "ctrl+c" && !events.length) return false;
		events.push(event);
		return true;
	});
	return () => {
		release();
		for (const event of events) mode.shell.input(event);
		events.length = 0;
	};
}

/** The supervisor owns raw mode and the only physical console reader across runtime changes. */
export function supervisedDriver(link: Channel): TerminalDriverOptions {
	const stdin = new PassThrough();
	let consume: ((chunk: ConsoleChunk) => void) | undefined;
	const buffered: ConsoleChunk[] = [];
	link.handle("input", payload => {
		// A native read may already be in flight when the driver stops for an external editor.
		if (consume) consume(payload as ConsoleChunk);
		else buffered.push(payload as ConsoleChunk);
	});
	return {
		stdin,
		nativeWindowsConsole: true,
		consoleMode: {
			enable: () => 1,
			restore: () => stdin.pause(),
			read(onText, onResize, onFail, hasPendingInput) {
				pending = hasPendingInput;
				consume = ({ columns, rows, text }) => {
					if (columns && rows) onResize(columns, rows);
					if (text) onText(text);
				};
				for (const chunk of buffered) consume(chunk);
				buffered.length = 0;
				void link.call("listening").catch(error => onFail(String(error)));
				return () => {
					pending = undefined;
					consume = undefined;
				};
			},
		},
	};
}
