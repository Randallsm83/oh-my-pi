import * as path from "node:path";
import { isRecord, logger } from "@oh-my-pi/pi-utils";
import type { KernelProcess } from "../eval/kernel-base";
import type { PythonPreludeSource } from "../eval/py/kernel";
import { isPythonPreludes, type PythonLaunch } from "../eval/py/process";
import { updateEvalState } from "../eval/state";
import type { ToolSession } from "../tools";
import { type Channel, clientLink, wakeCheckpoint } from "./link";
import type { PythonOpen } from "./python-host";

export interface PythonRetention {
	link: Channel;
	sessionId: string;
	file?: string;
	evalId: string;
	envKey: string;
	reset: boolean;
	attachOnly: boolean;
}

export interface PythonTransport extends KernelProcess {
	id: string;
	/** Undefined only for a new interpreter, before init and the base prelude. */
	preludes?: PythonPreludeSource[];
	ready(): Promise<void>;
	interrupt(): Promise<void>;
	detach(preludes: PythonPreludeSource[], loadedPaths: readonly string[]): Promise<void>;
}

interface Attachment {
	lease: string;
	stdout: WritableStreamDefaultWriter<Uint8Array>;
	stderr: WritableStreamDefaultWriter<Uint8Array>;
	exited: PromiseWithResolvers<number>;
	requests: Set<string>;
	ready: boolean;
}

interface RetainedState {
	id: string;
	pythonPath: string;
	loadedPaths: string[];
	session?: WeakRef<ToolSession>;
}

const restored = new WeakMap<Channel, RetainedState>();
const attachments = new WeakMap<Channel, Attachment>();

async function finish(link: Channel, current: Attachment, code: number): Promise<void> {
	if (attachments.get(link) !== current) return;
	attachments.delete(link);
	current.exited.resolve(code);
	await Promise.all([current.stdout.close(), current.stderr.close()]);
}

export function initPythonClient(link: Channel): void {
	link.handle("py.lost", id => {
		const state = restored.get(link);
		if (!state || state.id !== id) return;
		restored.delete(link);
		const session = state.session?.deref();
		if (session) updateEvalState(session, { language: "python", kernelId: state.id, alive: false });
	});
	link.handle("py.event", payload => {
		const current = attachments.get(link);
		if (!current || !isRecord(payload) || payload.lease !== current.lease) throw new Error("Stale Python event");
		if (payload.stream === "exit" && typeof payload.code === "number") return finish(link, current, payload.code);
		if ((payload.stream === "stdout" || payload.stream === "stderr") && payload.data instanceof Uint8Array) {
			return current[payload.stream].write(payload.data);
		}
		throw new Error("Invalid Python event");
	});
}

/** Populate the startup context without starting a kernel or running any Python. */
export async function preparePythonClient(): Promise<void> {
	const link = clientLink();
	if (!link || !wakeCheckpoint()) return;
	const state = await link.call("py.state");
	if (state === undefined) return;
	if (
		!isRecord(state) ||
		typeof state.id !== "string" ||
		typeof state.pythonPath !== "string" ||
		!Array.isArray(state.loadedPaths) ||
		!state.loadedPaths.every((file: unknown) => typeof file === "string")
	) {
		throw new Error("Invalid retained Python state");
	}
	restored.set(link, { id: state.id, pythonPath: state.pythonPath, loadedPaths: state.loadedPaths });
}

/** Called only for the interactive root, before AgentSession builds the first model context. */
export function restorePythonState(session: ToolSession): void {
	const link = clientLink();
	const state = link && restored.get(link);
	const checkpoint = wakeCheckpoint();
	if (
		!state ||
		state.session ||
		!checkpoint ||
		session.getSessionId?.() !== checkpoint.id ||
		session.getSessionFile?.() !== checkpoint.file ||
		path.resolve(session.cwd) !== path.resolve(checkpoint.cwd)
	) {
		return;
	}
	state.session = new WeakRef(session);
	const update = { language: "python", kernelId: state.id, alive: true, interpreter: state.pythonPath } as const;
	updateEvalState(session, update);
	for (const loadedPath of state.loadedPaths) updateEvalState(session, { ...update, loadedPath });
}

export function pythonBlocker(): string | undefined {
	const link = clientLink();
	const current = link && attachments.get(link);
	if (current && (!current.ready || current.requests.size)) return "Python request";
}

export async function openPython(launch: PythonLaunch, retention: PythonRetention): Promise<PythonTransport> {
	const { link, sessionId, file, evalId, envKey, reset, attachOnly } = retention;
	if (attachments.has(link)) throw new Error("Python is already attached");
	const stdout = new TransformStream<Uint8Array, Uint8Array>();
	const stderr = new TransformStream<Uint8Array, Uint8Array>();
	const lease = crypto.randomUUID();
	const current: Attachment = {
		lease,
		stdout: stdout.writable.getWriter(),
		stderr: stderr.writable.getWriter(),
		exited: Promise.withResolvers<number>(),
		requests: new Set(),
		ready: false,
	};
	// The process can write stderr or exit before the reply to py.open arrives.
	attachments.set(link, current);
	try {
		const request: PythonOpen = { ...launch, lease, sessionId, file, evalId, envKey, reset, attachOnly };
		const reply = await link.call("py.open", request);
		if (
			!isRecord(reply) ||
			typeof reply.id !== "string" ||
			!reply.id ||
			(attachOnly && reply.preludes === undefined) ||
			typeof reply.pid !== "number" ||
			!Number.isSafeInteger(reply.pid) ||
			reply.pid <= 1 ||
			(reply.preludes !== undefined && !isPythonPreludes(reply.preludes))
		) {
			throw new Error("Invalid Python attachment");
		}
		restored.delete(link);
		current.ready = reply.preludes !== undefined;
		const control = (op: string, signal?: NodeJS.Signals) => {
			if (attachments.get(link) !== current) return;
			current.ready = false;
			void link.call(op, { lease, signal }).catch(error => {
				if (attachments.get(link) === current) logger.warn("Python control failed", { op, error: String(error) });
			});
		};
		return {
			id: reply.id,
			pid: reply.pid,
			preludes: reply.preludes,
			requests: current.requests,
			exited: current.exited.promise,
			stdout: stdout.readable,
			stderr: stderr.readable,
			stdin: {
				async write(data) {
					const written = await link.call("py.write", { lease, data });
					if (typeof written !== "number") throw new Error("Python write was not acknowledged");
					return written;
				},
				end: () => control("py.end"),
			},
			kill: signal => control("py.kill", signal),
			async interrupt() {
				await link.call("py.interrupt", { lease });
			},
			async ready() {
				await link.call("py.ready", { lease });
				current.ready = true;
			},
			async detach(preludes, loadedPaths) {
				if (!current.ready || current.requests.size) throw new Error("Cannot park an active Python request");
				await link.call("py.detach", { lease, preludes, loadedPaths });
				await finish(link, current, 0);
			},
		};
	} catch (error) {
		if (attachments.get(link) === current) attachments.delete(link);
		throw error;
	}
}
