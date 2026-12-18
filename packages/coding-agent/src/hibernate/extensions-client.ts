import { logger } from "@oh-my-pi/pi-utils";
import type { Extension, ExtensionHibernationStatus, ExtensionWakeSource } from "../extensibility/extensions/types";
import { sanitizeDisplayLine } from "../extensibility/inventory/display-text";
import { type Channel, clientLink, isParking } from "./link";

interface ExtensionSession {
	sessionId: string;
	extensions: readonly Extension[];
	busy: boolean;
}

interface Client {
	status: ExtensionHibernationStatus;
	ready: boolean;
	read?: () => ExtensionSession;
	isSettled?: () => boolean;
	prepared?: string;
}

const clients = new WeakMap<Channel, Client>();

export function initExtensionsClient(link: Channel): void {
	const state: Client = {
		ready: false,
		status: {
			isActive: () => clientLink() === link && state.ready && state.prepared === undefined && !isParking(),
			isSettled: () => state.status.isActive() && state.isSettled?.() === true && state.read?.().busy === false,
			isParking,
		},
	};
	clients.set(link, state);
	const activate = () => {
		// Mail and keyboard can wake the same child. Hand delivery back only once.
		if (state.ready && state.prepared === undefined) return;
		state.ready = true;
		state.prepared = undefined;
		for (const extension of state.read?.().extensions ?? []) {
			try {
				extension.hibernation?.onReady?.();
			} catch (error) {
				logger.warn("Extension resume failed", { path: extension.path, error: String(error) });
			}
		}
	};
	link.handle("extensions.ready", activate);
	link.handle("extensions.wake", activate);
}

export function extensionHibernationStatus(): ExtensionHibernationStatus | undefined {
	const link = clientLink();
	return link && clients.get(link)?.status;
}

/** Deferred modules can join after startup; a suspended module vetoes in the runner, not via its callbacks. */
export function bindExtensionSession(read: () => ExtensionSession): void {
	const link = clientLink();
	const state = link && clients.get(link);
	if (state) state.read = read;
}

/** The TUI owns admission: an apparently idle agent may still be preparing a submission. */
export function bindExtensionIdle(isSettled: () => boolean): void {
	const link = clientLink();
	const state = link && clients.get(link);
	if (state) state.isSettled = isSettled;
}

function watchList({ sessionId, extensions }: ExtensionSession) {
	const sources: ExtensionWakeSource[] = [];
	for (const extension of extensions) {
		const policy = extension.hibernation;
		if (policy?.wake) sources.push(policy.wake(sessionId));
	}
	return { sessionId, pid: process.pid, sources };
}

/**
 * Whether the user vouched for an extension that registered nothing: `OMP_HIBERNATE_SAFE_EXTENSIONS` holds
 * `;`-separated globs over its path with forward slashes. Vouching says a `--resume` rebuilds all it keeps.
 */
function vouchedFor(file: string): boolean {
	for (const pattern of (process.env.OMP_HIBERNATE_SAFE_EXTENSIONS ?? "").split(";")) {
		if (pattern.trim() && new Bun.Glob(pattern.trim()).match(file)) return true;
	}
	return false;
}

export function extensionsBlocker(): string | undefined {
	const link = clientLink();
	if (!link) return undefined;
	const state = clients.get(link);
	if (!state?.ready || !state.read) return "Extensions are starting";
	const session = state.read();
	if (session.busy) return "Extension work in progress";
	for (const extension of session.extensions) {
		const policy = extension.hibernation;
		const file = extension.path.replaceAll("\\", "/");
		// The last three segments tell one plugin's `index.js` from another's.
		const name = file.split("/").slice(-3).join("/");
		try {
			if (
				policy &&
				(typeof policy !== "object" ||
					Array.isArray(policy) ||
					(policy.blocker !== undefined && typeof policy.blocker !== "function") ||
					(policy.onReady !== undefined && typeof policy.onReady !== "function") ||
					(policy.wake !== undefined && typeof policy.wake !== "function"))
			) {
				return "Invalid extension hibernation policy";
			}
			if (!policy && vouchedFor(file)) continue;
			const reason = policy ? policy.blocker?.(session.sessionId) : "hibernation not supported";
			if (reason === undefined) continue;
			const detail = typeof reason === "string" && reason.trim() ? reason : "invalid hibernation veto";
			return sanitizeDisplayLine(`Extension ${name}: ${detail}`);
		} catch {
			return sanitizeDisplayLine(`Extension ${name} readiness check failed`);
		}
	}
	if (state.prepared !== undefined) {
		try {
			if (JSON.stringify(watchList(session)) !== state.prepared) return "Extension wake sources changed";
		} catch {
			return "Extension wake sources unavailable";
		}
	}
	return undefined;
}

/** Pause local drains before staging. The host reactivates them on every aborted park. */
export async function prepareExtensions(): Promise<void> {
	const link = clientLink();
	const state = link && clients.get(link);
	if (!link || !state?.ready || !state.read) throw new Error("Extensions are not ready to park");
	const payload = watchList(state.read());
	state.prepared = JSON.stringify(payload);
	await link.call("extensions.prepare", payload);
}
