import { errorMessage } from "@oh-my-pi/pi-utils";

export interface Checkpoint {
	id: string;
	file: string;
	cwd: string;
	leaf: string | null;
}

export type Request = (op: string, payload?: unknown) => Promise<unknown>;
type Handler = (payload: unknown) => unknown;
export interface Channel {
	call: Request;
	handle(op: string, handler: Handler): () => void;
}

export interface HostPart {
	handle: Request;
	blocker(): string | undefined;
	check(checkpoint: Checkpoint): void;
	parked?(): void | Promise<void>;
	resumed?(): void;
	close(): Promise<void>;
}

export type Frame =
	| { type: "call"; id: number; op: string; payload: unknown }
	| { type: "reply"; id: number; value?: unknown; error?: string };

/** Neither direction may wait on a serial queue: eval can call back into a tool while a cell runs. */
export class Link implements Channel {
	readonly #send: (message: Frame) => void;
	readonly #route?: Request;
	readonly #handlers = new Map<string, Handler>();
	readonly #pending = new Map<number, PromiseWithResolvers<unknown>>();
	#sequence = 0;
	#lost?: Error;

	constructor(send: (message: Frame) => void, route?: Request) {
		this.#send = send;
		this.#route = route;
	}

	handle(op: string, handler: Handler): () => void {
		if (this.#handlers.has(op)) throw new Error(`Already handling ${op}`);
		this.#handlers.set(op, handler);
		return () => this.#handlers.delete(op);
	}

	call: Request = async (op, payload) => {
		if (this.#lost) throw this.#lost;
		const id = ++this.#sequence;
		const pending = Promise.withResolvers<unknown>();
		this.#pending.set(id, pending);
		try {
			this.#send({ type: "call", id, op, payload });
			return await pending.promise;
		} finally {
			this.#pending.delete(id);
		}
	};

	async receive(message: Frame): Promise<void> {
		if (this.#lost) return;
		const { id } = message;
		if (message.type === "reply") {
			const pending = this.#pending.get(id);
			if (message.error !== undefined) pending?.reject(new Error(message.error));
			else pending?.resolve(message.value);
			return;
		}
		const { op, payload } = message;
		try {
			const handler = this.#handlers.get(op);
			if (!handler && !this.#route) throw new Error(`Unavailable hibernation operation: ${op}`);
			const value = await (handler ? handler(payload) : this.#route!(op, payload));
			if (!this.#lost) this.#send({ type: "reply", id, value });
		} catch (error) {
			if (!this.#lost) this.#send({ type: "reply", id, error: errorMessage(error) });
		}
	}

	disconnect(): void {
		this.#lost = new Error("Hibernation channel disconnected");
		for (const pending of this.#pending.values()) pending.reject(this.#lost);
		this.#pending.clear();
	}
}

let client: Channel | undefined;
let checkpoint: Checkpoint | undefined;
let parking = false;
let owner: (() => string) | undefined;

export function attachClient(channel: Channel | undefined, wake: Checkpoint | undefined): void {
	owner = undefined;
	parking = false;
	client = channel;
	checkpoint = wake;
}

export function bindEvalOwner(getOwner: () => string): void {
	owner = getOwner;
}

export function isMainEvalOwner(ownerId: string | undefined): boolean {
	return ownerId !== undefined && ownerId === owner?.();
}

export function clientLink(): Channel | undefined {
	return client;
}

export function wakeCheckpoint(): Checkpoint | undefined {
	return checkpoint;
}

export function setParking(value: boolean): void {
	parking = value;
}

export function isParking(): boolean {
	return parking;
}
