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
	const run = (args, e = env) => spawnSync(bin, args, { encoding: "utf8", env: e });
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

	// Owner flips on a shared inbox dir: the partition is keyed by the enabled sharer's slug, so moving the owner strands its data.
	const sharedEnv = { ...env, WAYNE_BOTS_DIR: join(tmp, "shared-bots") };
	const shared = join(tmp, "shared-inbox");
	const ledger = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink\n1\tincident:probe\tprobe failed\t2026-12-07 00:00\ttest\tincident\tlog\topen\t\tboom\t\n";
	const yamlOf = (slug, e = sharedEnv) => readFileSync(join(e.WAYNE_BOTS_DIR, slug, "bot.yaml"), "utf8");

	await check("U38: shared inbox setup: alfred owns the dir and imports its ledger under alfred", () => {
		strictEqual(run(["new", "alfred", "--inbox", shared], sharedEnv).status, 0);
		strictEqual(run(["new", "wayne", "--inbox", shared], sharedEnv).status, 0);
		strictEqual(run(["disable", "wayne"], sharedEnv).status, 0);
		writeFileSync(join(shared, "ledger.tsv"), ledger);
		const r = run(["ls"], sharedEnv);
		strictEqual(r.status, 0, r.stderr);
		strictEqual(live(openStore(shared, "alfred", sharedEnv.WAYNE_BOTS_DIR)).length, 1);
	});

	await check("U38: bot disable refuses the enabled owner of a shared inbox that holds data; bot.yaml unchanged", () => {
		const before = yamlOf("alfred");
		const r = run(["disable", "alfred"], sharedEnv);
		strictEqual(r.status, 1, r.stdout);
		for (const want of ["alfred", "wayne", shared, "bot migrate-inbox alfred"]) ok(r.stderr.includes(want), `${want} not in\n${r.stderr}`);
		strictEqual(yamlOf("alfred"), before);
	});

	await check("U38: bot enable refuses a second sharer while the owner holds data; bot.yaml unchanged", () => {
		const before = yamlOf("wayne");
		const r = run(["enable", "wayne"], sharedEnv);
		strictEqual(r.status, 1, r.stdout);
		for (const want of ["alfred", "wayne", shared, "bot migrate-inbox alfred"]) ok(r.stderr.includes(want), `${want} not in\n${r.stderr}`);
		strictEqual(yamlOf("wayne"), before);
	});

	await check("U38: a bot with its own inbox flips freely while a shared owner holds data", () => {
		strictEqual(run(["new", "solo"], sharedEnv).status, 0);
		strictEqual(run(["disable", "solo"], sharedEnv).status, 0);
		strictEqual(run(["enable", "solo"], sharedEnv).status, 0);
	});

	await check("U38: a shared inbox with no partition data yet flips freely", () => {
		const emptyEnv = { ...env, WAYNE_BOTS_DIR: join(tmp, "empty-bots") };
		const empty = join(tmp, "empty-inbox");
		strictEqual(run(["new", "carl", "--inbox", empty], emptyEnv).status, 0);
		strictEqual(run(["new", "dana", "--inbox", empty], emptyEnv).status, 0);
		strictEqual(run(["disable", "dana"], emptyEnv).status, 0);
		// First access writes the import records (empty), which hold no rows: they must not block the flip.
		strictEqual(run(["ls"], emptyEnv).status, 0);
		strictEqual(run(["disable", "carl"], emptyEnv).status, 0, "carl owns the dir with no data");
		strictEqual(run(["enable", "dana"], emptyEnv).status, 0, "dana takes the dir with no data");
		ok(/enabled: true/.test(yamlOf("dana", emptyEnv)), yamlOf("dana", emptyEnv));
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
	console.error(`${failed} check(s) failed`);
	process.exit(1);
}
