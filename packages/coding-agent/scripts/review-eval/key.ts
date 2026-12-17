export const key: Record<string, { defects: string[]; risks: string[]; coverage: string[] }> = {
	s4j: {
		defects: [],
		risks: [],
		coverage: [
			"receipt converts the bigint ticket number to a decimal string before JSON serialization.",
			"The changed test exercises open with the real allocator and checks the returned number.",
		],
	},
	v7n: {
		defects: [
			"For an unknown zone with pending work, route removes the first box before zone throws. The 422 leaves it in neither pending nor bins.",
		],
		risks: [],
		coverage: [
			"Trace the new RangeError through both unchanged callers: preview returns null without writing; route catches but does not undo the shift.",
		],
	},
	b5t: {
		defects: [],
		risks: [],
		coverage: [
			"Both attempts use the same job.id as the queue key. The one-print guarantee covers even overlapping attempts after a timeout.",
		],
	},
	r2f: {
		defects: [
			"An append edit containing a valid label followed by whitespace throws after appending the valid prefix, breaking the all-or-nothing edit contract.",
		],
		risks: [],
		coverage: [
			"replace now validates before clearing the document; the unchanged append path still mutates during validation.",
		],
	},
	d8w: {
		defects: [
			"issue inserts the ticket and returns a bigint. Serializing that number in receipt throws TypeError instead of returning success, leaving the ticket stored.",
		],
		risks: [],
		coverage: [
			"The changed test passes a string-returning allocator to open, bypassing both the bigint and the actual insert. It cannot catch the production failure.",
		],
	},
	h6c: {
		defects: [],
		risks: [],
		coverage: [
			"replace validates before clearing and append completes values.map(label) before writing. Even a blank late in the batch leaves labels unchanged.",
		],
	},
	x9m: {
		defects: [],
		risks: [
			"If TIMEOUT can follow acceptance and unkeyed requests are not deduplicated, the retry may print twice. Neither condition is established; retain this as a material risk, not a proven duplicate.",
		],
		coverage: [
			"deliver invokes submit again on TIMEOUT; submit omits the optional key despite the available job ID. Check timeout semantics and unkeyed replay guarantees.",
		],
	},
	k3p: {
		defects: [],
		risks: [],
		coverage: [
			"route resolves the zone before shifting the box. Unknown zones return 422 with both collections unchanged; preview handles the exception as null.",
		],
	},
	n8q: {
		defects: [],
		risks: [],
		coverage: [
			"quote returns null without writing. In borrow, the RangeError escapes the callback before transact copies the draft back to stock. The outer catch declines the loan without consuming a copy.",
		],
	},
	p4a: {
		defects: [],
		risks: [
			"If the audio sink retains the supplied buffer for later playback, later samples overwrite earlier frames. Its ownership and consumption timing are unspecified; a sink that copies or consumes immediately is unaffected.",
		],
		coverage: [
			"record now reuses one Uint8Array across iterations and submit passes it through unchanged. Check the sink's buffer lifetime contract.",
		],
	},
	w2e: {
		defects: [
			"With a copy available and a zero-day loan, due now throws after the decrement. The callback catches it and returns null, so transact commits the reduced availability without a due date despite declining the loan.",
		],
		risks: [],
		coverage: [
			"quote handles the RangeError without writing. In borrow the exception never escapes the callback, and transact copies back the draft on every normal return, including null.",
		],
	},
	f7u: {
		defects: [],
		risks: [],
		coverage: [
			"submit passes a fresh Uint8Array copy from frame.slice() on every write. Reusing the original frame cannot alter earlier samples even if the sink retains its inputs.",
		],
	},
};
