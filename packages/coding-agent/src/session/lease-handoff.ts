import * as fs from "node:fs";
import * as path from "node:path";
import { isRecord } from "@oh-my-pi/pi-utils/type-guards";
import type { Checkpoint } from "../hibernate/link";

/** A one-use capability travels only over the private child link and authenticated daemon RPC. */
export interface JournalOffer extends Checkpoint {
	profile: string;
	publish: string;
	directories: string[];
	token: string;
}

/** Detect replacement or edits without loading the transcript in the supervisor. */
export function journalStamp(file: string): string {
	const stat = fs.statSync(file, { bigint: true });
	if (!stat.isFile()) throw new Error("Expected a regular session journal");
	return `${stat.dev}:${stat.ino}:${stat.birthtimeNs}:${stat.size}:${stat.mtimeNs}`;
}

export function isJournalOffer(value: unknown): value is JournalOffer {
	return (
		isRecord(value) &&
		typeof value.id === "string" &&
		value.id.length > 0 &&
		typeof value.profile === "string" &&
		value.profile.length > 0 &&
		typeof value.file === "string" &&
		path.isAbsolute(value.file) &&
		typeof value.publish === "string" &&
		path.isAbsolute(value.publish) &&
		typeof value.cwd === "string" &&
		path.isAbsolute(value.cwd) &&
		(value.leaf === null || typeof value.leaf === "string") &&
		Array.isArray(value.directories) &&
		value.directories.every(dir => typeof dir === "string" && path.isAbsolute(dir)) &&
		typeof value.token === "string" &&
		value.token.length > 0
	);
}

export function assertJournalCheckpoint(expected: Checkpoint, actual: Checkpoint): void {
	if (
		expected.id !== actual.id ||
		expected.file !== actual.file ||
		expected.cwd !== actual.cwd ||
		expected.leaf !== actual.leaf
	) {
		throw new Error("Session journal checkpoint changed; refusing to switch files or branches");
	}
}
