import * as fs from "node:fs";
import { MessageChannel, receiveMessageOnPort } from "node:worker_threads";
import { FileLock } from "@oh-my-pi/pi-natives";
import { getSessionsDir } from "@oh-my-pi/pi-utils/dirs";
import { isBunTestRuntime } from "@oh-my-pi/pi-utils/env";
import * as logger from "@oh-my-pi/pi-utils/logger";
import { workerHostEntry } from "@oh-my-pi/pi-utils/worker-host";
import { SESSION_LEASE_WORKER_ARG } from "../cli/worker-selectors";
import { daemonDir, daemonEndpoint, moduleStateDir } from "../daemon/paths";
import { DAEMON_DIR_ENV, DAEMON_RECOVERY_TIMEOUT_MS, DAEMON_TCP_ENV, type DaemonClient } from "../daemon/protocol";
import { isParking } from "../hibernate/link";
import type { JournalOffer } from "./lease-handoff";
import { hasLeaseReservations, leaseOwnerPath } from "./lease-recovery";
import type * as LiveProjectMove from "./live-project-move";
import { SESSION_LEASES_KIND, type MoveControl, type SessionOwnerInfo } from "./move-control";

export type LeaseRequest =
	| { method: "claim"; params: { profile: string; key: string; session?: SessionOwnerInfo } }
	| { method: "release"; params: { profile: string; key: string } }
	| { method: "updateOwner"; params: { profile: string; key: string; session: SessionOwnerInfo } }
	| { method: "offerJournal" | "cancelJournal" | "takeJournal"; params: JournalOffer }
	| { method: "probe"; params: { profile: string; ids: readonly string[] } };
export type LeaseReply = { result: boolean | boolean[] | null | undefined } | { error: string };
export type LeaseWorkerInput =
	| { type: "init"; replies: MessagePort; state: Int32Array; dir: string; tcp?: string; recovery: string }
	| ({ type: "request"; posted: boolean } & LeaseRequest)
	| { type: "ack"; id: string; error?: string }
	| { type: "close" };
export type LeaseWorkerEvent =
	| { type: "control"; id: string; control: MoveControl }
	/** A posted request's reply is on the reply port. */
	| { type: "replied" }
	| { type: "lost"; error: string }
	/** The answer to `close`: no socket is left open. */
	| { type: "closed" };

/** How long the daemon may take to answer before its endpoint counts as {@link stalled}. */
const REPLY_TIMEOUT_MS = 10_000;

// Storage is synchronous. Only this worker runs the asynchronous daemon client; its
// dedicated reply port and futex do not pump user code inside a storage mutation.
class LeaseBridge {
	readonly #worker: Worker;
	readonly #state = new Int32Array(new SharedArrayBuffer(3 * Int32Array.BYTES_PER_ELEMENT)); // [reply counter, link state, handoff wait ms]
	readonly #recovery = crypto.randomUUID();
	readonly #ownerPath = leaseOwnerPath(moduleStateDir(SESSION_LEASES_KIND), this.#recovery);
	#owner?: FileLock;
	readonly #replies: MessagePort;
	#controls: Promise<void> = Promise.resolve();
	/** Replies taken off the port; the reply counter is ahead of it while one waits there. */
	#taken = 0;
	/** Posted requests without a reply yet, oldest first: the lease a claim is for, undefined for a release. */
	readonly #posted: (HeldLease | undefined)[] = [];
	#watchdog: Timer | undefined;
	#closed = false;

