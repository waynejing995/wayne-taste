/**
 * U38: the `bot` CLI over bin/bot — new (fresh, repeat, existing inbox), ls, enable, disable.
 *
 * State lives under a mktemp dir (WAYNE_BOTS_DIR / HOME); nothing touches ~/.wayne.
 */
import { ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { live } from "../inbox/tests/rows.mjs";
import { openStore } from "../inbox/cli/store.ts";

const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "bot");

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-cli-"));
try {
	const root = join(tmp, "bots");
	const env = { ...process.env, WAYNE_BOTS_DIR: root, HOME: join(tmp, "home") };
	const run = (args) => spawnSync(bin, args, { encoding: "utf8", env });
	const line = (out, slug) => out.split("\n").find((l) => l.startsWith(slug.padEnd(12))) ?? out;

	await check("U38: bot new creates the profile and prints created files", () => {
		const r = run(["new", "two", "--name", "Two"]);
		strictEqual(r.status, 0, r.stderr);
		const home = join(root, "two");
		for (const f of [join(home, "bot.yaml"), join(home, "SOUL.md"), join(home, "MEMORY.md"), join(home, "inbox", "rules.yaml")]) {
			ok(existsSync(f), `missing ${f}`);
			ok(r.stdout.includes(`created ${f}`), `${f} not in\n${r.stdout}`);
		}
		ok(existsSync(join(home, "inbox", "cursors")), "cursors/");
	});

	await check("U38: bot new repeats idempotently, naming kept files", () => {
		const before = readFileSync(join(root, "two", "bot.yaml"), "utf8");
		const r = run(["new", "two", "--name", "Two"]);
		strictEqual(r.status, 0, r.stderr);
		ok(!r.stdout.includes("created "), `nothing created on repeat:\n${r.stdout}`);
		ok(r.stdout.includes(`kept ${join(root, "two", "bot.yaml")}`), r.stdout);
		strictEqual(readFileSync(join(root, "two", "bot.yaml"), "utf8"), before);
	});

	await check("U38: bot new --inbox keeps an existing inbox byte-equal (the deploy case)", () => {
		const inbox = join(tmp, "wayne-inbox");
		mkdirSync(join(inbox, "cursors"), { recursive: true });
		writeFileSync(join(inbox, "rules.yaml"), "schedule: []\n");
		const ledger = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink\n1\tincident:probe\tprobe failed\t2026-12-07 00:00\ttest\tincident\tlog\topen\t\tboom\t\n";
		writeFileSync(join(inbox, "ledger.tsv"), ledger);
		const r = run(["new", "wayne", "--inbox", inbox]);
		strictEqual(r.status, 0, r.stderr);
		ok(r.stdout.includes(`kept ${join(inbox, "rules.yaml")}`), r.stdout);
		strictEqual(readFileSync(join(inbox, "rules.yaml"), "utf8"), "schedule: []\n");
		strictEqual(readFileSync(join(inbox, "ledger.tsv"), "utf8"), ledger);
		ok(existsSync(join(inbox, "cursors")), "cursors/");
	});

	await check("U38: bot ls lists bots and broken profiles; host and home are none", () => {
		mkdirSync(join(root, "broken"), { recursive: true });
		writeFileSync(join(root, "broken", "bot.yaml"), "id: 3\nname: {\n");
		const r = run(["ls"]);
		strictEqual(r.status, 0, r.stderr);
		for (const want of ["slug", "name", "enabled", "inbox", "host", "home", "incidents", "two", "Two", "enabled", "host none", "home none", "incidents 1"]) ok(r.stdout.includes(want), `${want} not in\n${r.stdout}`);
		ok(r.stdout.includes("broken/bot.yaml:"), r.stdout);
		const wayneInbox = join(tmp, "wayne-inbox");
		strictEqual(live(openStore(wayneInbox, "wayne", root)).length, 1);
		strictEqual(readFileSync(join(wayneInbox, "ledger.tsv"), "utf8"), "# moved to wayne-bot.sqlite (see ledger.tsv.migrated)\n");
	});

	await check("U38: bot disable turns a bot off, bot enable back on", () => {
		const r = run(["disable", "two"]);
		strictEqual(r.status, 0, r.stderr);
		ok(r.stdout.includes("disabled two"), r.stdout);
		const yaml = readFileSync(join(root, "two", "bot.yaml"), "utf8");
		ok(/enabled: false/.test(yaml), yaml);
		ok(line(run(["ls"]).stdout, "two").includes("disabled"), "bot ls must show two as disabled");
		strictEqual(run(["enable", "two"]).status, 0);
		ok(line(run(["ls"]).stdout, "two").includes("enabled"), "bot ls must show two as enabled");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
	console.error(`${failed} check(s) failed`);
	process.exit(1);
}
