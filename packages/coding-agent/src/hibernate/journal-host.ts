import * as fs from "node:fs";
import { FileLock } from "@oh-my-pi/pi-natives";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import { probeDaemon } from "../daemon/client";
import { moduleStateDir } from "../daemon/paths";
import type { DaemonClient } from "../daemon/protocol";
import { assertJournalCheckpoint, isJournalOffer, type JournalOffer, journalStamp } from "../session/lease-handoff";
import { leaseOwnerPath } from "../session/lease-recovery";
import { SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "../session/move-control";
import type { Checkpoint, HostPart } from "./link";

interface Custody {
	client: DaemonClient;
	lock: FileLock;
	ownerPath: string;
	offer: JournalOffer;
	stamp: string;
	phase: "prepared" | "parked" | "waking";
	lost: boolean;
}

export interface JournalHost extends HostPart {
	/** After a wake grant the child can already have appended; retrying the old checkpoint is unsafe. */
	transferring(): boolean;
}

export function createJournalHost(): JournalHost {
	let custody: Custody | undefined;

	function check(checkpoint: Checkpoint): Custody {
		if (!custody || custody.lost) throw new Error("Session journal daemon connection was lost");
		assertJournalCheckpoint(custody.offer, checkpoint);
		if (journalStamp(checkpoint.file) !== custody.stamp)
			throw new Error("Session journal changed during hibernation");
		return custody;
	}

	function detach(): void {
		if (!custody) return;
		const { client, lock, ownerPath } = custody;
		custody = undefined;
		client.close();
		lock.release();
		if (process.platform !== "win32") fs.rmSync(ownerPath, { force: true });
	}

	return {
		async handle(op, payload) {
			if (!isJournalOffer(payload)) throw new Error("Invalid journal handoff");
			if (op === "journal.resume") {
				const held = check(payload);
				if (
					held.phase !== "parked" ||
					held.offer.profile !== payload.profile ||
					held.offer.publish !== payload.publish
				) {
					throw new Error("No matching parked journal");
				}
				const granted = await held.client.call(SESSION_LEASES_KIND, "offerJournal", payload);
				if (granted !== true) throw new Error("Daemon refused to restore the journal");
				held.phase = "waking";
				check(payload);
				return held.stamp;
			}
			if (op !== "journal.prepare" || (custody && custody.phase !== "prepared"))
				throw new Error("Unexpected journal handoff");
			detach();
			const client = await probeDaemon({
				strict: true,
				onDisconnect: remote => {
					// Keep the native lock: a replacement daemon must still refuse competing claims.
					if (custody?.client === remote) custody.lost = true;
				},
			});
			if (!client) throw new Error("No running journal lease daemon");
			try {
				if (client.welcome.caps[SESSION_LEASES_KIND] !== SESSION_LEASES_CAPABILITY.version)
					throw new Error("Incompatible journal lease daemon");
				const recovery = crypto.randomUUID();
				const ownerPath = leaseOwnerPath(moduleStateDir(SESSION_LEASES_KIND), recovery);
				const saved = journalStamp(payload.file);
				const lock = FileLock.tryAcquire(ownerPath);
				if (!lock.acquired) throw new Error("Could not reserve the parked journal owner");
				custody = { client, lock, ownerPath, offer: payload, stamp: saved, phase: "prepared", lost: false };
				// Deliberately no move tunnel: a sleeping writer cannot freeze or adopt a project move.
				const reply = await client.call(SESSION_LEASES_KIND, "listen", { recovery, claims: [] });
				if (!isRecord(reply) || typeof reply.channel !== "string")
					throw new Error("Daemon cannot retain journal reservations");
				return true;
			} catch (error) {
				if (custody?.client === client) detach();
				else client.close();
				throw error;
			}
		},
		transferring: () => custody?.phase === "waking",
		blocker: () => (custody?.lost ? "Session journal daemon connection was lost" : undefined),
		check,
		async parked() {
			if (custody?.phase !== "prepared") throw new Error("No journal prepared for hibernation");
			const held = check(custody.offer);
			const granted = await held.client.call(SESSION_LEASES_KIND, "takeJournal", held.offer);
			if (granted !== true) throw new Error("Daemon refused to retain the journal");
			held.phase = "parked";
		},
		resumed: detach,
		async close() {
			try {
				if (!custody || custody.lost || custody.phase === "prepared") return;
				const { client, offer } = custody;
				for (const key of [`publish:${offer.publish}`, `session:${offer.id}`]) {
					await client.call(SESSION_LEASES_KIND, "release", { profile: offer.profile, key });
				}
			} finally {
				detach();
			}
		},
	};
}
