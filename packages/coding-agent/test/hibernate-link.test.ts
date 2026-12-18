import { expect, test } from "bun:test";
import { Link } from "@oh-my-pi/pi-coding-agent/hibernate/link";

test("a retained cell can call a tool back before returning, even with a delivery outstanding", async () => {
	const host: Link = new Link(frame => void ui.receive(structuredClone(frame)));
	const ui: Link = new Link(frame => void host.receive(structuredClone(frame)));
	const delivered = Promise.withResolvers<string>();
	ui.handle("mesh.deliver", () => delivered.promise);
	ui.handle("read", bytes => (bytes as Uint8Array).join("-"));
	host.handle("cell", () => host.call("read", Uint8Array.of(7, 8)));
	const receipt = host.call("mesh.deliver");
	expect(await ui.call("cell")).toBe("7-8");
	delivered.resolve("accepted");
	expect(await receipt).toBe("accepted");
});

test("a disconnected client fails outstanding calls rather than delivering them to its replacement", async () => {
	const messages: unknown[] = [];
	const old = new Link(frame => messages.push(frame));
	const receipt = old.call("mesh.deliver", "one");
	old.disconnect();
	await expect(receipt).rejects.toThrow("disconnected");
	await expect(old.call("mesh.deliver", "two")).rejects.toThrow("disconnected");
	expect(messages).toHaveLength(1);
});
