/**
 * U28 (I6): `wb daemon install` — idempotent user-unit install with the PATH drop-in,
 * daemon-reload on change, and enable/restart wiring through a fake systemctl.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY_UNIT = join(PKG, "deploy", "wayne-botd.service");
const WB = join(PKG, "bin", "wb");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { install } = await jiti.import("../daemon/install.ts");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-install-"));
let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

try {
	const xdg = join(tmp, "config");
	const fakeDir = join(tmp, "fakebin");
	mkdirSync(xdg, { recursive: true });
	mkdirSync(fakeDir, { recursive: true });
	const fakeCtl = join(fakeDir, "systemctl");
	const logPath = join(tmp, "systemctl.log");
	writeFileSync(
		fakeCtl,
		[
			"#!/usr/bin/env node",
			'import { appendFileSync } from "node:fs";',
			'appendFileSync(process.env.FAKE_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");',
			'process.exitCode = process.argv[3] === "is-active" ? Number(process.env.FAKE_ACTIVE ?? 3) : 0;',
			"",
		].join("\n"),
	);
	chmodSync(fakeCtl, 0o755);

	const unitDir = join(xdg, "systemd", "user");
	const unitPath = join(unitDir, "wayne-botd.service");
	const dropInPath = join(unitDir, "wayne-botd.service.d", "path.conf");
	const nodeDir = join(tmp, "node");
	const dropInFor = (dir) => `[Service]\nEnvironment=PATH=${dir}:%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin\n`;
	const opts = { configHome: xdg, systemctl: fakeCtl, nodeDir };
	process.env.FAKE_LOG = logPath;

	function calls() {
		return existsSync(logPath) ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
	}
	function expectCall(list, verb) {
		const at = list.findIndex((c) => c[0] === "--user" && c[1] === verb);
		ok(at !== -1, `no --user ${verb} call in ${JSON.stringify(list)}`);
		return at;
	}

	await check("U28: first install links the unit, writes the PATH drop-in, reloads, and enable --now", () => {
		const lines = install({ ...opts, now: true });
		strictEqual(lines.length, 4, JSON.stringify(lines));
		const linked = /^linked (.+) -> (.+)$/.exec(lines[0]);
		ok(linked, `expected a 'linked' line, got: ${lines[0]}`);
		strictEqual(linked[1], unitPath);
		strictEqual(readlinkSync(unitPath), linked[2], "symlink must point at the printed plugin target");
		strictEqual(realpathSync(unitPath), realpathSync(DEPLOY_UNIT), "symlink must resolve to the package deploy unit");
		strictEqual(readFileSync(dropInPath, "utf8"), dropInFor(nodeDir));
		deepStrictEqual(lines.slice(1), [`wrote ${dropInPath}`, "reloaded systemd user units", "enabled and started wayne-botd"]);
		const list = calls();
		expectCall(list, "daemon-reload");
		expectCall(list, "enable");
	});

	await check("U28: rerun with nothing changed writes nothing, prints unchanged lines, and calls no daemon-reload", () => {
		const before = calls().length;
		const unitMtime = lstatSync(unitPath).mtimeMs;
		const dropMtime = statSync(dropInPath).mtimeMs;
		const lines = install(opts);
		strictEqual(lines[0], `unchanged ${unitPath}`, JSON.stringify(lines));
		strictEqual(lines[1], `unchanged ${dropInPath}`, JSON.stringify(lines));
		strictEqual(lines.length, 3, JSON.stringify(lines));
		strictEqual(lines[2], "next: systemctl --user enable --now wayne-botd");
		strictEqual(lstatSync(unitPath).mtimeMs, unitMtime, "unit symlink must not be rewritten");
		strictEqual(statSync(dropInPath).mtimeMs, dropMtime, "drop-in must not be rewritten");
		ok(!calls().slice(before).some((c) => c[1] === "daemon-reload"), "no daemon-reload expected when nothing changed");
	});

	await check("U28: changed drop-in with FAKE_ACTIVE=0 and now restarts after reload", () => {
		process.env.FAKE_ACTIVE = "0";
		const before = calls().length;
		const lines = install({ ...opts, nodeDir: join(tmp, "node2"), now: true });
		deepStrictEqual(lines, [`unchanged ${unitPath}`, `wrote ${dropInPath}`, "reloaded systemd user units", "restarted wayne-botd"]);
		strictEqual(readFileSync(dropInPath, "utf8"), dropInFor(join(tmp, "node2")));
		const list = calls().slice(before);
		const reloadAt = expectCall(list, "daemon-reload");
		const restartAt = expectCall(list, "restart");
		ok(reloadAt < restartAt, `daemon-reload must precede restart: ${JSON.stringify(list)}`);
		delete process.env.FAKE_ACTIVE;
	});

	await check("U28: changed drop-in without now prints the restart hint", () => {
		process.env.FAKE_ACTIVE = "0";
		const lines = install({ ...opts, nodeDir: join(tmp, "node3") });
		delete process.env.FAKE_ACTIVE;
		deepStrictEqual(lines, [`unchanged ${unitPath}`, `wrote ${dropInPath}`, "reloaded systemd user units", "next: systemctl --user restart wayne-botd"]);
	});

	await check("U28: the deploy unit passes systemd-analyze --user verify with a checkout-local ExecStart", () => {
		const analyze = "/usr/bin/systemd-analyze";
		if (!existsSync(analyze)) throw new Error("systemd-analyze is required for U28 and is missing");
		const copy = join(tmp, "verify", "wayne-botd.service");
		mkdirSync(dirname(copy), { recursive: true });
		writeFileSync(
			copy,
			readFileSync(DEPLOY_UNIT, "utf8").replace(
				"ExecStart=%h/.omp/plugins/node_modules/pi-ext-wayne-bot/bin/wb daemon run",
				`ExecStart=${join(PKG, "bin", "wb")} daemon run`,
			),
		);
		const r = spawnSync(analyze, ["--user", "verify", copy], { encoding: "utf8" });
		strictEqual(r.status, 0, `systemd-analyze verify exit ${r.status}:\n${r.stdout}${r.stderr}`);
	});

	await check("U28: wb daemon usage lists install [--now]", () => {
		const r = spawnSync(WB, ["daemon", "--help"], {
			encoding: "utf8",
			env: { ...process.env, WAYNE_BOTS_DIR: join(tmp, "bots"), HOME: join(tmp, "home") },
		});
		strictEqual(r.status, 0, r.stderr);
		ok(/^Usage: wb daemon run\|status/.test(r.stdout), r.stdout);
		ok(r.stdout.includes("install [--now]"), `usage must list install [--now]:\n${r.stdout}`);
	});
} finally {
	delete process.env.FAKE_LOG;
	delete process.env.FAKE_ACTIVE;
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
