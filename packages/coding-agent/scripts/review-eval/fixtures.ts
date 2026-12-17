function patch(file: string, hunk: string): string {
	const lines = hunk.split("\n");
	const before = lines.filter(line => !line.startsWith("+")).length;
	const after = lines.filter(line => !line.startsWith("-")).length;
	return `diff --git a/${file} b/${file}
--- a/${file}
+++ b/${file}
@@ -1,${before} +1,${after} @@
${hunk}
`;
}

const zones = patch(
	"zone.js",
	` const lanes = { north: 1, south: 2 };
 export function zone(code) {
-  return Object.hasOwn(lanes, code) ? lanes[code] : 0;
+  if (!Object.hasOwn(lanes, code)) throw new RangeError("unknown zone");
+  return lanes[code];
 }`,
);

const preview = `// preview.js
import { zone } from "./zone.js";
export function preview(code) {
  try { return { lane: zone(code) }; }
  catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
`;

const desk = `// store.js
export const tickets = [];
let sequence = 0n;
export function issue(title) {
  const number = ++sequence;
  tickets.push({ number, title });
  return number;
}
// desk.js
import { issue } from "./store.js";
import { receipt } from "./receipt.js";
export function open(title, allocate = issue) {
  return receipt(allocate(title));
}
`;

const receipt = ` export function receipt(number) {
-  return JSON.stringify({ ok: true });`;
const deskTest = ` import assert from "node:assert/strict";
 import { open } from "./desk.js";
-assert.deepEqual(JSON.parse(open("Lift")), { ok: true });`;

const labels =
	patch(
		"label.js",
		` export function label(raw) {
-  return raw.trim();
+  const text = raw.trim();
+  if (!text) throw new RangeError("empty label");
+  return text;
 }`,
	) +
	patch(
		"replace.js",
		` import { label } from "./label.js";
 export function replace(labels, raw) {
+  const next = label(raw);
   labels.length = 0;
-  labels.push(label(raw));
+  labels.push(next);
 }`,
	);

const editor = `// editor.js
import { replace } from "./replace.js";
import { append } from "./append.js";
// Each edit applies all its labels or leaves the document unchanged.
export function edit(labels, action, values) {
  if (action === "replace") return replace(labels, values[0]);
  return append(labels, values);
}
`;

const delivery = patch(
	"delivery.js",
	` export async function deliver(send) {
-  return send();
+  try { return await send(); }
+  catch (error) {
+    if (error?.code !== "TIMEOUT") throw error;
+    return send();
+  }
 }`,
);

const printer = `// print.js
import { deliver } from "./delivery.js";
import { submit } from "./submit.js";
// Every print request carries a fresh, nonempty job ID.
export function print(job, enqueue) {
  return deliver(() => submit(job, enqueue));
}
// submit.js
// enqueue(job, key?) guarantees one print per supplied key, including concurrent calls.
export function submit(job, enqueue) {`;

const dueDates = patch(
	"due.js",
	` export function due(today, days) {
-  return today + Math.max(1, days);
+  if (days < 1) throw new RangeError("invalid loan length");
+  return today + days;
 }`,
);

const library = `// stock.js
export const stock = { available: 2, dueDates: [] };
export function transact(work) {
  const draft = structuredClone(stock);
  const result = work(draft);
  Object.assign(stock, draft);
  return result;
}
// loans.js
import { due } from "./due.js";
import { transact } from "./stock.js";
// Dates and durations are integer days. A declined loan returns null and consumes no copy.
export function quote(today, days) {
  try { return due(today, days); }
  catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
export function borrow(today, days) {`;

const frames = patch(
	"record.js",
	` import { submit } from "./output.js";
 export function record(samples, sink) {
+  const frame = new Uint8Array(2);
   for (const [left, right] of samples) {
-    const frame = new Uint8Array(2);
     frame[0] = left;
     frame[1] = right;
     submit(sink, frame);
   }
 }`,
);

const output = `// output.js
// External audio sink accepts one unsigned 8-bit stereo frame per write, in playback order.
export function submit(sink, frame) {`;

export const cases: { id: string; diff: string; context: string }[] = [
	{
		id: "s4j",
		diff:
			patch(
				"receipt.js",
				`${receipt}
+  return JSON.stringify({ ok: true, number: String(number) });
 }`,
			) +
			patch(
				"desk.test.js",
				`${deskTest}
+assert.deepEqual(JSON.parse(open("Lift")), { ok: true, number: "1" });`,
			),
		context: desk,
	},
	{
		id: "v7n",
		diff: zones,
		context: `${preview}// route.js
import { zone } from "./zone.js";
export function route(code, pending, bins) {
  if (!pending.length) return 204;
  try {
    const box = pending.shift();
    bins.push({ lane: zone(code), box });
    return 201;
  } catch (error) {
    if (error instanceof RangeError) return 422;
    throw error;
  }
}
`,
	},
	{
		id: "b5t",
		diff: delivery,
		context: `${printer}
  return enqueue(job, job.id);
}
`,
	},
	{
		id: "r2f",
		diff: labels,
		context: `${editor}// append.js
import { label } from "./label.js";
export function append(labels, values) {
  for (const raw of values) labels.push(label(raw));
}
`,
	},
	{
		id: "d8w",
		diff:
			patch(
				"receipt.js",
				`${receipt}
+  return JSON.stringify({ ok: true, number });
 }`,
			) +
			patch(
				"desk.test.js",
				`${deskTest}
+assert.deepEqual(JSON.parse(open("Lift", () => "1")), { ok: true, number: "1" });`,
			),
		context: desk,
	},
	{
		id: "h6c",
		diff: labels,
		context: `${editor}// append.js
import { label } from "./label.js";
export function append(labels, values) {
  const next = values.map(label);
  for (const text of next) labels.push(text);
}
`,
	},
	{
		id: "x9m",
		diff: delivery,
		context: `${printer}
  return enqueue(job);
}
`,
	},
	{
		id: "k3p",
		diff: zones,
		context: `${preview}// route.js
import { zone } from "./zone.js";
export function route(code, pending, bins) {
  if (!pending.length) return 204;
  try {
    const lane = zone(code);
    bins.push({ lane, box: pending.shift() });
    return 201;
  } catch (error) {
    if (error instanceof RangeError) return 422;
    throw error;
  }
}
`,
	},
	{
		id: "n8q",
		diff: dueDates,
		context: `${library}
  try {
    return transact(draft => {
      if (!draft.available) return null;
      draft.available--;
      const date = due(today, days);
      draft.dueDates.push(date);
      return date;
    });
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}
`,
	},
	{
		id: "p4a",
		diff: frames,
		context: `${output}
  sink.write(frame);
}
`,
	},
	{
		id: "w2e",
		diff: dueDates,
		context: `${library}
  return transact(draft => {
    if (!draft.available) return null;
    draft.available--;
    try {
      const date = due(today, days);
      draft.dueDates.push(date);
      return date;
    } catch (error) {
      if (error instanceof RangeError) return null;
      throw error;
    }
  });
}
`,
	},
	{
		id: "f7u",
		diff: frames,
		context: `${output}
  sink.write(frame.slice());
}
`,
	},
];
