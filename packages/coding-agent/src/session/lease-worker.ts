import { parentPort } from "node:worker_threads";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { consumeWorkerInbox } from "@oh-my-pi/pi-utils/worker-host";
import { DaemonRejectedError, probeDaemon, resumeDaemon } from "../daemon/client";
import {
	DAEMON_DIR_ENV,
	DAEMON_RECOVERY_TIMEOUT_MS,
	DAEMON_TCP_ENV,
	type DaemonClient,
	type DaemonTunnel,
} from "../daemon/protocol";
import { JsonLineDecoder } from "../mcp/host/contract";
import type { LeaseReply, LeaseRequest, LeaseWorkerEvent, LeaseWorkerInput } from "./lease-client";
import { hasLeaseReservations } from "./lease-recovery";
import { type MoveControl, remapSessionOwner, SESSION_LEASES_CAPABILITY, SESSION_LEASES_KIND } from "./move-control";

/** How long a probe that found no usable daemon holds back the next one. */
const PROBE_RETRY_MS = 1_000;

if (!parentPort) throw new Error("Session lease worker requires a parent port");
const host = parentPort;
let replies: MessagePort;
let state: Int32Array;
let recovery: string;
let daemon: DaemonClient | undefined;
let listener: DaemonTunnel | undefined;
let resumable = false;
let recovering: Promise<void> | undefined;
let lost = false;
let nextProbeAt = 0;
// The host refcounts locally: each key has exactly one remote grant, even with several managers.
const claims = new Map<string, Extract<LeaseRequest, { method: "claim" }>["params"]>();
const controls = new Map<string, MoveControl>();
const frozen = new Map<string, Set<string>>();
let changingClaims = false;

function closeLink(): void {
	const old = daemon;
	daemon = undefined;
	listener?.close();
	listener = undefined;
	old?.close();
}

function fail(error: unknown): void {
	if (lost) return;
	lost = true;
	Atomics.store(state, 1, 1);
	Atomics.notify(state, 1);
	closeLink();
	host.postMessage({ type: "lost", error: errorMessage(error) } satisfies LeaseWorkerEvent);
}

function disconnected(client: DaemonClient): void {
	if (client !== daemon || lost) return;
	closeLink();
	if (recovering) return;
	// A disconnect is never proof that a move rolled back. Do not invent a thaw or resume stale paths.
	if (frozen.size || controls.size || (!resumable && claims.size)) {
		fail(new Error("Session lease connection lost during a move or on a legacy daemon"));
		return;
	}
	if (!claims.size && !(resumable && changingClaims)) return;
	if (Atomics.compareExchange(state, 1, 0, 2) !== 0) return;
	recovering = restore().then(() => {
		recovering = undefined;
		Atomics.compareExchange(state, 1, 2, 0);
		Atomics.notify(state, 1);
	}, fail);
}

async function connect(start: boolean): Promise<DaemonClient | undefined> {
	if (start) Atomics.store(state, 2, DAEMON_RECOVERY_TIMEOUT_MS);
	const client = start
		? await resumeDaemon(disconnected)
		: await probeDaemon({
				strict: true,
				capability: SESSION_LEASES_CAPABILITY,
				onHandoff: waitMs => Atomics.store(state, 2, waitMs),
				awaitRestart: false,
				onDisconnect: disconnected,
			});
	// The host closed the bridge while this connected.
	if (lost) {
		client?.close();
		throw new Error("Session lease daemon connection was lost");
	}
	if (client && client.welcome.caps[SESSION_LEASES_KIND] !== SESSION_LEASES_CAPABILITY.version) {
		client.close();
		throw new Error("No compatible session lease daemon for recovery");
	}
	daemon = client;
	return client;
}

async function listen(client: DaemonClient): Promise<void> {
	const invitation = await client.call<string | { channel: string }>(SESSION_LEASES_KIND, "listen", {
		recovery,
		claims: [...claims.values()],
	});
	// A v1 daemon predating recovery ignores the extra parameters and returns just the channel.
	resumable = typeof invitation !== "string";
	if (!resumable && claims.size) throw new Error("Replacement daemon cannot recover session leases");
	const channel = typeof invitation === "string" ? invitation : invitation.channel;
	const { unit } = await client.open({ kind: SESSION_LEASES_KIND, scope: { kind: "global" }, key: "room" });
	const tunnel = await client.attach(unit.id, channel);
	if (daemon !== client) {
		tunnel.close();
		throw new Error("Session lease daemon disconnected during attach");
	}
	listener = tunnel;
	const decoder = new JsonLineDecoder();
	tunnel.start(
		chunk => {
			if (daemon !== client) return;
			try {
				for (const line of decoder.push(chunk)) {
					const { id, control } = JSON.parse(line) as { id: string; control: MoveControl };
					controls.set(id, control);
					if (control.phase === "freeze") {
						let ids = frozen.get(control.token);
						if (!ids) frozen.set(control.token, (ids = new Set()));
						for (const id of control.ids) ids.add(id);
					}
					host.postMessage({ type: "control", id, control } satisfies LeaseWorkerEvent);
				}
			} catch (error) {
				fail(error);
			}
		},
		() => disconnected(client),
	);
}

