import { expect, it } from "bun:test";
import { TempDir } from "@oh-my-pi/pi-utils";
import { DAEMON_DIR_ENV, GLOBAL_SCOPE } from "../../src/daemon/protocol";
import { DaemonStore } from "../../src/daemon/store";
import { type UnitConnection, UnitTable } from "../../src/daemon/units";

it.skipIf(process.platform === "win32")("defers handoff while a persistent service stops for restart", async () => {
	using dir = TempDir.createSync("omp-proc-restart-");
	const previousDir = process.env[DAEMON_DIR_ENV];
	const store = DaemonStore.open(dir.join("daemon.db"));
	const table = new UnitTable({ store, modules: [], resumed: false, leaseGraceMs: 0, onLivenessChange() {} });
	let blockedWhileStopping: boolean | undefined;
	const client: UnitConnection = {
		client: { connectionId: crypto.randomUUID(), pid: 0, build: "" },
		closed: false,
		send(event) {
			if (event.ev === "unit" && event.unit.state === "stopping") {
				blockedWhileStopping = table.upgradeBlocker() !== undefined;
			}
		},
	};
	process.env[DAEMON_DIR_ENV] = dir.path();
	try {
		await table.start();
		const { unit } = await table.open(client, {
			kind: "proc",
			scope: GLOBAL_SCOPE,
			key: "service",
			proc: {
				application: process.execPath,
				args: ["-e", "await Bun.stdin.text()"],
				env: {},
				cwd: dir.path(),
				pty: false,
			},
			policy: { hold: "persist", survive: "exec" },
			lease: false,
		});
		expect(table.upgradeBlocker()).toBeUndefined();
		table.watch(client);
		const restarted = await table.restart({ op: "restart", unit: unit.id });
		expect(blockedWhileStopping).toBe(true);
		expect(restarted.unit.generation).not.toBe(unit.generation);
		expect(restarted.unit.state).toBe("running");
		expect(table.upgradeBlocker()).toBeUndefined();
	} finally {
		await table.shutdown();
		store.close();
		if (previousDir === undefined) delete process.env[DAEMON_DIR_ENV];
		else process.env[DAEMON_DIR_ENV] = previousDir;
	}
});
