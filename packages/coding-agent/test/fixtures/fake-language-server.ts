/**
 * Stdio language server for daemon `lsp` module tests. Speaks
 * Content-Length-framed JSON-RPC and exposes its own observations through
 * private methods:
 *
 * - `fake/state` (request): pid, ppid, initialize count, open texts by URI, closed URIs (also those
 *   closed while a request was held), the number of commands and every request id it received, and the `FAKE_LS_MARK` / `OMP_DAEMON_DIR`
 *   values of its own environment.
 * - `fake/echo` (request, `{ value, hold? }`): answers `{ value }`; with `hold`
 *   the answer waits for a `fake/release` notification.
 * - `fake/publish` (request): publish diagnostics for the current document, optionally on release.
 * - `fake/drain` (request): answers once every held echo has been answered.
 * - `fake/split` (request, `{ value }`): answers `{ value }` written in two
 *   chunks with a pause between them.
 * - `fake/exit` (notification, `{ code }`): exits with that code.
 */

interface Message {
	jsonrpc: "2.0";
	id?: string | number;
	method?: string;
	params?: {
		code?: number;
		value?: unknown;
		hold?: boolean;
		id?: string | number;
		reportUri?: string;
		textDocument?: { uri: string; text?: string; version?: number };
		contentChanges?: { text: string }[];
	};
}

let initializeCount = 0;
const openDocuments = new Map<string, string>();
const versions = new Map<string, number>();
const closedDocuments: string[] = [];
const closedWhileHeld: string[] = [];
const requestIds: Array<string | number> = [];
const held: Array<() => void> = [];
const drains: Array<() => void> = [];
let commandId: string | number | undefined;
let commandCount = 0;

function frame(message: unknown): Buffer {
	const body = Buffer.from(JSON.stringify(message), "utf8");
	return Buffer.concat([Buffer.from(`Content-Length: ${body.byteLength}\r\n\r\n`, "latin1"), body]);
}

function respond(id: string | number, result: unknown): void {
	process.stdout.write(frame({ jsonrpc: "2.0", id, result }));
}

function settleDrains(): void {
	if (held.length > 0) return;
	for (const drain of drains.splice(0)) drain();
}

async function handle(message: Message): Promise<void> {
	const params = message.params ?? {};
	if (message.id === undefined) {
		const uri = params.textDocument?.uri;
		if (uri && params.textDocument?.version !== undefined) versions.set(uri, params.textDocument.version);
		switch (message.method) {
			case "exit":
				process.exit(0);
				break;
			case "fake/exit":
				process.exit(typeof params.code === "number" ? params.code : 1);
				break;
			case "$/cancelRequest":
				if (commandId !== undefined && params.id === commandId) {
					process.stdout.write(frame({ jsonrpc: "2.0", id: "apply", method: "workspace/applyEdit", params: {} }));
					respond(commandId, null);
					commandId = undefined;
				}
				break;
			case "fake/release":
				for (const release of held.splice(0)) release();
				settleDrains();
				break;
			case "textDocument/didOpen":
				if (uri && params.textDocument?.text !== undefined) openDocuments.set(uri, params.textDocument.text);
				break;
			case "textDocument/didChange": {
				const text = params.contentChanges?.at(-1)?.text;
				if (uri && openDocuments.has(uri) && text !== undefined) openDocuments.set(uri, text);
				break;
			}
			case "textDocument/didClose": {
				if (!uri) break;
				openDocuments.delete(uri);
				versions.delete(uri);
				closedDocuments.push(uri);
				if (held.length > 0) closedWhileHeld.push(uri);
				process.stdout.write(
					frame({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: { uri, diagnostics: [] } }),
				);
				break;
			}
		}
		return;
	}
	const id = message.id;
	if (message.method === undefined) return;
	requestIds.push(id);
	switch (message.method) {
		case "initialize":
			initializeCount++;
			respond(id, {
				capabilities: { textDocumentSync: 1 },
				serverInfo: { name: "fake-language-server", version: String(process.pid) },
			});
			return;
		case "fake/state":
			respond(id, {
				pid: process.pid,
				ppid: process.ppid,
				initializeCount,
				open: Object.fromEntries(openDocuments),
				closed: closedDocuments,
				closedWhileHeld,
				requestIds,
				commands: commandCount,
				env: {
					mark: process.env.FAKE_LS_MARK ?? null,
					daemonDir: process.env.OMP_DAEMON_DIR ?? null,
				},
			});
			return;
		case "workspace/executeCommand":
			commandCount++;
			// `hold` models tsserver before 5.6 on `reloadProjects`: no answer, cancelled or not.
			if (params.hold !== true) commandId = id;
			return;
		case "fake/publish": {
			const uri = params.textDocument?.uri;
			if (!uri) throw new Error("fake/publish needs a document URI");
			const report = {
				uri: params.reportUri ?? uri,
				version: params.reportUri ? undefined : versions.get(uri),
				diagnostics: [{ message: openDocuments.get(uri) }],
			};
			const publish = () => {
				process.stdout.write(frame({ jsonrpc: "2.0", method: "textDocument/publishDiagnostics", params: report }));
			};
			if (params.hold) held.push(publish);
			else publish();
			respond(id, null);
			return;
		}
		case "fake/echo":
			if (params.hold === true) {
				held.push(() => respond(id, { value: params.value }));
				return;
			}
			respond(id, { value: params.value });
			return;
		case "fake/drain":
			drains.push(() => respond(id, null));
			settleDrains();
			return;
		case "fake/split": {
			const bytes = frame({ jsonrpc: "2.0", id, result: { value: params.value } });
			const cut = bytes.indexOf("\r\n\r\n") + 6;
			process.stdout.write(bytes.subarray(0, cut));
			await Bun.sleep(30);
			process.stdout.write(bytes.subarray(cut));
			return;
		}
		default:
			respond(id, null);
	}
}

let buffer = Buffer.alloc(0);
for await (const chunk of Bun.stdin.stream()) {
	buffer = Buffer.concat([buffer, chunk]);
	while (true) {
		const headerEnd = buffer.indexOf("\r\n\r\n");
		if (headerEnd < 0) break;
		const length = Number(/Content-Length:\s*(\d+)/i.exec(buffer.subarray(0, headerEnd).toString("latin1"))?.[1]);
		const start = headerEnd + 4;
		if (buffer.byteLength < start + length) break;
		const message = JSON.parse(buffer.subarray(start, start + length).toString("utf8")) as Message;
		buffer = buffer.subarray(start + length);
		await handle(message);
	}
}
process.exit(0);
