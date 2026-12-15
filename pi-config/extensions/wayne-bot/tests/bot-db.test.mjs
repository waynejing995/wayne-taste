/**
 * U27, U28, U46 (I9): `bot db import [--dry-run]`, `bot db status`, `bot db export`,
 * and held-lease refusal on `bot db import`.
 *
 * State lives under mkdtemp roots (WAYNE_BOTS_DIR and HOME point there); runs under `unshare -rn`
 * so the abstract-socket leases in U46 are isolated to this test.
 *   unshare -rn node tests/bot-db.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { MIGRATE_V2, MIGRATE_V3, SCHEMA_V1, SCHEMA_VERSION, openState, stateDbPath, withRead } = await jiti.import("../state/db.ts");
const { KINDS, exportBot, importAll, importKind, importLegacyBoard, status: dbStatus, tombstoneLine } = await jiti.import("../state/legacy-import.ts");
const { readLive, readArchive } = await jiti.import("../state/rows.ts");
const { listThens } = await jiti.import("../state/thens.ts");
const { getCursor, putCursor } = await jiti.import("../state/cursors.ts");
const { listAgentWatches, listPrWatches, putAgentWatch, watchPr, unwatchPr } = await jiti.import("../state/watches.ts");
const { patchRunState, runStates } = await jiti.import("../state/schedule.ts");
const { listCards } = await jiti.import("../state/board.ts");
const { openBoard } = await jiti.import("../state/board.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { InboxError, recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { addThen } = await jiti.import("../inbox/cli/thens.ts");

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const BIN_BOT = join(EXT_ROOT, "bin", "bot");
const HOOK = join(EXT_ROOT, "bin", "strip-types.mjs");

// Child mode for U46: claims an abstract-socket lease and holds it until SIGTERM.
if (process.argv[2] === "--hold-lease") {
	const { claim } = await jiti.import("pi-ext-m365/lease");
	const res = await claim({
		chatId: process.argv[3],
		label: "test lease holder",
		pid: process.pid,
		sessionId: "lease-holder-sess",
		cwd: "/tmp/lease-cwd",
		since: new Date().toISOString(),
	});
	if ("owner" in res) process.exit(2);
	process.stdout.write("READY\n");
	setInterval(() => {}, 60_000);
	await new Promise(() => {});
}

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

const LEDGER_HEADER = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink\n";

function tree(dir) {
	const out = [];
	const walk = (d, prefix) => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (e.isDirectory()) walk(join(d, e.name), `${prefix}${e.name}/`);
			else out.push([`${prefix}${e.name}`, createHash("sha256").update(readFileSync(join(d, e.name))).digest("hex")]);
		}
	};
	walk(dir, "");
	return out;
}

function runBot(root, home, args) {
	const env = { ...process.env, WAYNE_BOTS_DIR: root, HOME: home };
	delete env.WAYNE_BOT_INBOX;
	delete env.WAYNE_INBOX_DIR;
	return spawnSync(BIN_BOT, args, { encoding: "utf8", env });
}

function seedLegacyBoard(root) {
	const db = new DatabaseSync(join(root, "board.sqlite"));
	db.exec(`
CREATE TABLE cards (id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', owner TEXT, watchers TEXT NOT NULL DEFAULT '[]', links TEXT NOT NULL DEFAULT '[]', summary TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE comments (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
CREATE TABLE board_events (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, comment_id INTEGER, payload TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE wakes (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL, target_bot TEXT NOT NULL, card_id INTEGER NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT);
INSERT INTO cards (id, title, status, owner, created_by, created_at, updated_at) VALUES (5, 'Legacy board card', 'open', 'alfred', 'wayne', '2026-12-08 10:00', '2026-12-08 10:00');
INSERT INTO comments (id, card_id, author, body, created_at) VALUES (9, 5, 'wayne', 'hello', '2026-12-08 10:01');
`);
	db.close();
}

await check("U22/U23: v3 migration is lossless, constrained, sequenced, and atomic on failure", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-v4-"));
	const root = join(tmp, "bots");
	mkdirSync(root, { recursive: true });
	const file = stateDbPath(root);
	const seed = new DatabaseSync(file);
	seed.exec(`PRAGMA foreign_keys=OFF; ${SCHEMA_V1}; ${MIGRATE_V2}; ${MIGRATE_V3}; PRAGMA user_version=3;`);
	seed.exec(`
		INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key) VALUES
			(2, 'waiting card', 'waiting', 'alfred', '["trace-dev"]', '["PR-1"]', 'note', 'wayne', 't1', 't2', 'review', 'worker', 'o/r#1', 'agent:alfred:worker', 'e1'),
			(9, 'done card', 'done', NULL, '[]', '[]', '', 'alfred', 't3', 't3', 'work', NULL, NULL, NULL, NULL);
		UPDATE sqlite_sequence SET seq = 20 WHERE name = 'board_cards';
		INSERT INTO board_comments (id, card_id, author, body, mentions, created_at) VALUES (3, 2, 'alfred', 'hello', '[]', 't4');
		INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES (4, 2, 'comment', 'alfred', 3, '{}', 't4');
		INSERT INTO board_wakes (id, event_id, target_bot, card_id, created_at) VALUES (5, 4, 'trace-dev', 2, 't4');
	`);
	seed.close();
	const migrated = openState(root, { write: true });
	try {
		strictEqual(migrated.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
		deepStrictEqual(migrated.prepare("SELECT id, status, hold, title, source_key FROM board_cards ORDER BY id").all().map((row) => ({ ...row })), [
			{ id: 2, status: "needs_you", hold: "migrated", title: "waiting card", source_key: "agent:alfred:worker" },
			{ id: 9, status: "done", hold: null, title: "done card", source_key: null },
		]);
		strictEqual(migrated.prepare("SELECT seq FROM sqlite_sequence WHERE name='board_cards'").get().seq, 20);
		strictEqual(migrated.prepare("SELECT COUNT(*) AS n FROM board_comments").get().n, 1);
		strictEqual(migrated.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, 1);
		strictEqual(migrated.prepare("SELECT COUNT(*) AS n FROM board_wakes").get().n, 1);
		deepStrictEqual(migrated.prepare("PRAGMA foreign_key_check").all(), []);
		ok(migrated.prepare("SELECT sql FROM sqlite_schema WHERE name='board_cards_source_key'").get().sql.includes("UNIQUE"));
		const next = migrated.prepare("INSERT INTO board_cards (title, created_by, created_at, updated_at) VALUES ('next','a','t','t')").run();
		strictEqual(Number(next.lastInsertRowid), 21);
	} finally {
		migrated.close();
	}
	const rollbackRoot = join(tmp, "rollback");
	mkdirSync(rollbackRoot, { recursive: true });
	const rollback = new DatabaseSync(stateDbPath(rollbackRoot));
	rollback.exec(`PRAGMA foreign_keys=OFF; ${SCHEMA_V1}; ${MIGRATE_V2}; ${MIGRATE_V3}; PRAGMA user_version=3; INSERT INTO board_cards (id,title,status,created_by,created_at,updated_at) VALUES (1,'x','open','a','t','t'); INSERT INTO board_comments (id,card_id,author,body,created_at) VALUES (2,999,'a','broken','t');`);
	rollback.close();
	throws(() => openState(rollbackRoot, { write: true }), /foreign_key_check/);
	const unchanged = openState(rollbackRoot, { write: false });
	try {
		strictEqual(unchanged.prepare("PRAGMA user_version").get().user_version, 3);
		strictEqual(unchanged.prepare("SELECT status FROM board_cards WHERE id=1").get().status, "open");
		strictEqual(unchanged.prepare("PRAGMA table_info(board_cards)").all().some((c) => c.name === "hold"), false);
	} finally {
		unchanged.close();
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U27: --dry-run changes no file; shared dir imported once under owner; db status lists kinds and counts", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-u27-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	const sharedInbox = join(tmp, "shared-inbox");
	mkdirSync(home, { recursive: true });
	mkdirSync(join(sharedInbox, "cursors"), { recursive: true });
	try {
		// alfred (enabled) and wayne (disabled) share sharedInbox -> owner is alfred.
		makeBot(root, "alfred", { inbox: sharedInbox, enabled: true });
		makeBot(root, "wayne", { inbox: sharedInbox, enabled: false });
		// offbot (disabled) owns its own inbox -> still imported by importAll.
		const offbot = makeBot(root, "offbot", { enabled: false });
		mkdirSync(join(offbot.inbox, "cursors"), { recursive: true });

		seedLegacyBoard(root);
		writeFileSync(join(sharedInbox, "ledger.tsv"), `${LEDGER_HEADER}1\tk1\ts1\t2026-12-07 09:00\tgithub\tpr-review\tdo\topen\t\tn1\t\n2\tk2\ts2\t2026-12-07 09:01\tgithub\tci-failed\tnotify\topen\t\tn2\t\n`);
		writeFileSync(join(sharedInbox, "archive.tsv"), `${LEDGER_HEADER}3\tk3\ts3\t2026-12-07 08:00\tgithub\tpr-merged\tlog\tdone\t\tn3\t\n`);
		writeFileSync(join(sharedInbox, "thens.json"), `${JSON.stringify([{ row: "1", n: 1, when: "pr-merged:org/repo#42", action: "close", added: "2026-12-07 09:00", after: 3 }], null, 1)}\n`);
		writeFileSync(join(sharedInbox, "cursors", "github.json"), JSON.stringify({ version: 1, prs: { "org/repo": "2026-12-07T00:00:00Z" }, events: {} }));
		writeFileSync(join(sharedInbox, "cursors", "session-push.id"), "2\n");
		writeFileSync(join(sharedInbox, "rules.yaml"), `github:
  org/repo:
    - when: { number: 42, event: review, actor: auto-review }
      action: do
      tag: pr-review
      owner: sess1
    - when: { number: 42, event: check, state: [FAILURE, TIMED_OUT, CANCELLED] }
      action: do
      tag: ci-failed
      owner: sess1
    - when: { number: 42, event: merged }
      action: log
      tag: pr-merged
    - action: ignore
    - when: { number: 99, event: review }
      action: do
      tag: pr-review
schedule:
  - name: daily
    action: { kind: shell, argv: ["true"] }
    every: 60
    fires: 4
    next_fire: "2026-12-08 00:00"
agent_watch:
  - name: w1
    mux: tern
    host: local
    pane: p1
`);

		writeFileSync(join(offbot.inbox, "ledger.tsv"), `${LEDGER_HEADER}1\tkoff\tsoff\t2026-12-07 09:00\ttest\tt\tnotify\topen\t\tn\t\n`);
		writeFileSync(join(offbot.inbox, "archive.tsv"), LEDGER_HEADER);
		writeFileSync(join(offbot.inbox, "thens.json"), "[]\n");
		writeFileSync(join(offbot.inbox, "rules.yaml"), "schedule: []\n");

		// Pre-import status reads nothing and creates no database.
		const preStatus = runBot(root, home, ["db", "status"]);
		strictEqual(preStatus.status, 0, preStatus.stderr);
		ok(preStatus.stdout.includes("schema version: none"), preStatus.stdout);
		ok(preStatus.stdout.includes("unfenced:"), preStatus.stdout);
		ok(!existsSync(stateDbPath(root)), "db status must not create wayne-bot.sqlite");

		// --dry-run changes no file and reports counts + unlifted rule + shared dir once under alfred.
		const before = tree(tmp);
		const dry = runBot(root, home, ["db", "import", "--dry-run"]);
		strictEqual(dry.status, 0, dry.stderr);
		deepStrictEqual(tree(tmp), before, "--dry-run must not modify any file");
		ok(dry.stdout.includes("board: would import (1 cards, 1 comments, 0 events, 0 wakes)"), dry.stdout);
		ok(dry.stdout.includes("alfred rows: would import (2 live, 1 archive)"), dry.stdout);
		ok(dry.stdout.includes("alfred thens: would import (1 thens)"), dry.stdout);
		ok(dry.stdout.includes("alfred cursors: would import (2 cursors)"), dry.stdout);
		ok(dry.stdout.includes("alfred agents: would import (1 agents)"), dry.stdout);
		ok(dry.stdout.includes("alfred schedule: would import (1 schedule)"), dry.stdout);
		ok(dry.stdout.includes("alfred prs: would import (1 prs)"), dry.stdout);
		ok(dry.stdout.includes("offbot rows: would import (1 live, 0 archive)"), dry.stdout);
		ok(!dry.stdout.includes("wayne rows:"), `shared dir must not import under disabled wayne:\n${dry.stdout}`);
		ok(dry.stdout.includes("unlifted alfred org/repo#99:"), dry.stdout);

		// Real import.
		const imp = runBot(root, home, ["db", "import"]);
		strictEqual(imp.status, 0, imp.stderr);
		ok(imp.stdout.includes("board: imported (1 cards, 1 comments, 0 events, 0 wakes)"), imp.stdout);
		ok(imp.stdout.includes("alfred rows: imported (2 live, 1 archive)"), imp.stdout);
		ok(imp.stdout.includes("alfred prs: imported (1 prs)"), imp.stdout);
		ok(imp.stdout.includes("offbot rows: imported (1 live, 0 archive)"), imp.stdout);
		ok(imp.stdout.includes("unlifted alfred org/repo#99:"), imp.stdout);
		ok(!imp.stdout.includes("wayne rows:"), imp.stdout);

		// Shared dir imported once under alfred; 0 rows under wayne.
		const wayneCount = withRead(root, 0, (db) => Number(db.prepare("SELECT count(*) AS n FROM inbox_rows WHERE bot_slug = 'wayne'").get().n));
		strictEqual(wayneCount, 0);
		const bdb = openBoard({ root, busyTimeoutMs: 1000, create: false });
		try {
			strictEqual(listCards(bdb, { all: true }).length, 1);
			strictEqual(listCards(bdb, { all: true })[0].id, 5);
		} finally {
			bdb.close();
		}

		// db status after import lists schema version, all kinds with counts, and unfenced: none.
		const postStatus = runBot(root, home, ["db", "status"]);
		strictEqual(postStatus.status, 0, postStatus.stderr);
		ok(postStatus.stdout.includes(`schema version: ${SCHEMA_VERSION}`), postStatus.stdout);
		ok(postStatus.stdout.includes("board: imported (1 cards, 1 comments, 0 events, 0 wakes)"), postStatus.stdout);
		ok(postStatus.stdout.includes("bot alfred"), postStatus.stdout);
		ok(postStatus.stdout.includes("rows: imported (2 live, 1 archive)"), postStatus.stdout);
		ok(postStatus.stdout.includes("thens: imported (1 thens)"), postStatus.stdout);
		ok(postStatus.stdout.includes("cursors: imported (2 cursors)"), postStatus.stdout);
		ok(postStatus.stdout.includes("agents: imported (1 agents)"), postStatus.stdout);
		ok(postStatus.stdout.includes("schedule: imported (1 schedule)"), postStatus.stdout);
		ok(postStatus.stdout.includes("prs: imported (1 prs)"), postStatus.stdout);
		ok(postStatus.stdout.includes("bot wayne (disabled): shares alfred's inbox"), postStatus.stdout);
		ok(postStatus.stdout.includes("bot offbot (disabled"), postStatus.stdout);
		ok(!postStatus.stdout.includes("not imported"), postStatus.stdout);
		ok(postStatus.stdout.includes("unfenced: none"), postStatus.stdout);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U28: exportBot refuses a non-empty dir; export then import into a fresh root reproduces rows, thens, cursors, watches, and run state", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-u28-"));
	const rootA = join(tmp, "bots-a");
	const rootB = join(tmp, "bots-b");
	const home = join(tmp, "home");
	const exportDir = join(tmp, "export");
	const nonEmpty = join(tmp, "nonempty");
	mkdirSync(home, { recursive: true });
	mkdirSync(nonEmpty, { recursive: true });
	writeFileSync(join(nonEmpty, "keep.txt"), "x");
	try {
		const botA = makeBot(rootA, "alfred");
		mkdirSync(botA.inbox, { recursive: true });
		writeFileSync(join(botA.inbox, "rules.yaml"), `# Custom comment preserved
github:
  org/repo:
    - action: ignore
schedule:
  - name: poll
    action: { kind: shell, argv: ["true"] }
    every: 5
`);
		const storeA = openStore(botA.inbox, "alfred", rootA);

		// Populate rows (live + archived), thens, all 6 cursors, agent watches, open + closed PR watches, run state.
		recordDirect(storeA, "pr-review", "do", "k1", "subj 1", "github", "note 1", "https://x/1", "sessA");
		recordDirect(storeA, "ci-failed", "log", "k2", "subj 2", "github", "note 2");
		addThen(storeA, "1", "pr-merged:org/repo#10", "announce");
		putCursor(storeA, "observed", { watches: { w1: { phase: "idle", at: 500, by: "event" } } });
		putCursor(storeA, "agent-events", { hosts: { local: { offset: 120, inode: 99 } } });
		putCursor(storeA, "agent-said", { w1: { session: "s1", hash: "abc" } });
		putCursor(storeA, "github", { version: 1, prs: { "org/repo": "2026-12-08T00:00:00Z" }, events: {} });
		putCursor(storeA, "github-prs-seed", "2026-12-01T00:00:00Z");
		putCursor(storeA, "session-push", 1);
		putAgentWatch(storeA, { name: "w1", mux: "tern", host: "local", pane: "p1", goal: "g1" });
		watchPr(storeA, "org/repo", 10, "sessA", "open pr");
		watchPr(storeA, "org/repo", 11, "sessB", "will close");
		unwatchPr(storeA, "org/repo", 11);
		patchRunState(storeA, "poll", () => ({ fires: 7, next_fire: "2026-12-09 10:00", last: { status: "ok", at: "2026-12-09 09:55", detail: "done" } }));

		// Refuses non-empty dir.
		throws(() => exportBot(storeA, nonEmpty), (e) => e instanceof InboxError && /not empty/.test(e.message));

		// Export via CLI.
		const exp = runBot(rootA, home, ["db", "export", "alfred", exportDir]);
		strictEqual(exp.status, 0, exp.stderr);
		// Verify pretty null,1 indent on thens.json.
		const thensRaw = readFileSync(join(exportDir, "thens.json"), "utf8");
		ok(thensRaw.includes("\n {\n"), `expected pretty indent (null, 1):\n${thensRaw}`);
		// Verify rules.yaml keeps comment and only lifts open PR watch (#10, not closed #11).
		const expRules = readFileSync(join(exportDir, "rules.yaml"), "utf8");
		ok(expRules.includes("# Custom comment preserved"), expRules);

		// Import into fresh rootB.
		const botB = makeBot(rootB, "alfred", { inbox: exportDir });
		const impB = runBot(rootB, home, ["db", "import"]);
		strictEqual(impB.status, 0, impB.stderr);

		const storeB = openStore(botB.inbox, "alfred", rootB);
		deepStrictEqual(readLive(storeB).map((r) => ({ id: r.id, key: r.key, subject: r.subject, owner: r.owner })), readLive(storeA).map((r) => ({ id: r.id, key: r.key, subject: r.subject, owner: r.owner })));
		deepStrictEqual(readArchive(storeB).map((r) => ({ id: r.id, key: r.key, subject: r.subject })), readArchive(storeA).map((r) => ({ id: r.id, key: r.key, subject: r.subject })));
		deepStrictEqual(listThens(storeB), listThens(storeA));
		for (const c of ["observed", "agent-events", "agent-said", "github", "github-prs-seed", "session-push"]) {
			deepStrictEqual(getCursor(storeB, c), getCursor(storeA, c), `cursor ${c}`);
		}
		deepStrictEqual(listAgentWatches(storeB), listAgentWatches(storeA));
		deepStrictEqual(listPrWatches(storeB, true).map((w) => ({ repo: w.repo, number: w.number, owner: w.owner })), [{ repo: "org/repo", number: 10, owner: "sessA" }]);
		deepStrictEqual(runStates(storeB).get("poll"), runStates(storeA).get("poll"));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U46: held lease on alfred makes `bot db import` exit 1 naming alfred and holder; --dry-run still prints counts", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-u46-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const alfred = makeBot(root, "alfred");
	const other = makeBot(root, "other");
	mkdirSync(alfred.inbox, { recursive: true });
	mkdirSync(other.inbox, { recursive: true });
	writeFileSync(join(alfred.inbox, "ledger.tsv"), `${LEDGER_HEADER}1\tk1\ts1\t2026-12-07 09:00\tgithub\tpr-review\tnotify\topen\t\tn1\t\n`);
	writeFileSync(join(alfred.inbox, "rules.yaml"), "schedule: []\n");
	writeFileSync(join(other.inbox, "ledger.tsv"), `${LEDGER_HEADER}1\tk2\ts2\t2026-12-07 09:00\tgithub\tpr-review\tnotify\topen\t\tn2\t\n`);
	writeFileSync(join(other.inbox, "rules.yaml"), "schedule: []\n");

	const child = spawn(process.execPath, ["--no-warnings", "--import", HOOK, fileURLToPath(import.meta.url), "--hold-lease", `wayne-inbox:${alfred.inbox}`], {
		stdio: ["ignore", "pipe", "pipe"],
	});
	try {
		await new Promise((resolve, reject) => {
			let out = "";
			let err = "";
			child.stdout.on("data", (d) => {
				out += d;
				if (out.includes("READY")) resolve();
			});
			child.stderr.on("data", (d) => (err += d));
			child.on("exit", (code) => reject(new Error(`lease holder exited early (${code}): ${err}`)));
		});

		const before = tree(tmp);
		const res = runBot(root, home, ["db", "import"]);
		strictEqual(res.status, 1, `expected exit 1, got ${res.status}: stdout=${res.stdout}`);
		ok(res.stderr.includes("alfred"), res.stderr);
		ok(res.stderr.includes(`pid ${child.pid}`), res.stderr);
		deepStrictEqual(tree(tmp), before, "refused db import must change nothing");

		// --dry-run still succeeds and prints counts.
		const dry = runBot(root, home, ["db", "import", "--dry-run"]);
		strictEqual(dry.status, 0, dry.stderr);
		ok(dry.stdout.includes("alfred rows: would import (1 live, 0 archive)"), dry.stdout);
		ok(dry.stdout.includes("other rows: would import (1 live, 0 archive)"), dry.stdout);

		// Targeting only an unleased bot succeeds.
		const onlyOther = runBot(root, home, ["db", "import", "other"]);
		strictEqual(onlyOther.status, 0, onlyOther.stderr);
		ok(onlyOther.stdout.includes("other rows: imported (1 live, 0 archive)"), onlyOther.stdout);
	} finally {
		child.kill("SIGTERM");
		await new Promise((resolve) => child.on("close", resolve));
		rmSync(tmp, { recursive: true, force: true });
	}
});

const CANONICAL_42 = `    - when: { number: 42, event: review, actor: auto-review }
      action: do
      tag: pr-review
      owner: sess1
    - when: { number: 42, event: check, state: [FAILURE, TIMED_OUT, CANCELLED] }
      action: do
      tag: ci-failed
      owner: sess1
    - when: { number: 42, event: merged }
      action: log
      tag: pr-merged`;

/** A WAL database whose last committed row lives only in the -wal sidecar, so a copy that drops it under-counts. */
function walDb(file, ddl, insert) {
	const db = new DatabaseSync(file);
	db.exec(`PRAGMA journal_mode=WAL; ${ddl}`);
	db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
	insert(db);
	return db;
}

