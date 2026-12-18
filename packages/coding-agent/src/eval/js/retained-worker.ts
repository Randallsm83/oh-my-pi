import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { type Channel, clientLink, isMainEvalOwner, isParking } from "../../hibernate/link";
import type { ToolSession } from "../../tools";
import { defaultEvalSessionId } from "../session-id";
import type { JsEvalWorkerHandle } from "./context-manager";

/** The journal id and the eval key (journal path + workspace) must both survive a wake. */
export interface JsLease {
	sessionId: string;
	sessionKey: string;
	kernelId: string;
	environment?: string;
}

export function isJsLease(value: unknown): value is JsLease {
	return (
		isRecord(value) &&
		typeof value.sessionId === "string" &&
		value.sessionId.length > 0 &&
		typeof value.sessionKey === "string" &&
		value.sessionKey.length > 0 &&
		typeof value.kernelId === "string" &&
		value.kernelId.length > 0 &&
		(value.environment === undefined || typeof value.environment === "string")
	);
}

function jsSessionKey(file: string | null, cwd: string): string {
	return `js:${defaultEvalSessionId({ cwd, getSessionFile: () => file })}`;
}

export function matchesJsSession(lease: JsLease, id: string, file: string | null, cwd: string): boolean {
	return lease.sessionId === id && lease.sessionKey === jsSessionKey(file, cwd);
}

/** The supervisor retains the process; the current TUI alone owns the tool callbacks. */
export interface JsConnection {
	lookup?: Promise<void>;
	lease?: JsLease;
	failure?: Error;
	stateSession?: ToolSession;
	open(lease: JsLease): JsEvalWorkerHandle;
	release(lease: JsLease): Promise<void>;
}

export const jsConnections = new WeakMap<Channel, JsConnection>();

/** Without initJsClient nothing is retained: vmContextBlocker still keeps parking from killing local workers. */
export function jsConnection(): JsConnection | undefined {
	const link = clientLink();
	return link && jsConnections.get(link);
}

/** Only the bound interactive owner reaches the supervisor's worker; others run local workers off its session key. */
export async function selectJsConnection(
	connection: JsConnection,
	session: ToolSession,
	sessionKey: string,
	ownerId?: string,
): Promise<JsConnection | undefined> {
	if (connection.lookup) await connection.lookup;
	if (isParking()) throw new Error("Cannot start JS work during hibernation");
	if (!isMainEvalOwner(ownerId)) {
		if (session.tuiTranscript || connection.lease?.sessionKey === sessionKey) {
			throw new Error("JS session is not the bound interactive owner");
		}
		return;
	}
	const id = session.getSessionId?.();
	if (!id || session.getEvalKernelOwnerId?.() !== ownerId) throw new Error("Missing JS session identity");
	if (sessionKey !== jsSessionKey(session.getSessionFile(), session.cwd)) {
		throw new Error("Invalid interactive JS session key");
	}
	const lease = connection.lease;
	if (lease && (lease.sessionKey !== sessionKey || lease.sessionId !== id)) {
		throw new Error("Retained JS worker belongs to a different session");
	}
	return connection;
}