	constructor(
		readonly endpoint: string,
		dir: string,
		tcp: string | undefined,
	) {
		const entry = workerHostEntry();
		this.#worker = entry
			? new Worker(entry, { type: "module", argv: [SESSION_LEASE_WORKER_ARG] })
			: new Worker(new URL("./lease-worker.ts", import.meta.url).href, { type: "module" });
		this.#worker.unref();
		const { port1, port2 } = new MessageChannel();
		this.#replies = port1;
		this.#worker.addEventListener("message", (event: MessageEvent<LeaseWorkerEvent>) => {
			const message = event.data;
			if (message.type === "closed") this.#worker.terminate();
			// A move control still on its way must not freeze a realm its thaw can no longer reach.
			else if (this.#closed) return;
			else if (message.type === "lost") this.close();
			else if (message.type === "replied") this.#drain();
			else this.#controls = this.#controls.then(() => this.#apply(message.id, message.control));
		});
		this.#worker.addEventListener("close", () => this.close());
		this.#worker.addEventListener("error", () => this.close());
		this.#worker.postMessage(
			{
				type: "init",
				replies: port2,
				state: this.#state,
				dir,
				tcp,
				recovery: this.#recovery,
			} satisfies LeaseWorkerInput,
			[port2],
		);
	}

	async #apply(id: string, control: MoveControl): Promise<void> {
		try {
			if (control.phase === "freeze") {
				for (const id of control.ids) {
					if (heldKeys.get(`session:${id}`)?.rawHolders) {
						throw new Error(`Session ${id} has an uncooperative session holder`);
					}
				}
			}
			// The runtime depends on storage. Load it in the claiming realm only on an inbound move.
			const { applyMoveControl }: typeof LiveProjectMove = require("./live-project-move");
			await applyMoveControl(control);
			if (!this.#closed) this.#worker.postMessage({ type: "ack", id } satisfies LeaseWorkerInput);
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			if (!this.#closed) this.#worker.postMessage({ type: "ack", id, error: detail } satisfies LeaseWorkerInput);
			else logger.error("Session move notification failed after the connection closed", { error: detail });
		}
	}

	/**
	 * Shut the connection, then the worker: ending the thread alone leaves its sockets open, and the
	 * daemon refuses the next bridge a claim this one still holds. The owner's lock goes first, so the
	 * daemon frees those claims instead of reserving them. Leases granted through this bridge stay fenced.
	 */
	close(): void {
		if (this.#closed) return;
		this.#closed = true;
		Atomics.store(this.#state, 1, 1);
		clearTimeout(this.#watchdog);
		if (bridges.get(this.endpoint) === this) bridges.delete(this.endpoint);
		this.#owner?.release();
		if (this.#owner && process.platform !== "win32") fs.rmSync(this.#ownerPath, { force: true });
		this.#replies.close();
		this.#worker.postMessage({ type: "close" } satisfies LeaseWorkerInput);
		// Do not invent a thaw on transport loss: the coordinator might already
		// have published paths this realm has not received.
	}

	/** A replacement daemon can still restore claims while the link is recovering (2). */
	get lost(): boolean {
		return Atomics.load(this.#state, 1) === 1;
	}

	assertConnected(): void {
		// Keep the normal append path IPC-free. Only a daemon handoff parks the synchronous writer.
		if (Atomics.load(this.#state, 1) === 0) return;
		if (!waitPast(this.#state, 1, 2, DAEMON_RECOVERY_TIMEOUT_MS)) {
			this.close();
			throw new Error("Session lease recovery timed out");
		}
		if (this.lost) throw new Error("Session lease daemon connection was lost");
	}

	/** One synchronous request. Posted requests are settled first, so this one never runs on an undecided claim. */
	request(request: LeaseRequest): boolean | boolean[] | null | undefined {
		this.settle();
		this.assertConnected();
		this.#send(request, false);
		if (!this.#awaitReply()) {
			this.#stall();
			throw new Error(`Session lease ${request.method} timed out`);
		}
		const reply = this.#takeReply();
		if (!reply) {
			this.close();
			throw new Error("Session lease daemon connection was lost");
		}
		if ("error" in reply) throw new Error(reply.error);
		return reply.result;
	}

	#send(request: LeaseRequest, posted: boolean): void {
		if ((request.method === "claim" || request.method === "takeJournal") && !this.#owner) {
			if (process.platform !== "win32")
				fs.mkdirSync(moduleStateDir(SESSION_LEASES_KIND), { recursive: true, mode: 0o700 });
			this.#owner = FileLock.tryAcquire(this.#ownerPath);
			if (!this.#owner.acquired) throw new Error("Could not reserve session lease owner");
		}
		this.#worker.postMessage({ type: "request", posted, ...request } satisfies LeaseWorkerInput);
	}

	/** Close the bridge to a daemon that did not answer in time and hold back the next one; returns for how long. */
	#stall(): number {
		// A grant can race the timeout. Closing also relinquishes the owner's recovery lock.
		this.close();
		const delayMs = Math.min((stalls.get(this.endpoint)?.delayMs ?? STALL_MIN_MS / 2) * 2, STALL_MAX_MS);
		stalls.set(this.endpoint, { retryAt: Date.now() + delayMs, delayMs });
		return delayMs;
	}

	/** Wait for the oldest unanswered request's reply; false when the daemon did not answer in time. */
	#awaitReply(): boolean {
		if (waitPast(this.#state, 0, this.#taken, REPLY_TIMEOUT_MS)) return true;
		const handoff = Atomics.load(this.#state, 2);
		return handoff > 0 && waitPast(this.#state, 0, this.#taken, handoff);
	}

	#takeReply(): LeaseReply | undefined {
		this.#taken++;
		stalls.delete(this.endpoint);
		return receiveMessageOnPort(this.#replies)?.message;
	}

	/** Send a request without waiting; `lease` is the one a claim is for. */
	#post(request: LeaseRequest, lease?: HeldLease): void {
		this.#send(request, true);
		if (this.#posted.push(lease) === 1) this.#watch(REPLY_TIMEOUT_MS);
	}

	/** Hold the oldest posted request to the deadline a synchronous one gets. */
	#watch(timeoutMs: number, { extended = false } = {}): void {
		clearTimeout(this.#watchdog);
		this.#watchdog = setTimeout(() => {
			const taken = this.#taken;
			this.#drain();
			if (this.#closed || this.#taken !== taken) return; // Answered behind a busy event loop.
			const handoff = Atomics.load(this.#state, 2);
			if (handoff && !extended) this.#watch(handoff, { extended: true });
			else this.#stallPosted();
		}, timeoutMs).unref();
	}

	#stallPosted(): void {
		const retryInMs = this.#stall();
		logger.warn("Session lease enrollment timed out; continuing without the daemon", { retryInMs });
	}

	/**
	 * Claim this endpoint's offline leases without waiting: connecting to a daemon that just restarted takes
	 * long enough to freeze the UI. Each reply is applied when it arrives, or by {@link settle}.
	 */
	enroll(): void {
		for (const [lease, endpoint] of offline) {
			if (endpoint !== this.endpoint || this.#posted.includes(lease)) continue;
			const { profile, key, session } = lease;
			this.#post({ method: "claim", params: { profile, key, session } }, lease);
		}
	}

	/** Wait for the reply to every posted request. */
	settle(): void {
		while (this.#posted.length && !this.lost) {
			if (!this.#awaitReply()) return this.#stallPosted();
			this.#applyPosted();
		}
	}

	/** Apply the replies to posted requests that already arrived. */
	#drain(): void {
		while (this.#posted.length && !this.lost && Atomics.load(this.#state, 0) !== this.#taken) this.#applyPosted();
	}

	#applyPosted(): void {
		const lease = this.#posted.shift();
		const reply = this.#takeReply();
		clearTimeout(this.#watchdog);
		if (this.#posted.length) this.#watch(REPLY_TIMEOUT_MS);
		// Without an answer, or with no running daemon behind the endpoint, the lease stays offline.
		if (!lease || !reply || this.lost || ("result" in reply && reply.result === null)) return;
		const granted = "result" in reply && reply.result;
		if (!offline.has(lease)) {
			// Released while its claim was on the way.
			if (granted) this.#post({ method: "release", params: { profile: lease.profile, key: lease.key } });
			return;
		}
		if (granted) lease.client = this;
		else {
			const refusal =
				"error" in reply ? reply.error : `Another writer holds ${lease.key}; cannot enroll an offline session`;
			failEnrollment(lease, new Error(refusal));
		}
		offline.delete(lease);
		stopEmptyRetry();
	}
}

/**
 * Wait for the shared word to change, not just a notification. A late notify from the previous
 * reply or recovery can wake the next wait before its own result is ready.
 */
function waitPast(state: Int32Array, index: number, seen: number, timeoutMs: number): boolean {
	const deadline = performance.now() + timeoutMs;
	for (;;) {
		if (Atomics.load(state, index) !== seen) return true;
		const left = deadline - performance.now();
		if (left <= 0) return false;
		Atomics.wait(state, index, seen, left);
	}
}

const bridges = new Map<string, LeaseBridge>();
const STALL_MIN_MS = 1_000;
const STALL_MAX_MS = 60_000;
/** Endpoints whose daemon did not answer in time, and when a bridge may talk to each again. */
const stalls = new Map<string, { retryAt: number; delayMs: number }>();

/** Whether `endpoint`'s daemon recently left a request unanswered, and may not be asked again yet. */
function stalled(endpoint: string): boolean {
	return Date.now() < (stalls.get(endpoint)?.retryAt ?? 0);
}

function daemonTarget() {
	const tcp = process.env[DAEMON_TCP_ENV];
	const socket = daemonEndpoint();
	return { endpoint: tcp ? `${socket}\u0000${tcp}` : socket, socket, tcp };
}

function bridge({ endpoint, socket, tcp } = daemonTarget()): LeaseBridge | undefined {
	if (stalled(endpoint)) throw new Error("Session lease daemon recently timed out");
	const existing = bridges.get(endpoint);
	if (existing && !existing.lost) return existing;
	// A lost bridge can still be registered until the host handles its worker's `lost` event.
	existing?.close();
	// The test runner must never reach the user's daemon, only one a test isolated via the env.
	if (!tcp && isBunTestRuntime() && !process.env[DAEMON_DIR_ENV]) return undefined;
	if (
		!tcp &&
		process.platform !== "win32" &&
		!fs.lstatSync(socket, { throwIfNoEntry: false }) &&
		!hasLeaseReservations()
	)
		return undefined;
	const client = new LeaseBridge(endpoint, daemonDir(), tcp);
	bridges.set(endpoint, client);
	return client;
}

export interface LeaseHandle {
	assertHeld(): void;
	release(): void;
}
interface HeldLease {
	key: string;
	profile: string;
	session?: SessionOwnerInfo;
	client?: LeaseBridge;
	share: boolean;
	refs: number;
	rawHolders: number;
	handingOff?: boolean;
	error?: Error;
}
const heldKeys = new Map<string, HeldLease>();
const offline = new Map<HeldLease, string>();
// A managed descriptor can outlive the session's initial offline registration.
// A refused enrollment must also stop that descriptor from writing unlocked.
const failedProfiles = new Map<string, Set<HeldLease>>();
let retry: Timer | undefined;

function stopEmptyRetry(): void {
	if (!offline.size && retry) {
		clearInterval(retry);
		retry = undefined;
	}
}

function failEnrollment(lease: HeldLease, error: unknown): void {
	lease.error = error instanceof Error ? error : new Error(String(error));
	let failed = failedProfiles.get(lease.profile);
	if (!failed) failedProfiles.set(lease.profile, (failed = new Set()));
	failed.add(lease);
	logger.error("Could not enroll an offline session lease", { error: lease.error.message });
}

/** Claim offline leases and wait for the answers. An unanswered enrollment leaves its lease offline. */
function enrollOffline(target = daemonTarget()): void {
	if (!offline.size || stalled(target.endpoint)) return;
	const client = bridge(target);
	client?.enroll();
	client?.settle();
}

/** Enrollment can lose the bridge. Existing grants stay fenced on it; new requests need a live bridge. */
function enrolledBridge(target = daemonTarget()): LeaseBridge | undefined {
	enrollOffline(target);
	return bridge(target);
}

function watchOffline(lease: HeldLease, endpoint: string): void {
	offline.set(lease, endpoint);
	// A CLI can start its daemon lazily, after a draft has already opened.
	// Idle drafts have no later append on which to notice that transition.
	if (!retry)
		retry = setInterval(() => {
			const target = daemonTarget();
			if (stalled(target.endpoint)) return;
			try {
				bridge(target)?.enroll();
			} catch (error) {
				for (const [pending, address] of offline) {
					if (address !== target.endpoint) continue;
					failEnrollment(pending, error);
					offline.delete(pending);
				}
				stopEmptyRetry();
			}
		}, 500).unref();
}

function assertProfile(profile: string): void {
	const failed = failedProfiles.get(profile);
	if (failed) throw failed.values().next().value!.error;
}

/** A held key can be shared by managers/writers in this realm, but never by a GC reservation. */
export function claimLease(
	profile: string,
	key: string,
	{ share, session, managed }: { share: boolean; session?: SessionOwnerInfo; managed?: boolean },
): LeaseHandle | null {
	if (isParking()) throw new Error("Cannot claim a journal during hibernation teardown");
	assertProfile(profile);
	let held = heldKeys.get(key);
	if (held) {
		if (held.handingOff) throw new Error("Journal lease is being transferred");
		if (!share || !held.share || held.profile !== profile) return null;
		held.client?.assertConnected();
		if (session && managed && held.refs === held.rawHolders) updateSessionOwner(profile, session);
		held.refs++;
		if (managed && !held.client && !offline.has(held)) watchOffline(held, daemonTarget().endpoint);
	} else {
		const target = daemonTarget();
		const client = enrolledBridge(target);
		assertProfile(profile);
		const granted = client?.request({ method: "claim", params: { profile, key, session } });
		if (granted === false) return null;
		held = { key, profile, session, client: granted === true ? client : undefined, refs: 1, rawHolders: 0, share };
		heldKeys.set(key, held);
		if (!held.client && (key.startsWith("session:") || managed)) watchOffline(held, target.endpoint);
	}
	const raw = session !== undefined && !managed;
	if (raw) held.rawHolders++;
	return leaseHandle(held, raw);
}

function leaseHandle(claim: HeldLease, raw: boolean): LeaseHandle {
	const { key, profile } = claim;
	let released = false;
	return {
		assertHeld: () => {
			assertProfile(profile);
			if (claim.handingOff && !claim.session) throw new Error("Journal publisher is being transferred");
			claim.client?.assertConnected();
		},
		release: () => {
			if (released) return;
			released = true;
			if (raw) claim.rawHolders--;
			if (--claim.refs !== 0) return;
			heldKeys.delete(key);
			if (offline.delete(claim)) stopEmptyRetry();
			if (claim.error) {
				const failed = failedProfiles.get(profile)!;
				failed.delete(claim);
				if (!failed.size) failedProfiles.delete(profile);
			}
			if (!claim.client) return;
			try {
				claim.client.request({ method: "release", params: { profile, key } });
			} catch (error) {
				// Recovery may fail while release waits. Only terminal loss makes remote cleanup unnecessary.
				if (!claim.client.lost) throw error;
				claim.client.close();
			}
		},
	};
}

/** Pin the publish key independently of the descriptor, which closes before the final park check. */
export function offerJournalLease(offer: JournalOffer): (cancel: boolean) => void {
	const { profile, id, publish } = offer;
	const held = heldKeys.get(`session:${id}`);
	const client = held?.client;
	if (!client || !held?.session || held.profile !== profile || held.refs !== 1 || held.rawHolders) {
		throw new Error("Hibernation requires an exclusive, online daemon journal lease");
	}
	const key = `publish:${publish}`;
	const pin = claimLease(profile, key, { share: true, managed: true });
	if (!pin) throw new Error("Another writer holds the journal publish lease");
	const writer = heldKeys.get(key)!;
	try {
		if (writer.client !== client || client.request({ method: "offerJournal", params: offer }) !== true)
			throw new Error("Daemon cannot retain this session journal");
	} catch (error) {
		pin.release();
		throw error;
	}
	held.handingOff = true;
	writer.handingOff = true;
	return cancel => {
		try {
			if (cancel && client.request({ method: "cancelJournal", params: offer }) !== true)
				throw new Error("Daemon did not confirm journal ownership");
		} catch (error) {
			// The transfer may have committed without an ACK. Never resume writing under a stale local handle.
			failEnrollment(held, error);
			throw error;
		} finally {
			if (cancel) {
				held.handingOff = false;
				writer.handingOff = false;
			}
			pin.release();
		}
	};
}

/** Make the transferred pair available to the manager's ordinary refcounted claim/open paths. */
export function takeJournalLease(offer: JournalOffer, attach: () => void): void {
	const { profile, id, file, cwd, directories, publish } = offer;
	const key = `session:${id}`;
	const publication = `publish:${publish}`;
	assertProfile(profile);
	if (heldKeys.has(key) || heldKeys.has(publication)) throw new Error("Journal already has a local writer");
	const client = bridge();
	if (!client || client.request({ method: "takeJournal", params: offer }) !== true)
		throw new Error("Daemon did not transfer the parked journal");
	const writer = { key: publication, profile, client, refs: 1, rawHolders: 0, share: true };
	const session = { ...writer, key, session: { id, file, cwd, directories } };
	heldKeys.set(key, session);
	heldKeys.set(publication, writer);
	const owner = leaseHandle(session, false);
	const pin = leaseHandle(writer, false);
	try {
		attach();
	} finally {
		try {
			pin.release();
		} finally {
			owner.release();
		}
	}
}

/** Update an existing writer's identity without dropping its ownership or acquiring another reference. */
export function updateSessionOwner(profile: string, session: SessionOwnerInfo): void {
	assertProfile(profile);
	const key = `session:${session.id}`;
	const held = heldKeys.get(key);
	if (!held?.session || held.profile !== profile) throw new Error(`No ownership claim on ${session.id}`);
	if (held.handingOff) throw new Error("Journal lease is being transferred");
	if (!held.client) {
		enrollOffline();
		assertProfile(profile);
	}
	held.client?.request({ method: "updateOwner", params: { profile, key, session } });
	held.session = session;
}

/** This realm owns the session as a writer, not as a GC reservation. */
export function localLeaseHeld(profile: string, key: string): boolean {
	const lease = heldKeys.get(key);
	return lease?.profile === profile && lease.share;
}

export function tryAcquireSessionLease(sessionId: string, profile = getSessionsDir()): LeaseHandle | null {
	return claimLease(profile, `session:${sessionId}`, { share: false });
}

export interface SessionLeaseReport {
	held: string[];
	unknown: string[];
}

/** One non-acquiring broker probe for the whole batch. Local reservations count even offline. */
export function probeSessionLeases(ids: readonly string[], profile = getSessionsDir()): SessionLeaseReport {
	const report: SessionLeaseReport = { held: [], unknown: [] };
	if (!ids.length) return report;
	let remote: boolean[] | undefined;
	let failed = false;
	if (!ids.every(id => heldKeys.has(`session:${id}`))) {
		try {
			const client = enrolledBridge();
			const result = client?.request({ method: "probe", params: { profile, ids } });
			if (Array.isArray(result)) remote = result;
		} catch {
			failed = true;
		}
	}
	for (const [index, id] of ids.entries()) {
		if (heldKeys.has(`session:${id}`) || remote?.[index]) report.held.push(id);
		else if (failed) report.unknown.push(id);
	}
	return report;
}

export function isSessionLeaseHeld(id: string): boolean | null {
	const { held, unknown } = probeSessionLeases([id]);
	return unknown.length ? null : held.length !== 0;
}

/** Distribution smoke: exercise the bundled worker against the already-isolated, running daemon. */
export async function smokeTestSessionLeaseWorker(peer: DaemonClient): Promise<void> {
	const profile = getSessionsDir(daemonDir());
	const id = `smoke-${crypto.randomUUID()}`;
	const params = { profile, key: `session:${id}` };
	const lease = tryAcquireSessionLease(id, profile);
	if (!lease) throw new Error("Session lease worker smoke: first claim refused");
	try {
		const [held] = await peer.call<boolean[]>(SESSION_LEASES_KIND, "probe", { profile, ids: [id] });
		if (!held) throw new Error("Session lease worker smoke: daemon did not see the worker's claim");
	} finally {
		lease.release();
	}
	if (!(await peer.call<boolean>(SESSION_LEASES_KIND, "claim", params))) {
		throw new Error("Session lease worker smoke: worker did not release its claim");
	}
	try {
		if (!probeSessionLeases([id], profile).held.includes(id)) {
			throw new Error("Session lease worker smoke: worker did not see the peer's claim");
		}
	} finally {
		await peer.call(SESSION_LEASES_KIND, "release", params);
	}
}
