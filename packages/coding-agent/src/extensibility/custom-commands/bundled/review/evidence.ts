import * as path from "node:path";
import { VcsTreeNodeKind } from "@oh-my-pi/pi-natives";
import * as vcs from "@oh-my-pi/pi-natives/vcs";
import { normalizeToLF } from "../../../../edit/normalize";
import { formatNumberedLines } from "../../../../tools/hashline-format";
import { decodeUtf8Text } from "../../../../tools/read-format";

export interface ReviewExcerpt {
	citation: string;
	text: string;
}

export const MAX_REVIEW_EXCERPTS = 8;
const MAX_BLOB_BYTES = 1024 * 1024;
const MAX_TEXT_BYTES = 16 * 1024;
const TEXT_LIMIT = "Numbered excerpts must total at most 16 KiB of UTF-8 text.";
const SPEC = /^(.+)@([0-9a-f]{40}(?:[0-9a-f]{24})?):([^:]+):([1-9]\d*)-([1-9]\d*)$/i;
const UNSAFE_PATH = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const UNC = /^[\\/]{2}/;

class EvidenceError extends Error {
	constructor(reason: string) {
		super(`--evidence: ${reason}`);
	}
}

function parseEvidence(spec: string, sessionCwd: string, index: number) {
	const match = SPEC.exec(spec);
	if (!match || UNSAFE_PATH.test(spec)) {
		throw new EvidenceError("Use <local-root>@<full-commit-sha>:<file>:<first>-<last> without control characters.");
	}
	const directory = match[1]!;
	const sha = match[2]!.toLowerCase();
	const file = match[3]!;
	const first = Number(match[4]);
	const last = Number(match[5]);
	if (!directory.trim() || UNC.test(directory) || !/^(?:[a-z]:[\\/](?![\\/]))?[^:]+$/i.test(directory)) {
		throw new EvidenceError("Use a local checkout path, not a URL or network share.");
	}
	const root = path.resolve(sessionCwd, directory);
	const name = path.basename(root);
	if (UNC.test(root) || !name || name.includes("\\") || UNSAFE_PATH.test(name)) {
		throw new EvidenceError("Use a named local checkout root.");
	}
	if (!file.trim() || file.includes("\\") || file.split("/").some(part => !part || part === "." || part === "..")) {
		throw new EvidenceError("Use a repository-relative file path with / separators and no traversal.");
	}
	if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || last < first || last - first >= 200) {
		throw new EvidenceError("Choose an ascending range of at most 200 lines, starting at 1 or later.");
	}
	return { root, sha, file, first, last, index, citation: `${name}@${sha}:${file}:${first}-${last}` };
}

async function readCommittedText(root: string, sha: string, file: string, signal?: AbortSignal): Promise<string> {
	try {
		const repo = vcs.requireGit(root);
		if (path.relative(root, repo.info().repoRoot))
			throw new EvidenceError("Specify the checkout root, not a subdirectory.");
		const entry = await repo.treeEntryInfo(sha, file, signal);
		if (entry?.kind !== VcsTreeNodeKind.Blob) throw new EvidenceError("Choose a regular file present at the commit.");
		if (entry.size > MAX_BLOB_BYTES) throw new EvidenceError("Choose a file no larger than 1 MiB.");
		// Tree lookup also accepts trees and annotated tags. Require the commit object itself.
		if ((await repo.resolveRef(`${sha}^{commit}`, signal)) !== sha) {
			throw new EvidenceError("Pin the full SHA of a locally available commit.");
		}
		const { data, truncated } = await repo.readTreeBlob(sha, file, MAX_BLOB_BYTES, signal);
		if (truncated || data.byteLength !== entry.size) throw new EvidenceError("The committed file was truncated.");
		const source = decodeUtf8Text(data);
		if (source === null) throw new EvidenceError("Choose a UTF-8 text file without NUL bytes.");
		return source;
	} catch (error) {
		signal?.throwIfAborted();
		if (error instanceof EvidenceError) throw error;
		throw new EvidenceError("Cannot read the pinned file. Check the local checkout root, commit SHA and file path.");
	}
}

/** Freeze only the requested rows; never retain checkout paths or fall back to working files. */
export async function readReviewEvidence(
	specs: readonly string[],
	sessionCwd: string,
	signal?: AbortSignal,
): Promise<ReviewExcerpt[]> {
	signal?.throwIfAborted();
	if (specs.length > MAX_REVIEW_EXCERPTS) throw new EvidenceError(`Specify at most ${MAX_REVIEW_EXCERPTS} ranges.`);
	const ranges = specs.map((spec, index) => parseEvidence(spec, sessionCwd, index));
	const files = Map.groupBy(ranges, range => `${range.root}\0${range.sha}\0${range.file}`);
	const excerpts: ReviewExcerpt[] = [];
	let remaining = MAX_TEXT_BYTES;
	for (const group of files.values()) {
		const { root, sha, file } = group[0]!;
		const source = await readCommittedText(root, sha, file, signal);
		signal?.throwIfAborted();
		for (const { first, last, citation, index } of group) {
			// A final LF closes a row, not an extra empty one.
			let start = 0;
			let offset = 0;
			for (let line = 1; line <= last; line++) {
				if (offset >= source.length) throw new EvidenceError("Choose a range entirely within the committed file.");
				if (line === first) start = offset;
				const lf = source.indexOf("\n", offset);
				offset = lf < 0 ? source.length : lf + 1;
			}
			if (offset - start > remaining) throw new EvidenceError(TEXT_LIMIT);
			const text = formatNumberedLines(normalizeToLF(source.slice(start, offset)).replace(/\n$/, ""), first);
			remaining -= Buffer.byteLength(text);
			if (remaining < 0) throw new EvidenceError(TEXT_LIMIT);
			excerpts[index] = { citation, text };
		}
	}
	return excerpts;
}
