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
const { stateDbPath, withRead } = await jiti.import("../state/db.ts");
const { exportBot, importAll, status: dbStatus, tombstoneLine } = await jiti.import("../state/legacy-import.ts");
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
		ok(postStatus.stdout.includes("schema version: 1"), postStatus.stdout);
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

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
