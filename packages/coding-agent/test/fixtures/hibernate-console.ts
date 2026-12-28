/**
 * Process tree for the console case in hibernate-journal.test.ts: the real idle supervisor over a minimal runtime.
 *
 * - `supervisor <cwd>`: owns the terminal and parks its runtime after a short idle period.
 * - `runtime <cwd>`: inherits the terminal like the interactive CLI. The first one saves a journal and
 *   retires when asked to park. A woken one prints `awake`, then the bytes of each input chunk, and
 *   exits on Ctrl+C.
 */
import * as path from "node:path";
import { superviseIdle } from "../../src/hibernate/host";
import { commitJournal, initJournalClient, prepareJournal } from "../../src/hibernate/journal-client";
import { attachClient, type Checkpoint, type Frame, Link, setParking } from "../../src/hibernate/link";
import { SessionManager } from "../../src/session/session-manager";

const [mode, cwd] = process.argv.slice(2);
const cmd = [process.execPath, path.join(import.meta.dir, "hibernate-console.ts"), "runtime", cwd];

if (mode === "supervisor") {
	const { status } = await superviseIdle({ cmd, env: { ...process.env } }, process.argv0, 200);
	process.exit(status);
}

const link = new Link(frame => process.send!(frame));
process.on("message", (frame: Frame) => void link.receive(frame));
process.once("disconnect", () => process.exit(1));
link.handle("extensions.ready", () => undefined);
const wake = (await link.call("boot")) as Checkpoint | undefined;
attachClient(link, wake);
initJournalClient(link);
if (wake) {
	link.handle("input", payload => {
		const { text } = payload as { text: string };
		process.stdout.write(`input ${Buffer.from(text).toString("hex")}\r\n`);
		if (text.includes("\x03")) setTimeout(() => process.exit(0), 50);
	});
	await link.call("listening");
	process.stdout.write("awake\r\n");
} else {
	const manager = SessionManager.create(cwd);
	await manager.ensureOnDisk();
	const leaf = manager.appendMessage({ role: "user", content: "before park", timestamp: 1 });
	await manager.flush();
	const journal: Checkpoint = { id: manager.getSessionId(), file: manager.getSessionFile()!, cwd, leaf };
	link.handle("input", () => undefined);
	link.handle("park", async () => {
		await prepareJournal(manager);
		await link.call("extensions.prepare", { sessionId: journal.id, pid: process.pid, sources: [] });
		setParking(true);
		if ((await link.call("commit", { journal, cmd })) !== true) throw new Error("Supervisor refused to park");
		commitJournal();
		await manager.close();
		process.exit(0);
	});
	await link.call("listening");
	await link.call("ready");
}