await check("dry-run copies -wal sidecars: uncheckpointed board and inbox rows are counted, and a Wave 1 inbox.sqlite is read from a temp copy", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-wal-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const bot = makeBot(root, "alfred");
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "rules.yaml"), "schedule: []\n");
	const board = walDb(join(root, "board.sqlite"), `
CREATE TABLE cards (id INTEGER PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'open', owner TEXT, watchers TEXT NOT NULL DEFAULT '[]', links TEXT NOT NULL DEFAULT '[]', summary TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
CREATE TABLE comments (id INTEGER PRIMARY KEY, card_id INTEGER NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL);
CREATE TABLE board_events (id INTEGER PRIMARY KEY, card_id INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, comment_id INTEGER, payload TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL);
CREATE TABLE wakes (id INTEGER PRIMARY KEY, event_id INTEGER NOT NULL, target_bot TEXT NOT NULL, card_id INTEGER NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT);
`, (db) => db.prepare("INSERT INTO cards (id, title, created_by, created_at, updated_at) VALUES (1, 'wal card', 'wayne', '2026-12-08 10:00', '2026-12-08 10:00')").run());
	const inbox = walDb(join(bot.inbox, "inbox.sqlite"), `
CREATE TABLE rows (seq INTEGER PRIMARY KEY AUTOINCREMENT, id INTEGER NOT NULL, key TEXT NOT NULL, subject TEXT NOT NULL, first_seen TEXT NOT NULL, source TEXT NOT NULL, tag TEXT NOT NULL, action TEXT NOT NULL, state TEXT NOT NULL, owner TEXT NOT NULL, note TEXT NOT NULL, link TEXT NOT NULL, archived INTEGER NOT NULL DEFAULT 0, archive_seq INTEGER);
`, (db) => db.prepare("INSERT INTO rows (id, key, subject, first_seen, source, tag, action, state, owner, note, link) VALUES (1, 'k', 's', '2026-12-07 09:00', 'test', 't', 'notify', 'open', '', 'n', '')").run());
	try {
		const before = tree(tmp);
		const dry = runBot(root, home, ["db", "import", "--dry-run"]);
		strictEqual(dry.status, 0, dry.stderr);
		ok(dry.stdout.includes("board: would import (1 cards, 0 comments, 0 events, 0 wakes)"), dry.stdout);
		ok(dry.stdout.includes("alfred rows: would import (1 live, 0 archive)"), dry.stdout);
		deepStrictEqual(tree(tmp), before, "--dry-run must not checkpoint or otherwise touch the WAL sources");
		ok(!dry.stdout.includes("unlifted"), dry.stdout);
	} finally {
		board.close();
		inbox.close();
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("import reports a leading non-canonical when.number rule and a when.number rule left below a broad rule", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-unlifted-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const bot = makeBot(root, "alfred");
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "rules.yaml"), `github:
  org/repo:
    - when: { number: 7, event: review }
      action: do
      tag: pr-review
      owner: sess1
    - when: { event: review }
      action: do
      tag: pr-review
    - when: { number: 8, event: review }
      action: do
      tag: pr-review
      owner: sess1
`);
	try {
		const imp = runBot(root, home, ["db", "import"]);
		strictEqual(imp.status, 0, imp.stderr);
		ok(imp.stdout.includes("unlifted alfred org/repo#7: not the canonical watch rules"), imp.stdout);
		ok(imp.stdout.includes("unlifted alfred org/repo#8: a rule without `number` sits above it"), imp.stdout);
		// #7's prefix was consumed, so the rules.yaml keeps every rule and the watch was not created.
		const rules = readFileSync(join(bot.inbox, "rules.yaml"), "utf8");
		ok(rules.includes("number: 7"), rules);
		ok(!existsSync(stateDbPath(root)) || withRead(root, 0, (db) => Number(db.prepare("SELECT count(*) AS n FROM pr_watches WHERE bot_slug = 'alfred'").get().n)) === 0);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("a bot without rules.yaml imports and reports unfenced: none; an empty bots root prints no bots", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-norules-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	const empty = join(tmp, "empty");
	mkdirSync(home, { recursive: true });
	mkdirSync(empty, { recursive: true });
	const bot = makeBot(root, "alfred");
	mkdirSync(bot.inbox, { recursive: true });
	try {
		const none = runBot(empty, home, ["db", "import"]);
		strictEqual(none.status, 0, none.stderr);
		strictEqual(none.stdout.trim(), `no bots under ${empty}`);

		const imp = runBot(root, home, ["db", "import"]);
		strictEqual(imp.status, 0, imp.stderr);
		ok(imp.stdout.includes("alfred rows: imported (0 live, 0 archive)"), imp.stdout);
		ok(!imp.stdout.includes("unlifted"), imp.stdout);
		const st = runBot(root, home, ["db", "status"]);
		strictEqual(st.status, 0, st.stderr);
		ok(st.stdout.includes("unfenced: none"), st.stdout);
		ok(!st.stdout.includes("rules.yaml"), st.stdout);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("a broken bot.yaml fails bot db import and is listed by bot db status, which continues", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-broken-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const good = makeBot(root, "alfred");
	mkdirSync(good.inbox, { recursive: true });
	writeFileSync(join(good.inbox, "rules.yaml"), "schedule: []\n");
	const bad = makeBot(root, "zed");
	writeFileSync(join(bad.home, "bot.yaml"), "id: [\n");
	try {
		const imp = runBot(root, home, ["db", "import"]);
		strictEqual(imp.status, 1, `expected exit 1, got ${imp.status}: ${imp.stdout}`);
		ok(imp.stderr.includes(join(bad.home, "bot.yaml")), imp.stderr);
		ok(!existsSync(stateDbPath(root)), "a broken profile must fail before any import writes");

		const st = runBot(root, home, ["db", "status"]);
		strictEqual(st.status, 0, st.stderr);
		ok(st.stdout.includes(`broken: ${join(bad.home, "bot.yaml")}`), st.stdout);
		ok(st.stdout.includes("bot alfred"), st.stdout);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("two enabled bots sharing an inbox: bot db status names the owner error and continues", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-shared-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	const shared = join(tmp, "shared");
	mkdirSync(home, { recursive: true });
	mkdirSync(shared, { recursive: true });
	makeBot(root, "alfred", { inbox: shared });
	makeBot(root, "zed", { inbox: shared });
	const other = makeBot(root, "other");
	mkdirSync(other.inbox, { recursive: true });
	try {
		const st = runBot(root, home, ["db", "status"]);
		strictEqual(st.status, 0, st.stderr);
		ok(st.stdout.includes("bot alfred:"), st.stdout);
		ok(st.stdout.includes("shared by enabled bots alfred, zed"), st.stdout);
		ok(st.stdout.includes("bot zed:"), st.stdout);
		ok(st.stdout.includes("bot other"), st.stdout);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("pre-import status reports rules.yaml:prs only for a canonical leading triple", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-prsflag-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const broad = makeBot(root, "alfred");
	mkdirSync(broad.inbox, { recursive: true });
	writeFileSync(join(broad.inbox, "rules.yaml"), `github:
  org/repo:
    - when: { event: review }
      action: do
      tag: pr-review
`);
	const ownerless = makeBot(root, "zed");
	mkdirSync(ownerless.inbox, { recursive: true });
	writeFileSync(join(ownerless.inbox, "rules.yaml"), `github:
  org/repo:
    - when: { number: 7, event: review, actor: auto-review }
      action: do
      tag: pr-review
    - when: { number: 7, event: check, state: [FAILURE, TIMED_OUT, CANCELLED] }
      action: do
      tag: ci-failed
    - when: { number: 7, event: merged }
      action: log
      tag: pr-merged
`);
	const canonical = makeBot(root, "canon");
	mkdirSync(canonical.inbox, { recursive: true });
	writeFileSync(join(canonical.inbox, "rules.yaml"), `github:\n  org/repo:\n${CANONICAL_42}\n`);
	try {
		const st = runBot(root, home, ["db", "status"]);
		strictEqual(st.status, 0, st.stderr);
		const block = (slug) => st.stdout.split(/^bot /m).find((b) => b.startsWith(slug)) ?? "";
		ok(!block("alfred").includes("rules.yaml:prs"), block("alfred"));
		ok(!block("zed").includes("rules.yaml:prs"), block("zed"));
		ok(block("canon").includes("rules.yaml:prs"), block("canon"));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("a crash after the board commit: dry-run and import say already imported, and status flags the unfenced file", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-boardcrash-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	makeBot(root, "alfred");
	seedLegacyBoard(root);
	const legacy = join(root, "board.sqlite");
	try {
		throws(() => importLegacyBoard(root, { onStep: (step) => { if (step === "after-commit") throw new Error("crash-after-commit"); } }), /crash-after-commit/);
		ok(!readFileSync(legacy, "utf8").startsWith("# moved to "), "the crash must leave board.sqlite unfenced");

		const st = runBot(root, home, ["db", "status"]);
		strictEqual(st.status, 0, st.stderr);
		ok(st.stdout.includes("board: imported (1 cards, 1 comments, 0 events, 0 wakes) [unfenced: board.sqlite]"), st.stdout);

		const dry = runBot(root, home, ["db", "import", "--dry-run"]);
		strictEqual(dry.status, 0, dry.stderr);
		ok(dry.stdout.includes("board: already imported (1 cards, 1 comments, 0 events, 0 wakes)"), dry.stdout);
		ok(!readFileSync(legacy, "utf8").startsWith("# moved to "), "dry-run must not finish the fence");

		const imp = runBot(root, home, ["db", "import"]);
		strictEqual(imp.status, 0, imp.stderr);
		ok(imp.stdout.includes("board: already imported (1 cards, 1 comments, 0 events, 0 wakes)"), imp.stdout);
		strictEqual(readFileSync(legacy, "utf8"), `${tombstoneLine("board.sqlite")}\n`);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("status omits [unfenced: board.sqlite] when no legacy board exists, and flags a kind committed but not fenced", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-unfenced-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const bot = makeBot(root, "alfred");
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "ledger.tsv"), `${LEDGER_HEADER}1\tk1\ts1\t2026-12-07 09:00\ttest\tt\tnotify\topen\t\tn\t\n`);
	writeFileSync(join(bot.inbox, "rules.yaml"), "schedule: []\n");
	try {
		const bare = runBot(root, home, ["db", "status"]);
		strictEqual(bare.status, 0, bare.stderr);
		ok(bare.stdout.includes("board: not imported"), bare.stdout);
		ok(!bare.stdout.includes("[unfenced: board.sqlite]"), bare.stdout);

		const rows = KINDS.find((k) => k.kind === "rows");
		throws(
			() => importKind(openStore(bot.inbox, "alfred", root), rows, { onStep: (step) => { if (step === "after-commit") throw new Error("crash-after-commit"); } }),
			/crash-after-commit/,
		);
		const st = runBot(root, home, ["db", "status"]);
		strictEqual(st.status, 0, st.stderr);
		ok(/rows: imported \(1 live, 0 archive\) \(unfenced\)/.test(st.stdout), st.stdout);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("a second import, and its dry-run, report already imported", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-again-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const bot = makeBot(root, "alfred");
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "ledger.tsv"), `${LEDGER_HEADER}1\tk1\ts1\t2026-12-07 09:00\ttest\tt\tnotify\topen\t\tn\t\n`);
	writeFileSync(join(bot.inbox, "rules.yaml"), "schedule: []\n");
	seedLegacyBoard(root);
	try {
		const first = runBot(root, home, ["db", "import"]);
		strictEqual(first.status, 0, first.stderr);
		// The fence has tombstoned board.sqlite, so a dry-run no longer sees a board source to report.
		writeFileSync(join(root, "board.sqlite"), readFileSync(join(root, "board.sqlite.migrated")));
		const dry = runBot(root, home, ["db", "import", "--dry-run"]);
		strictEqual(dry.status, 0, dry.stderr);
		ok(dry.stdout.includes("board: already imported (1 cards, 1 comments, 0 events, 0 wakes)"), dry.stdout);
		ok(dry.stdout.includes("alfred rows: already imported (1 live, 0 archive)"), dry.stdout);
		ok(dry.stdout.includes("alfred thens: already imported (0 thens)"), dry.stdout);
		ok(!readFileSync(join(root, "board.sqlite"), "utf8").startsWith("# moved to "), "dry-run must not re-fence the restored board");
		const again = runBot(root, home, ["db", "import"]);
		strictEqual(again.status, 0, again.stderr);
		ok(again.stdout.includes("board: already imported (1 cards, 1 comments, 0 events, 0 wakes)"), again.stdout);
		ok(again.stdout.includes("alfred rows: already imported (1 live, 0 archive)"), again.stdout);
		ok(again.stdout.includes("alfred prs: already imported (0 prs)"), again.stdout);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("export refuses a file path, synthesizes rules.yaml, recreates github and a removed repo, and leaves an unrun job untouched", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-db-export-"));
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const bot = makeBot(root, "alfred");
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "rules.yaml"), `schedule:
  - name: poll
    action: { kind: shell, argv: ["true"] }
    every: 5
  - name: idle
    action: { kind: shell, argv: ["true"] }
    every: 60
`);
	const store = openStore(bot.inbox, "alfred", root);
	try {
		patchRunState(store, "poll", () => ({ fires: 3 }));
		writeFileSync(join(bot.inbox, "rules.yaml"), "github:\n  org/repo:\n    - action: ignore\n  org/other:\n    - action: ignore\n");
		watchPr(store, "org/repo", 10, "sessA", "open pr");
		watchPr(store, "org/other", 11, "sessB", "other pr");
		writeFileSync(join(bot.inbox, "rules.yaml"), `schedule:
  - name: poll
    action: { kind: shell, argv: ["true"] }
    every: 5
  - name: idle
    action: { kind: shell, argv: ["true"] }
    every: 60
`);

		const fileTarget = join(tmp, "not-a-dir");
		writeFileSync(fileTarget, "x");
		throws(() => exportBot(store, fileTarget), (e) => e instanceof InboxError && e.message === `${fileTarget} is not a directory`);

		// No rules.yaml at all: the export synthesizes one, github map included.
		const bare = makeBot(root, "bare");
		mkdirSync(bare.inbox, { recursive: true });
		writeFileSync(join(bare.inbox, "rules.yaml"), "github:\n  org/repo:\n    - action: ignore\n");
		const bareStore = openStore(bare.inbox, "bare", root);
		watchPr(bareStore, "org/repo", 12, "sessC", "bare pr");
		rmSync(join(bare.inbox, "rules.yaml"));
		const bareDir = join(tmp, "bare-export");
		exportBot(bareStore, bareDir);
		const bareRules = YAML.parse(readFileSync(join(bareDir, "rules.yaml"), "utf8"));
		strictEqual(bareRules.github["org/repo"].length, 3);

		// github removed, and one watched repo removed: both are recreated; the unrun job stays clean.
		writeFileSync(join(bot.inbox, "rules.yaml"), `schedule:
  - name: poll
    action: { kind: shell, argv: ["true"] }
    every: 5
  - name: idle
    action: { kind: shell, argv: ["true"] }
    every: 60
github:
  org/repo:
    - action: ignore
`);
		const dir = join(tmp, "export");
		exportBot(store, dir);
		const doc = YAML.parse(readFileSync(join(dir, "rules.yaml"), "utf8"));
		strictEqual(doc.github["org/repo"].length, 4, "the triple is prepended to the existing repo list");
		strictEqual(doc.github["org/other"].length, 3, "a repo absent from rules.yaml is recreated");
		strictEqual(doc.schedule.find((j) => j.name === "poll").fires, 3);
		ok(!("fires" in doc.schedule.find((j) => j.name === "idle")), "an unrun job must not gain run fields");
		ok(!("last" in doc.schedule.find((j) => j.name === "idle")));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