async function restore(): Promise<void> {
	const client = await connect(true);
	if (!client) throw new Error("Session lease daemon did not restart");
	await listen(client);
	if (client !== daemon) throw new Error("Session lease recovery interrupted");
}

async function call(request: LeaseRequest): Promise<boolean | boolean[] | null | undefined> {
	if (recovering) await recovering;
	if (lost) throw new Error("Session lease daemon connection was lost");
	if (!daemon) {
		if (performance.now() >= nextProbeAt && !(await connect(false))) nextProbeAt = performance.now() + PROBE_RETRY_MS;
		if (!daemon && hasLeaseReservations()) await connect(true);
		if (!daemon) return null;
	}
	const client = daemon;
	if ((request.method === "claim" || request.method === "takeJournal") && !listener) await listen(client);
	// A released handle is gone even if its reply is lost. Never re-enroll it on another connection.
	if (request.method === "release") claims.delete(request.params.key);
	changingClaims = request.method === "release" || request.method === "claim" || request.method === "takeJournal";
	let result: unknown;
	try {
		result = await client.call<unknown>(SESSION_LEASES_KIND, request.method, request.params);
		if (client !== daemon) throw new Error("Session lease connection changed during request");
	} catch (error) {
		if (!(error instanceof DaemonRejectedError)) disconnected(client);
		throw error;
	} finally {
		changingClaims = false;
	}
	if (request.method === "offerJournal" || request.method === "cancelJournal" || request.method === "takeJournal") {
		if (result !== true) throw new Error("Daemon refused journal handoff");
		if (request.method === "takeJournal") {
			const { profile, id, file, cwd, directories, publish } = request.params;
			const key = `session:${id}`;
			claims.set(key, { profile, key, session: { id, file, cwd, directories } });
			claims.set(`publish:${publish}`, { profile, key: `publish:${publish}` });
		}
		return true;
	}
	if (request.method === "release") return undefined;
	if (request.method === "updateOwner") {
		claims.set(request.params.key, request.params);
		return undefined;
	}
	if (request.method === "claim" && typeof result === "boolean") {
		if (result) claims.set(request.params.key, request.params);
		return result;
	}
	if (
		request.method === "probe" &&
		Array.isArray(result) &&
		result.length === request.params.ids.length &&
		result.every(v => typeof v === "boolean")
	)
		return result;
	throw new Error(`Invalid daemon session lease ${request.method} reply`);
}

// One request at a time: they share the connection and listener the first of them sets up, and
// the host matches replies to requests by order.
let queue: Promise<void> = Promise.resolve();
async function serve(message: Extract<LeaseWorkerInput, { type: "request" }>): Promise<void> {
	Atomics.store(state, 2, recovering ? DAEMON_RECOVERY_TIMEOUT_MS : 0);
	let reply: LeaseReply;
	try {
		try {
			reply = { result: await call(message) };
		} catch (error) {
			if (lost || error instanceof DaemonRejectedError) throw error;
			// A one-use grant cannot be replayed safely after an ambiguous transport failure.
			if (message.method === "takeJournal" || message.method === "offerJournal") throw error;
			if (!recovering && daemon) disconnected(daemon);
			if (recovering) await recovering;
			if (lost) throw error;
			reply = { result: message.method === "release" ? undefined : await call(message) };
		}
	} catch (error) {
		reply = { error: errorMessage(error) };
		if (!(error instanceof DaemonRejectedError) || message.method === "release") fail(error);
	}
	replies.postMessage(reply);
	Atomics.add(state, 0, 1);
	Atomics.notify(state, 0);
	if (message.posted) host.postMessage({ type: "replied" } satisfies LeaseWorkerEvent);
}

function receive(data: unknown): void {
	const message = data as LeaseWorkerInput;
	switch (message.type) {
		case "init":
			replies = message.replies;
			state = message.state;
			recovery = message.recovery;
			process.env[DAEMON_DIR_ENV] = message.dir;
			if (message.tcp) process.env[DAEMON_TCP_ENV] = message.tcp;
			else delete process.env[DAEMON_TCP_ENV];
			return;
		case "request":
			queue = queue.then(() => serve(message));
			return;
		case "close":
			fail(new Error("Session lease bridge closed"));
			// A request or recovery still connecting closes its own socket before it settles.
			void queue.then(() => recovering).then(() => host.postMessage({ type: "closed" } satisfies LeaseWorkerEvent));
			return;
		case "ack": {
			const control = controls.get(message.id);
			const client = daemon;
			if (!control || !client || lost) return;
			controls.delete(message.id);
			if (!message.error && control.phase === "thaw") frozen.delete(control.token);
			if (!message.error && control.phase === "moved") {
				const ids = frozen.get(control.token);
				if (ids) {
					for (const id of ids) {
						const claim = claims.get(`session:${id}`);
						if (claim?.session) claim.session = remapSessionOwner(claim.session, control.paths);
					}
				}
			}
			void client.call(SESSION_LEASES_KIND, "ack", { id: message.id, error: message.error }).catch(error => {
				// An expired ACK must not prevent the coordinator's subsequent thaw.
				if (!(error instanceof DaemonRejectedError)) disconnected(client);
			});
		}
	}
}
const inbox = consumeWorkerInbox();
if (inbox) inbox.bind(receive);
else host.on("message", receive);
