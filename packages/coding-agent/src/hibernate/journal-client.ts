import * as path from "node:path";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { offerJournalLease, takeJournalLease } from "../session/lease-client";
import { assertJournalCheckpoint, type JournalOffer, journalStamp } from "../session/lease-handoff";
import type { SessionManager } from "../session/session-manager";
import { sessionPublishTarget } from "../session/session-storage";
import { type Channel, clientLink, wakeCheckpoint } from "./link";

interface JournalClient {
	pending?: { manager: SessionManager; finish: (cancel: boolean) => void };
}

const clients = new WeakMap<Channel, JournalClient>();

export function initJournalClient(link: Channel): void {
	clients.set(link, {});
}

function journalOffer(manager: SessionManager): JournalOffer {
	const checkpoint = manager.journalCheckpoint();
	return {
		...checkpoint,
		profile: getSessionsDir(),
		publish: path.resolve(sessionPublishTarget(checkpoint.file)),
		directories: manager.getAdditionalDirectories(),
		token: crypto.randomUUID(),
	};
}

export async function prepareJournal(manager: SessionManager): Promise<void> {
	const link = clientLink();
	const client = link && clients.get(link);
	if (!link || !client || client.pending) throw new Error("Journal handoff is unavailable");
	const offer = journalOffer(manager);
	if (manager.isOwnedElsewhere()) throw new Error("Another writer owns this session journal");
	const finish = offerJournalLease(offer);
	try {
		// Drain and close the descriptor under the additional publish pin. No extension can append
		// between this point and the supervisor's commit, even if teardown awaits another worker.
		await manager.freezeProjectJournal();
		client.pending = { manager, finish };
		if ((await link.call("journal.prepare", offer)) !== true) throw new Error("Journal supervisor refused handoff");
	} catch (error) {
		if (client.pending) cancelJournal();
		else finish(true);
		throw error;
	}
}

function finishJournal(cancel: boolean): void {
	const link = clientLink();
	const client = link && clients.get(link);
	if (!client?.pending) return;
	const { manager, finish } = client.pending;
	client.pending = undefined;
	if (!cancel) manager.seal();
	try {
		finish(cancel);
	} finally {
		manager.thawProjectJournal();
	}
}

export function commitJournal(): void {
	finishJournal(false);
}

export function cancelJournal(): void {
	finishJournal(true);
}

export async function verifyJournal(manager: SessionManager): Promise<void> {
	const expected = wakeCheckpoint();
	if (!expected) return;
	const link = clientLink();
	if (!link || !clients.has(link)) throw new Error("Cannot verify the parked journal without its supervisor");
	const offer = journalOffer(manager);
	assertJournalCheckpoint(expected, offer);
	const stamp = await link.call("journal.resume", offer);
	if (typeof stamp !== "string" || !stamp) throw new Error("Supervisor lost the parked journal");
	assertJournalCheckpoint(expected, manager.journalCheckpoint());
	takeJournalLease(offer, () => {
		if (journalStamp(offer.file) !== stamp) throw new Error("Session journal changed during restore");
		manager.attachParkedJournal();
	});
}
