import * as fs from "node:fs";
import * as path from "node:path";
import { isEnoent, isRecord, logger, MAX_TIMER_DELAY_MS } from "@oh-my-pi/pi-utils";
import type { ExtensionWakeSource } from "../extensibility/extensions/types";
import { writeFileAtomicallySync } from "../utils/atomic-file";
import type { HostPart, Request } from "./link";

interface Lease {
	source: ExtensionWakeSource;
	data: Record<string, unknown>;
	published: string;
	lastBeat?: number;
	timer?: Timer;
}

interface Handoff {
	sessionId: string;
	leases: Lease[];
	waking: boolean;
	failures: number;
	retryAt: number;
}

function isInterval(value: unknown): value is number {
	return typeof value === "number" && Number.isInteger(value) && value > 0 && value <= MAX_TIMER_DELAY_MS;
}

function readLease(value: unknown, pid: number): Lease {
	if (!isRecord(value)) throw new Error("Invalid extension wake source");
	const { directory, suffix, pollMs, heartbeat } = value;
	if (
		typeof directory !== "string" ||
		!path.isAbsolute(directory) ||
		typeof suffix !== "string" ||
		!suffix ||
		!isInterval(pollMs) ||
		pollMs < 250 ||
		!isRecord(heartbeat) ||
		typeof heartbeat.file !== "string" ||
		!path.isAbsolute(heartbeat.file) ||
		!isInterval(heartbeat.intervalMs) ||
		heartbeat.intervalMs < pollMs
	)
		throw new Error("Invalid extension wake source");
	const { file, intervalMs } = heartbeat;
	const published = fs.readFileSync(file, "utf8");
	const data: unknown = JSON.parse(published);
	if (!isRecord(data) || data.pid !== pid || !Number.isSafeInteger(data.updatedAt)) {
		throw new Error("Extension heartbeat has no matching owner");
	}
	return { source: { directory, suffix, pollMs, heartbeat: { file, intervalMs } }, data, published };
}

/** The supervisor sees only presence records and file names. Extension code runs in the TUI. */
export function createExtensionsHost(dispatch: Request): HostPart {
	let staged: Handoff | undefined;
	let activating = false;

	function wake(handoff: Handoff): void {
		if (handoff.waking || Date.now() < handoff.retryAt) return;
		handoff.waking = true;
		void dispatch("extensions.wake").catch(error => {
			if (staged !== handoff) return;
			handoff.waking = false;
			// A wake that keeps failing must not respawn the runtime on every poll.
			handoff.retryAt = Date.now() + Math.min(1000 * 2 ** handoff.failures++, 300_000);
			logger.warn("Extension wake failed; files remain queued", { error: String(error) });
		});
	}

	function poll(handoff: Handoff, lease: Lease): void {
		if (staged !== handoff) return;
		const { directory, suffix, heartbeat } = lease.source;
		try {
			const now = Date.now();
			if (lease.lastBeat === undefined || now < lease.lastBeat || now - lease.lastBeat >= heartbeat.intervalMs) {
				if (fs.readFileSync(heartbeat.file, "utf8") !== lease.published) {
					throw new Error("Extension heartbeat owner changed");
				}
				const next = JSON.stringify({ ...lease.data, pid: process.pid, updatedAt: now });
				writeFileAtomicallySync(heartbeat.file, next);
				lease.published = next;
				lease.lastBeat = now;
			}
			if (handoff.waking) return;
			try {
				if (fs.readdirSync(directory).some(name => name.endsWith(suffix))) wake(handoff);
			} catch (error) {
				// An inbox may not exist until the first sender creates it.
				if (!isEnoent(error)) throw error;
			}
		} catch (error) {
			logger.warn("Extension watch failed; returning to the interactive runtime", { error: String(error) });
			wake(handoff);
		}
	}

	function release(): Lease[] {
		const leases = staged?.leases ?? [];
		staged = undefined;
		for (const lease of leases) clearInterval(lease.timer);
		return leases;
	}

	return {
		async handle(op, payload) {
			if (op !== "extensions.prepare" || !isRecord(payload)) throw new Error("Invalid extension handoff");
			const { sessionId, pid, sources } = payload;
			if (
				staged ||
				typeof sessionId !== "string" ||
				!sessionId ||
				typeof pid !== "number" ||
				!Number.isSafeInteger(pid) ||
				pid <= 0 ||
				!Array.isArray(sources)
			)
				throw new Error("Invalid extension handoff");
			staged = {
				sessionId,
				leases: sources.map((source: unknown) => readLease(source, pid)),
				waking: false,
				failures: 0,
				retryAt: 0,
			};
		},
		blocker: () => (activating ? "Extensions are resuming" : undefined),
		check(checkpoint) {
			if (staged?.sessionId !== checkpoint.id) throw new Error("Extension handoff is for a different session");
		},
		parked() {
			const handoff = staged;
			if (!handoff) throw new Error("Missing extension handoff");
			for (const lease of handoff.leases) {
				lease.timer = setInterval(() => poll(handoff, lease), lease.source.pollMs);
				poll(handoff, lease);
			}
		},
		resumed() {
			release();
			activating = true;
			void dispatch("extensions.ready").then(
				() => {
					activating = false;
				},
				error => logger.warn("Extension activation failed", { error: String(error) }),
			);
		},
		async close() {
			for (const lease of release()) {
				if (lease.lastBeat === undefined) continue;
				const file = lease.source.heartbeat.file;
				try {
					if (fs.readFileSync(file, "utf8") === lease.published) fs.unlinkSync(file);
				} catch (error) {
					if (!isEnoent(error)) logger.warn("Failed to release extension heartbeat", { error: String(error) });
				}
			}
		},
	};
}
