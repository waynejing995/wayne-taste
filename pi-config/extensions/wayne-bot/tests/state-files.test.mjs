/**
 * U35 (I10, S1, R1): after the one-time import, every runtime verb of bin/inbox and bin/board changes nothing
 * under the bots root except `wayne-bot.sqlite*`, `inbox.changed` and lock files. `agent add|close` and `dispatch`
 * need a live pane/mux and are exercised through the in-process probe seam in tests/rules-static.test.mjs (U36) and
 * inbox/tests/dispatch.test.mjs; every headless runtime verb runs here.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) unshare -rn node tests/state-files.test.mjs
 */
import { ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const MODULE = dirname(dirname(fileURLToPath(import.meta.url)));
const INBOX_BIN = join(MODULE, "bin", "inbox");
const BOARD_BIN = join(MODULE, "bin", "board");

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { formatTsv } = await jiti.import("../inbox/cli/ledger.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { patchRunState } = await jiti.import("../state/schedule.ts");

let failed = 0;
function check(label, fn) {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The tree under `root`: relative path -> sha256, files only. */
function snapshot(root) {
	const out = new Map();
	const walk = (dir, rel) => {
		for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(dir, entry.name);
			const key = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(full, key);
			else out.set(key, sha256(readFileSync(full)));
		}
	};
	walk(root, "");
	return out;
}

/** A file under the root a runtime verb may touch: the state database and its sidecars, the change signal, locks, temps. */
function allowed(rel) {
	return (
		/(^|\/)wayne-bot\.sqlite(-wal|-shm)?$/.test(rel) ||
		/(^|\/)inbox\.changed$/.test(rel) ||
		/\.lock(\.\d+)?$/.test(rel) ||
		/\.\d+\.tmp$/.test(rel) ||
		/\.tmp$/.test(rel)
	);
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-state-files-"));
try {
	const root = join(tmp, "bots");
	const bot = makeBot(root, "wayne");
	mkdirSync(bot.inbox, { recursive: true });
	const store = openStore(bot.inbox, "wayne", root);

	// The static policy, the legacy ledger row and a legacy board: everything the one-time import fences.
	writeFileSync(
		join(bot.inbox, "rules.yaml"),
		[
			"# operator policy",
			"github:",
			"  o/r:",
			"    - when: { event: review, actor: auto-review }",
			"      action: log",
			"      tag: rr",
			"test:",
			"  p:",
			"    - action: do",
			"      tag: test-tag",
			"      owner: wayne",
			"schedule:",
			"  - name: tick",
			"    enabled: true",
			"    every: 5",
			"    action:",
			"      kind: shell",
			"      argv:",
			"        - 'true'",
			"",
		].join("\n"),
	);
	writeFileSync(
		join(bot.inbox, "ledger.tsv"),
		formatTsv([
			{
				id: "1",
				key: "legacy:1",
				subject: "Legacy row",
				first_seen: "2026-12-08 10:00",
				source: "test",
				tag: "old",
				action: "notify",
				state: "open",
				owner: "wayne",
				note: "",
				link: "",
			},
		]),
	);
	const legacyBoard = join(root, "board.sqlite");
	{
		const db = new DatabaseSync(legacyBoard);
		db.exec("PRAGMA journal_mode=WAL");
		db.exec("CREATE TABLE cards (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', owner TEXT, watchers TEXT NOT NULL DEFAULT '[]', links TEXT NOT NULL DEFAULT '[]', summary TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)");
		db.exec("CREATE TABLE comments (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL)");
		db.exec("CREATE TABLE board_events (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, comment_id INTEGER, payload TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)");
		db.exec("CREATE TABLE wakes (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL, target_bot TEXT NOT NULL, card_id INTEGER NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT, UNIQUE (event_id, target_bot))");
		db.prepare("INSERT INTO cards (title, status, owner, created_by, created_at, updated_at) VALUES ('Legacy card', 'open', 'wayne', 'wayne', '2026-12-08 10:00', '2026-12-08 10:00')").run();
		db.close();
	}

	// A fake `gh` on PATH so `github poll` runs offline and records nothing.
	const fakeBin = join(tmp, "fake-bin");
	mkdirSync(fakeBin);
	writeFileSync(join(fakeBin, "gh"), "#!/usr/bin/env bash\necho '[]'\n");
	chmodSync(join(fakeBin, "gh"), 0o755);
	const { WAYNE_BOT_INBOX: _drop, WAYNE_INBOX_DIR: _drop2, ...BASE_ENV } = process.env;
	const ENV = { ...BASE_ENV, WAYNE_BOTS_DIR: root, PATH: `${fakeBin}${delimiter}${BASE_ENV.PATH ?? ""}` };

	const run = (bin, args, o = {}) => {
		const r = spawnSync(bin, args, { encoding: "utf8", env: ENV, input: o.input });
		return r;
	};
	const inbox = (args, o = {}) => run(INBOX_BIN, ["--bot", "wayne", ...args], o);

	// The import: the first bot-scoped access imports and fences every kind; the first board verb imports the board.
	const seeded = inbox(["ls"]);
	strictEqual(seeded.status, 0, seeded.stderr);
	const boardList = run(BOARD_BIN, ["list"]);
	strictEqual(boardList.status, 0, boardList.stderr);
	ok(boardList.stdout.includes("Legacy card"), boardList.stdout);
	// The tick job is due since long ago, so `schedule finish` (which never makes a job due itself) has work.
	patchRunState(store, "tick", () => ({ next_fire: "2020-01-01 00:00", fires: 0 }));

	const base = snapshot(root);
	ok(!allowed("rules.yaml"), "the allowed set must not cover rules.yaml");
	ok(base.size >= 6, `the fixture looks too small (${base.size} files)`);

	// Every runtime verb that runs headless. `assertVerb` fails on a non-zero exit, an Error line, or a file change
	// outside the allowed set.
	let verbN = 0;
	function assertVerb(label, r) {
		verbN++;
		strictEqual(r.status, 0, `${label}: exit ${r.status}\n${r.stderr}`);
		ok(!r.stderr.includes("Error"), `${label}: ${r.stderr}`);
		const after = snapshot(root);
		const changed = [];
		for (const key of new Set([...base.keys(), ...after.keys()])) {
			if (base.get(key) !== after.get(key) && !allowed(key)) changed.push(`${base.has(key) && !after.has(key) ? "-" : ""}${key}`);
		}
		strictEqual(changed.length, 0, `${label} changed files outside the allowed set: ${changed.join(", ")}`);
	}

	check("U35: every headless runtime verb of bin/inbox changes only wayne-bot.sqlite*, inbox.changed and locks", () => {
		for (const [label, r] of [
			["ls", inbox(["ls"])],
			["add", inbox(["add", "--source", "test", "--place", "p", "--key", "k1", "--subject", "Verb run", "--note", "n1"])],
			["search", inbox(["search", "Verb"])],
			["places", inbox(["places", "github"])],
			["pr watch", inbox(["pr", "watch", "o/r#5", "--owner", "s1", "--note", "why"])],
			["pr ls", inbox(["pr", "ls"])],
			["github poll", inbox(["github", "poll"])],
			["pr unwatch", inbox(["pr", "unwatch", "o/r#5"])],
			["hint add", inbox(["hint", "add", "ping", "--at", "2027-01-01 09:00", "--", "Check the queue"])],
			["hint ls", inbox(["hint", "ls"])],
			["hint done", inbox(["hint", "done", "ping"])],
			["agent ls", inbox(["agent", "ls"])],
			["agent probe", inbox(["agent", "probe", "--no-digest"])],
			["schedule ls", inbox(["schedule", "ls"])],
			["schedule pending", inbox(["schedule", "pending"])],
			["schedule show", inbox(["schedule", "show", "tick"])],
			["schedule exec", inbox(["schedule", "exec", "tick"])],
			["schedule finish", inbox(["schedule", "finish", "tick", "--output", "hand run"])],
			["schedule run --job", inbox(["schedule", "run", "--job", "tick"])],
			["schedule run --due", inbox(["schedule", "run", "--due"])],
			["schedule widget", inbox(["schedule", "widget"])],
			["then check", inbox(["then", "check"])],
			["sweep", inbox(["sweep"])],
			["compact", inbox(["compact"])],
			["ask", inbox(["ask", "A question?", "--key", "q1"])],
			["github auto-review", inbox(["github", "auto-review"], { input: "{}" })],
		]) {
			check(label, () => assertVerb(label, r));
		}
		ok(verbN >= 24, `only ${verbN} verbs ran`);
	});

	check("U35: the row verbs (set, then, then-done, done) and export-tsv change only the allowed files", () => {
		const lsOut = inbox(["ls"]).stdout;
		const id = lsOut.split("\n")[1]?.split("\t")[0];
		ok(/^\d+$/.test(id ?? ""), `no row id in ls output:\n${lsOut}`);
		assertVerb("set", inbox(["set", id, "--note", "updated"]));
		assertVerb("then", inbox(["then", id, "--when", "at:2020-01-01 09:00", "--", "check output"]));
		assertVerb("then check (fires)", inbox(["then", "check"]));
		assertVerb("then-done", inbox(["then-done", id, "1"]));
		assertVerb("done", inbox(["done", id, "--note", "verified"]));
		const outDir = join(tmp, "export");
		mkdirSync(outDir);
		assertVerb("export-tsv", inbox(["export-tsv", outDir]));
		strictEqual(existsSync(join(outDir, "ledger.tsv")), true, "export-tsv wrote nothing");
	});

	check("U35: every bin/board verb changes only the allowed files", () => {
		const created = run(BOARD_BIN, ["create", "Verb card", "--owner", "wayne", "--author", "wayne"]);
		assertVerb("board create", created);
		const cardId = created.stdout.match(/created #(\d+)/)?.[1];
		ok(cardId, `no card id in create output: ${created.stdout}`);
		assertVerb("board list", run(BOARD_BIN, ["list"]));
		assertVerb("board show", run(BOARD_BIN, ["show", cardId]));
		assertVerb("board update", run(BOARD_BIN, ["update", cardId, "--status", "working", "--author", "wayne"]));
		assertVerb("board comment", run(BOARD_BIN, ["comment", cardId, "a runtime comment", "--author", "wayne"]));
	});

	check("U35: the runtime verbs really worked (rows, hints, board cards, schedule fire recorded)", async () => {
		const { readLive } = await jiti.import("../state/rows.ts");
		const { withRead } = await jiti.import("../state/db.ts");
		const rows = readLive(store);
		ok(rows.some((r) => r.subject === "Verb run"), "the add verb recorded no row");
		ok(rows.some((r) => r.key.startsWith("then:")), "the fired then wrote no card");
		const cards = withRead(root, 0, (db) => Number(db.prepare("SELECT count(*) AS n FROM board_cards").get().n));
		strictEqual(cards, 2, `expected the imported card plus one created card, got ${cards}`);
		const fires = withRead(root, 0, (db) => Number(db.prepare("SELECT count(*) AS n FROM schedule_state").get().n));
		ok(fires >= 1, "no schedule state recorded");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
