/**
 * U33, U35, U36, U40, U41 (I6): reconcile, `bin/board auto`, and inbound drain.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto-sync.test.mjs
 */
import { createHash } from "node:crypto";
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(dirname(here), "bin", "board");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-auto-sync-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
process.env.WAYNE_BOT_PEERS_DIR = join(tmp, "peers");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { applyInbound, drainInbound, reconcileAutoCards, threadKey } = await jiti.import("../state/auto-cards.ts");
const { openBoard, listCards, upsertAutoCard, closeAutoCard, createCard, updateCard, bindAgentCard, showCard } = await jiti.import("../state/board.ts");
const { MIGRATE_V2, SCHEMA_V1, SCHEMA_VERSION, openState, stateDbPath, withWrite } = await jiti.import("../state/db.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");

const BOTS = new Set(["alfred", "trace-dev", "engai"]);
const KEYS = ["k1", "k2", "k3"];
const EVENTS = ["e1", "e2", "e3", "clear"];
const KINDS = ["work", "decision", "alert", "review", "routine"];
const LIVE_STATUSES = ["open", "working", "waiting"];

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

function sha256(file) {
	return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function board(args, { root, author, env = {} } = {}) {
	const childEnv = { ...process.env, ...env, WAYNE_BOTS_DIR: root ?? process.env.WAYNE_BOTS_DIR };
	delete childEnv.WAYNE_BOT;
	delete childEnv.WAYNE_BOT_INBOX;
	if (author !== undefined) childEnv.WAYNE_BOT = author;
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { env: childEnv });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
		child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

function cardsOf(root) {
	const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
	if (!db) return [];
	try {
		return listCards(db, { all: true });
	} finally {
		db.close();
	}
}

function sql(root, text, ...params) {
	const db = openState(root, { write: true, busyTimeoutMs: 5000 });
	try {
		return db.prepare(text).run(...params);
	} finally {
		db.close();
	}
}

function sqlAll(root, text, ...params) {
	const db = openState(root, { write: false, busyTimeoutMs: 5000 });
	try {
		return db.prepare(text).all(...params);
	} finally {
		db.close();
	}
}

function seedBot(root, slug, rules) {
	const bot = makeBot(root, slug);
	mkdirSync(bot.inbox, { recursive: true });
	if (rules !== undefined) writeFileSync(join(bot.inbox, "rules.yaml"), rules);
	return bot;
}

/** One live or archived inbox row, written by raw SQL so no card hook runs. */
function insertRow(root, { bot, id, key, subject, tag, source = "test", archived = 0, link = "" }) {
	sql(
		root,
		`INSERT INTO inbox_rows (bot_slug, id, key, subject, first_seen, source, tag, action, state, owner, note, link, archived, archive_seq)
		 VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z', ?, ?, 'do', 'open', ?, '', ?, ?, ?)`,
		bot,
		id,
		key,
		subject,
		source,
		tag,
		bot,
		link,
		archived,
		archived ? id : null,
	);
}

function insertWatch(root, bot, entry, ord = 0) {
	sql(root, "INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, ?, ?)", bot, entry.name, ord, JSON.stringify(entry));
}

function insertPr(root, bot, { repo, number, owner, prState, ciState, reviewVerdict, headSha, syncedAt = null }) {
	sql(
		root,
		`INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, pr_state, ci_state, review_verdict, head_sha, synced_at)
		 VALUES (?, ?, ?, ?, '', '2026-01-01T00:00:00.000Z', ?, ?, ?, ?, ?)`,
		bot,
		repo,
		number,
		owner,
		prState,
		ciState,
		reviewVerdict,
		headSha,
		syncedAt,
	);
}

function insertInbound(root, id, body) {
	sql(root, "INSERT INTO board_inbound (id, body, created_at) VALUES (?, ?, ?)", id, JSON.stringify(body), "2026-01-01T00:00:00.000Z");
}

function inboundLeft(root) {
	const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
	try {
		return db.prepare("SELECT id FROM board_inbound ORDER BY id").all().map((r) => r.id);
	} finally {
		db.close();
	}
}

/** The file's `user_version`, read through a read-only connection so the fixture stays untouched. */
function userVersion(root) {
	const db = openSqlite(stateDbPath(root), { readOnly: true });
	try {
		return Number(db.prepare("PRAGMA user_version").get()?.user_version);
	} finally {
		db.close();
	}
}

/** A v2 state file with one live ask-wayne row, one open legacy card and one blocked PR watch, built the way tests/state-migrate-v3.test.mjs builds v2. */
function buildV2Root(root) {
	mkdirSync(root, { recursive: true });
	seedBot(root, "alfred");
	const db = openSqlite(stateDbPath(root));
	db.exec("PRAGMA foreign_keys=OFF");
	db.exec(SCHEMA_V1);
	db.exec(MIGRATE_V2);
	db.exec("PRAGMA user_version = 2");
	db.exec("PRAGMA foreign_keys=ON");
	db.exec(`
		INSERT INTO inbox_rows (bot_slug, id, key, subject, first_seen, source, tag, action, state, owner, note, link, archived)
		VALUES ('alfred', 1, 'ask:1', 'Ship it?', '2026-01-01T00:00:00.000Z', 'test', 'ask-wayne', 'do', 'open', 'alfred', '', '', 0);
		INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref)
		VALUES (1, 'legacy open card', 'open', 'alfred', '[]', '[]', '', 'alfred', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'work', NULL, NULL);
		INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, pr_state, ci_state, review_verdict, head_sha, synced_at)
		VALUES ('alfred', 'o/r', 7, 'engai', '', '2026-01-01T00:00:00.000Z', 'OPEN', 'FAILURE', 'clean', 'h1', '2026-01-02T00:00:00.000Z');
	`);
	db.close();
}

try {
	await check("U40: drain applies inbound rows in id order, one transaction each, and leaves a failing row", () => {
		const root = join(tmp, "u40");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		seedBot(root, "wayne");
		const logs = [];
		const orig = console.error;
		console.error = (...args) => logs.push(args.join(" "));
		try {
			insertInbound(root, "0002-bad", { type: "root", by: "wayne", teamId: "t", channelId: "c", rootId: "r-bad", title: "bad author", author: "ghost" });
			insertInbound(root, "0001-wayne", { type: "root", by: "wayne", teamId: "t", channelId: "c1", rootId: "r1", title: "Wayne asked", link: "https://teams/1", author: "wayne" });
			insertInbound(root, "0003-bot", { type: "root", by: "bot", teamId: "t", channelId: "c2", rootId: "r2", title: "Need a call", board: "decision", author: "alfred" });
			insertInbound(root, "0004-resolved", { type: "resolved", teamId: "t", channelId: "c2", rootId: "r2", author: "alfred" });
			insertInbound(root, "0001-wayne-replay", { type: "root", by: "wayne", teamId: "t", channelId: "c1", rootId: "r1", title: "Wayne asked again", author: "wayne" });

			const lines = drainInbound(root);
			ok(lines.some((l) => l.includes("did upsert") && l.includes(threadKey("c1", "r1"))), lines.join("\n"));
			ok(lines.some((l) => l.includes(threadKey("c2", "r2"))), lines.join("\n"));
			deepStrictEqual(inboundLeft(root), ["0002-bad"]);
			ok(logs.some((l) => l.includes("wayne-bot: inbound 0002-bad failed:") && l.includes("ghost")), logs.join("\n"));

			const cards = cardsOf(root);
			const wayne = cards.find((c) => c.sourceKey === threadKey("c1", "r1"));
			ok(wayne, "wayne root card");
			strictEqual(wayne.kind, "work");
			strictEqual(wayne.status, "open");
			strictEqual(wayne.owner, "wayne");
			strictEqual(wayne.createdBy, "wayne");
			strictEqual(wayne.sourceEventKey, "r1");
			deepStrictEqual(wayne.links, ["https://teams/1"]);
			strictEqual(cards.filter((c) => c.sourceKey === threadKey("c1", "r1")).length, 1, "replayed id is one card");

			const bot = cards.find((c) => c.sourceKey === threadKey("c2", "r2"));
			ok(bot, "bot decision card");
			strictEqual(bot.kind, "decision");
			strictEqual(bot.status, "done", "resolved closes the card");
			strictEqual(bot.owner, "alfred");
		} finally {
			console.error = orig;
		}
	});

	await check("U40: a row left behind is applied by bin/board auto sync; dry-run drains nothing", async () => {
		const root = join(tmp, "u40-cli");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
		db.close();
		insertInbound(root, "0009-left", { type: "root", by: "bot", teamId: "t", channelId: "c9", rootId: "r9", title: "left behind", board: "alert", author: "alfred" });
		const file = stateDbPath(root);
		const before = sha256(file);

		const dry = await board(["auto", "sync", "--dry-run"], { root });
		strictEqual(dry.status, 0, dry.stderr);
		strictEqual(sha256(file), before, "dry-run must not drain");
		deepStrictEqual(inboundLeft(root), ["0009-left"]);

		const sync = await board(["auto", "sync"], { root });
		strictEqual(sync.status, 0, sync.stderr);
		ok(sync.stdout.includes(threadKey("c9", "r9")), sync.stdout);
		deepStrictEqual(inboundLeft(root), []);
		const card = cardsOf(root).find((c) => c.sourceKey === threadKey("c9", "r9"));
		ok(card, "left-behind row became a card");
		strictEqual(card.kind, "alert");
		strictEqual(card.status, "open");
		strictEqual(card.owner, "alfred");
	});

	await check("U33: reconcile repairs rows, watches and PRs; a second sync is a no-op; dry-run leaves bytes and rules.yaml", () => {
		const root = join(tmp, "u33");
		mkdirSync(root, { recursive: true });
		const alfred = seedBot(root, "alfred", "schedule:\n  - name: nightly\n    board: routine\n    action:\n      kind: shell\n      argv: ['echo', 'ok']\n");
		seedBot(root, "trace-dev");
		const rulesFile = join(alfred.inbox, "rules.yaml");
		const rulesBefore = sha256(rulesFile);

		insertRow(root, { bot: "alfred", id: 1, key: "ask:1", subject: "Ship it?", tag: "ask-wayne", archived: 1 });
		insertRow(root, { bot: "alfred", id: 2, key: "ask:2", subject: "Which branch?", tag: "ask-wayne" });
		insertRow(root, { bot: "alfred", id: 3, key: "schedule:nightly:2026-11-10T1200", subject: "nightly 2026-11-10T1200", tag: "schedule" });
		insertRow(root, { bot: "trace-dev", id: 1, key: "gone:1", subject: "gone", tag: "ask-wayne", archived: 1 });
		insertWatch(root, "alfred", { name: "build", mux: "tmux", host: "local", pane: "1", goal: "build the thing", since: "2026-01-01T00:00:00Z" });
		insertWatch(root, "alfred", { name: "old", mux: "tmux", host: "local", pane: "2", goal: "stopping", since: "2026-01-01T00:00:00Z", closing: { at: "t", ack: "a", note: "n" } });
		insertPr(root, "alfred", { repo: "o/r", number: 7, owner: "alfred", prState: "OPEN", ciState: "SUCCESS", reviewVerdict: "critical", headSha: "abc" });

		const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
		try {
			upsertAutoCard(db, "alfred", { sourceKey: "inbox-row:alfred:1", eventKey: "inbox-row:alfred:1", title: "Ship it?", kind: "decision", status: "waiting", owner: "alfred" });
			upsertAutoCard(db, "trace-dev", { sourceKey: "inbox-row:trace-dev:9", eventKey: "inbox-row:trace-dev:9", title: "missing row", kind: "decision", status: "waiting", owner: "trace-dev" });
			upsertAutoCard(db, "alfred", { sourceKey: "agent:alfred:old", eventKey: "2026-01-01T00:00:00Z", title: "stopping", kind: "work", status: "working", owner: "alfred", agentName: "old" });
			upsertAutoCard(db, "alfred", { sourceKey: "agent:alfred:ghost", eventKey: "legacy", title: "no watch", kind: "work", status: "working", owner: "alfred", agentName: "ghost" });
		} finally {
			db.close();
		}

		const file = stateDbPath(root);
		const before = sha256(file);
		const dry = reconcileAutoCards(root, { dryRun: true });
		strictEqual(sha256(file), before, "dry-run leaves the database bytes");
		strictEqual(sha256(rulesFile), rulesBefore, "dry-run leaves rules.yaml");
		ok(dry.every((l) => l.startsWith("would ")), dry.join("\n"));
		ok(dry.some((l) => l.includes("close inbox-row:alfred:1")), dry.join("\n"));
		ok(dry.some((l) => l.includes("upsert inbox-row:alfred:2")), dry.join("\n"));
		ok(dry.some((l) => l.includes("close inbox-row:trace-dev:9")), dry.join("\n"));
		ok(dry.some((l) => l.includes("close agent:alfred:ghost")), dry.join("\n"));
		ok(dry.some((l) => l.includes("upsert inbox-row:alfred:3")), dry.join("\n"));
		ok(dry.some((l) => l.includes("upsert pr:o/r#7")), dry.join("\n"));

		const did = reconcileAutoCards(root, { dryRun: false });
		ok(did.every((l) => l.startsWith("did ")), did.join("\n"));
		const cards = cardsOf(root);
		const byKey = (k) => cards.find((c) => c.sourceKey === k);
		strictEqual(byKey("inbox-row:alfred:1").status, "done");
		strictEqual(byKey("inbox-row:trace-dev:9").status, "done");
		const ask = byKey("inbox-row:alfred:2");
		strictEqual(ask.kind, "decision");
		strictEqual(ask.status, "needs_you");
		strictEqual(ask.hold, "rule");
		strictEqual(ask.owner, "alfred");
		const sched = byKey("inbox-row:alfred:3");
		strictEqual(sched.kind, "routine");
		strictEqual(sched.status, "working");
		strictEqual(byKey("agent:alfred:ghost").status, "done");
		strictEqual(byKey("agent:alfred:old").status, "done");
		const build = byKey("agent:alfred:build");
		ok(build, "live watch opens a card");
		strictEqual(build.status, "working");
		strictEqual(build.kind, "work");
		const pr = byKey("pr:o/r#7");
		ok(pr, "blocked PR opens a review card");
		strictEqual(pr.kind, "review");
		strictEqual(pr.status, "open");

		const again = reconcileAutoCards(root, { dryRun: false });
		deepStrictEqual(again, []);
		strictEqual(sha256(rulesFile), rulesBefore);
	});

	await check("J: one bogus board tag is skipped; a sibling decision tag still opens its card", () => {
		const root = join(tmp, "j-bogus");
		mkdirSync(root, { recursive: true });
		seedBot(
			root,
			"alfred",
			"schedule:\n  - name: broken\n    board: bogus\n    action:\n      kind: shell\n      argv: ['echo', 'no']\n  - name: nightly\n    board: decision\n    action:\n      kind: shell\n      argv: ['echo', 'ok']\n",
		);
		insertRow(root, { bot: "alfred", id: 1, key: "schedule:nightly:2026-11-10T1200", subject: "nightly 2026-11-10T1200", tag: "schedule" });
		insertRow(root, { bot: "alfred", id: 2, key: "schedule:broken:2026-11-10T1200", subject: "broken 2026-11-10T1200", tag: "schedule" });

		const logs = [];
		const orig = console.error;
		console.error = (...args) => logs.push(args.map(String).join(" "));
		try {
			const lines = reconcileAutoCards(root, { dryRun: false });
			ok(lines.some((l) => l.includes("did upsert inbox-row:alfred:1")), lines.join("\n"));
			ok(logs.some((l) => l === "wayne-bot: reconcile skips schedule alfred/broken: schedule broken: board must be decision or routine, got bogus"), logs.join("\n"));
		} finally {
			console.error = orig;
		}
		const cards = cardsOf(root);
		const decision = cards.find((c) => c.sourceKey === "inbox-row:alfred:1");
		ok(decision, "valid decision tag still creates a card");
		strictEqual(decision.kind, "decision");
		strictEqual(decision.status, "needs_you");
		strictEqual(decision.hold, "rule");
		strictEqual(cards.some((c) => c.sourceKey === "inbox-row:alfred:2"), false, "untagged bogus job creates no card");
	});

	await check("J: a stale inbox-row close is authored by the key's bot, so a taken owner is woken", () => {
		const root = join(tmp, "j-stale-owner");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		seedBot(root, "trace-dev");
		insertRow(root, { bot: "alfred", id: 1, key: "ask:1", subject: "Ship it?", tag: "ask-wayne", archived: 1 });
		const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
		try {
			upsertAutoCard(db, "alfred", { sourceKey: "inbox-row:alfred:1", eventKey: "inbox-row:alfred:1", title: "Ship it?", kind: "decision", status: "waiting", owner: "alfred" });
			db.prepare("UPDATE board_cards SET owner = 'trace-dev' WHERE source_key = 'inbox-row:alfred:1'").run();
		} finally {
			db.close();
		}

		const lines = reconcileAutoCards(root, { dryRun: false });
		ok(lines.some((l) => l.includes("did close inbox-row:alfred:1")), lines.join("\n"));
		const card = cardsOf(root).find((c) => c.sourceKey === "inbox-row:alfred:1");
		strictEqual(card.status, "done");
		strictEqual(card.owner, "trace-dev");
		const wakes = sqlAll(root, "SELECT target_bot, delivered_at FROM board_wakes WHERE card_id = ?", card.id);
		strictEqual(wakes.length, 1);
		strictEqual(wakes[0].target_bot, "trace-dev");
		strictEqual(wakes[0].delivered_at, null, "wake is pending");
	});

	await check("U33: dry-run with an unimported legacy schedule state leaves rules.yaml and the database unchanged", () => {
		const root = join(tmp, "u33-legacy");
		mkdirSync(root, { recursive: true });
		const alfred = seedBot(
			root,
			"alfred",
			"schedule:\n  - name: nightly\n    board: decision\n    next_fire: '2026-11-10 12:00'\n    action:\n      kind: shell\n      argv: ['echo', 'ok']\n",
		);
		const rulesFile = join(alfred.inbox, "rules.yaml");
		const rulesBefore = readFileSync(rulesFile, "utf8");
		insertRow(root, { bot: "alfred", id: 1, key: "schedule:nightly:2026-11-10T1200", subject: "nightly fire", tag: "schedule" });
		const file = stateDbPath(root);
		const before = sha256(file);
		const lines = reconcileAutoCards(root, { dryRun: true });
		strictEqual(sha256(file), before);
		strictEqual(readFileSync(rulesFile, "utf8"), rulesBefore, "legacy schedule state stays in rules.yaml");
		ok(lines.some((l) => l.startsWith("would upsert inbox-row:alfred:1")), lines.join("\n"));
		strictEqual(cardsOf(root).length, 0, "dry-run writes no card");
	});

	await check("U35: auto upsert twice is one card; auto close marks it done; a bad kind exits 1 and writes nothing", async () => {
		const root = join(tmp, "u35");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");

		const bad = await board(["auto", "upsert", "--key", "k", "--event", "e", "--title", "T", "--kind", "nope", "--status", "open", "--author", "alfred"], { root });
		strictEqual(bad.status, 1, bad.stdout);
		ok(bad.stderr.startsWith("Error:"), bad.stderr);
		ok(!existsSync(stateDbPath(root)), "bad kind must not create the database");

		const first = await board(["auto", "upsert", "--key", "teams-thread:c:r", "--event", "r", "--title", "Need a call", "--kind", "decision", "--status", "waiting", "--author", "alfred", "--link", "https://teams/r"], { root });
		strictEqual(first.status, 0, first.stderr);
		ok(first.stdout.startsWith("auto created #"), first.stdout);
		const second = await board(["auto", "upsert", "--key", "teams-thread:c:r", "--event", "r", "--title", "Need a call", "--kind", "decision", "--status", "waiting", "--author", "alfred"], { root });
		strictEqual(second.status, 0, second.stderr);
		ok(second.stdout.includes("auto kept #"), second.stdout);
		strictEqual(cardsOf(root).length, 1);
		const card = cardsOf(root)[0];
		strictEqual(card.owner, "alfred");
		strictEqual(card.createdBy, "alfred");
		deepStrictEqual(card.links, ["https://teams/r"]);

		const stranger = await board(["auto", "upsert", "--key", "k2", "--event", "e", "--title", "T", "--kind", "work", "--status", "open", "--author", "ghost"], { root });
		strictEqual(stranger.status, 1, stranger.stdout);
		ok(stranger.stderr.includes("not a bot"), stranger.stderr);
		strictEqual(cardsOf(root).length, 1);

		const closed = await board(["auto", "close", "--key", "teams-thread:c:r", "--author", "alfred"], { root });
		strictEqual(closed.status, 0, closed.stderr);
		ok(closed.stdout.includes("auto closed teams-thread:c:r"), closed.stdout);
		strictEqual(cardsOf(root)[0].status, "done");
	});

	await check("U41: reconcile plans one PR once on the richest row across bots; the sparser row never closes its card", () => {
		const root = join(tmp, "u41");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		seedBot(root, "trace-dev");
		insertPr(root, "alfred", { repo: "o/r", number: 42, owner: "engai", prState: "OPEN", ciState: "SUCCESS", reviewVerdict: "critical", headSha: "h1", syncedAt: "2026-01-02T00:00:00.000Z" });
		insertPr(root, "trace-dev", { repo: "o/r", number: 42, owner: "trace-dev", prState: "OPEN", ciState: null, reviewVerdict: null, headSha: null, syncedAt: "2026-01-03T00:00:00.000Z" });

		const dry = reconcileAutoCards(root, { dryRun: true });
		deepStrictEqual(dry.filter((l) => l.includes("pr:o/r#42")), ["would upsert pr:o/r#42"], dry.join("\n"));

		const did = reconcileAutoCards(root, { dryRun: false });
		const prLines = did.filter((l) => l.includes("pr:o/r#42"));
		deepStrictEqual(prLines.length, 1, did.join("\n"));
		ok(prLines[0].startsWith("did upsert pr:o/r#42 #"), prLines[0]);
		const card = cardsOf(root).find((c) => c.sourceKey === "pr:o/r#42");
		ok(card, "blocked PR opens one review card");
		strictEqual(card.status, "open");
		strictEqual(card.kind, "review");
		strictEqual(card.owner, "alfred", "the winning row's bot owns the card");
		strictEqual(card.agentName, "engai", "the winning watch's owner is the agent");

		deepStrictEqual(reconcileAutoCards(root, { dryRun: false }), [], "second reconcile is a no-op");

		sql(root, "UPDATE pr_watches SET pr_state = 'OPEN', ci_state = 'SUCCESS', review_verdict = 'clean', head_sha = 'h1', synced_at = '2026-01-04T00:00:00.000Z' WHERE bot_slug = 'alfred' AND repo = 'o/r' AND number = 42");
		const closed = reconcileAutoCards(root, { dryRun: false });
		ok(closed.some((l) => l.startsWith("did close pr:o/r#42")), closed.join("\n"));
		strictEqual(cardsOf(root).find((c) => c.sourceKey === "pr:o/r#42").status, "done");
	});

	await check("F1: auto sync --dry-run on a v2 DB prints the plan and leaves user_version 2", async () => {
		const root = join(tmp, "f1-dry");
		buildV2Root(root);
		const out = await board(["auto", "sync", "--dry-run"], { root });
		strictEqual(out.status, 0, out.stderr);
		ok(out.stdout.includes("would upsert inbox-row:alfred:1"), out.stdout);
		ok(out.stdout.includes("would upsert pr:o/r#7"), out.stdout);
		ok(!out.stdout.includes("close"), out.stdout);
		strictEqual(userVersion(root), 2, "a dry run must not migrate");
	});

	await check("F1: auto drain on a v2 DB prints nothing and leaves user_version 2", async () => {
		const root = join(tmp, "f1-drain");
		buildV2Root(root);
		const out = await board(["auto", "drain"], { root });
		strictEqual(out.status, 0, out.stderr);
		strictEqual(out.stdout, "", `drain printed: ${out.stdout}`);
		strictEqual(userVersion(root), 2, "a drain must not migrate");
	});

	await check("F1: auto sync on a v2 DB migrates to SCHEMA_VERSION, then drains and reconciles", async () => {
		const root = join(tmp, "f1-sync");
		buildV2Root(root);
		const out = await board(["auto", "sync"], { root });
		strictEqual(out.status, 0, out.stderr);
		strictEqual(userVersion(root), SCHEMA_VERSION, "sync migrates the file before draining");
		ok(out.stdout.includes("did upsert inbox-row:alfred:1"), out.stdout);
		ok(out.stdout.includes("did upsert pr:o/r#7"), out.stdout);
		const cards = cardsOf(root);
		const ask = cards.find((c) => c.sourceKey === "inbox-row:alfred:1");
		ok(ask, "the ask-wayne row became a card");
		strictEqual(ask.status, "needs_you");
		strictEqual(ask.hold, "rule");
		const pr = cards.find((c) => c.sourceKey === "pr:o/r#7");
		ok(pr, "the blocked PR became a card");
		strictEqual(pr.kind, "alert");
	});

	await check("F7a: a blank-subject live row is logged and skipped; the next row still gets its card", async () => {
		const root = join(tmp, "f7a");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		insertRow(root, { bot: "alfred", id: 1, key: "ask:1", subject: "", tag: "ask-wayne" });
		insertRow(root, { bot: "alfred", id: 2, key: "ask:2", subject: "Good row", tag: "ask-wayne" });
		const out = await board(["auto", "sync"], { root });
		strictEqual(out.status, 0, out.stderr);
		ok(out.stderr.includes("wayne-bot: auto card inbox-row:alfred:1 failed:"), out.stderr);
		const cards = cardsOf(root);
		strictEqual(cards.length, 1, cards.map((c) => c.sourceKey).join(", "));
		strictEqual(cards[0].sourceKey, "inbox-row:alfred:2", "the good row still gets its card");
	});

	// Deterministic replay of the two-drainer race: applyInbound is the unit both drainers run, so calling it twice
	// with the same stale (id, body) is exactly what the losing drainer does after the winner already drained the row.
	await check("F7b: a row already drained by another process is skipped, not re-applied", async () => {
		const root = join(tmp, "f7b");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		const body = { type: "root", by: "bot", teamId: "t", channelId: "c1", rootId: "r1", title: "Need a call", board: "alert", author: "alfred" };
		insertInbound(root, "0001-race", body);
		const bots = new Set(["alfred"]);
		const winner = withWrite(root, (db) => applyInbound(db, bots, "0001-race", body));
		ok(winner.includes("did upsert"), winner);
		deepStrictEqual(inboundLeft(root), [], "the winner drained the row");
		const cardBefore = sqlAll(root, "SELECT id, title, status, source_key, source_event_key, updated_at FROM board_cards");
		const replay = withWrite(root, (db) => applyInbound(db, bots, "0001-race", body));
		strictEqual(replay, undefined, `the stale apply re-applied the row: ${replay}`);
		deepStrictEqual(sqlAll(root, "SELECT id, title, status, source_key, source_event_key, updated_at FROM board_cards"), cardBefore, "the replay touched no card");
		const cards = cardsOf(root);
		strictEqual(cards.length, 1);
		strictEqual(cards[0].sourceKey, threadKey("c1", "r1"));
		deepStrictEqual(drainInbound(root), [], "nothing left to drain");
	});

	await check("A: reconcile with a bound teams-thread card keeps one card and stays working (no duplicate agent: card)", () => {
		const root = join(tmp, "fix-a");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		insertWatch(root, "alfred", { name: "n", mux: "tern", host: "local", pane: "1", goal: "Thread work", since: "2026-01-01T00:00:00Z" }, 0);
		insertWatch(root, "alfred", { name: "m", mux: "tern", host: "local", pane: "2", goal: "Open lift", since: "2026-01-01T00:00:00Z" }, 1);
		insertWatch(root, "alfred", { name: "c", mux: "tern", host: "local", pane: "3", goal: "Closing bound", since: "2026-01-01T00:00:00Z", closing: { at: "t", ack: "a", note: "k" } }, 2);

		const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
		let idN;
		let idM;
		let idC;
		try {
			idN = upsertAutoCard(db, "alfred", { sourceKey: threadKey("c1", "r1"), eventKey: "r1", title: "Thread N", kind: "work", status: "open", owner: "alfred" }).id;
			bindAgentCard(db, "alfred", idN, "alfred", "n", { activate: true });
			idM = upsertAutoCard(db, "alfred", { sourceKey: threadKey("c2", "r2"), eventKey: "r2", title: "Thread M", kind: "work", status: "open", owner: "alfred" }).id;
			bindAgentCard(db, "alfred", idM, "alfred", "m", { activate: false });
			idC = upsertAutoCard(db, "alfred", { sourceKey: threadKey("c3", "r3"), eventKey: "r3", title: "Thread C", kind: "work", status: "open", owner: "alfred" }).id;
			bindAgentCard(db, "alfred", idC, "alfred", "c", { activate: true });
		} finally {
			db.close();
		}

		const did = reconcileAutoCards(root, { dryRun: false });
		const cards = cardsOf(root);
		strictEqual(cards.length, 3, `expected 3 cards, got ${cards.map((x) => x.sourceKey).join(", ")} (lines: ${did.join("; ")})`);
		strictEqual(cards.find((x) => x.id === idN)?.status, "working");
		strictEqual(cards.find((x) => x.id === idM)?.status, "working", "bound open card with live watch lifts to working");
		strictEqual(cards.find((x) => x.id === idC)?.status, "done", "bound working card with closing watch closes to done");
		deepStrictEqual(reconcileAutoCards(root, { dryRun: false }), [], "second reconcile is a no-op");
	});

	await check("U30: reconcile dismisses legacy duplicate inbox-row cards with 'folded into #<id>' and folds onto live bound card", () => {
		const root = join(tmp, "u30-sync");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		insertWatch(root, "alfred", { name: "feat-x", mux: "tern", host: "local", pane: "1", goal: "feat-x work", since: "2026-12-15 08:00:00" });
		insertRow(root, { bot: "alfred", id: 10, key: "agents:feat-x:s1:idle:1", subject: "agent feat-x", tag: "ask-wayne", source: "agents" });
		insertRow(root, { bot: "alfred", id: 11, key: "agents:feat-x:s1:idle:2", subject: "agent feat-x", tag: "ask-wayne", source: "agents" });

		const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
		let boundId;
		let dup1Id;
		let dup2Id;
		try {
			boundId = upsertAutoCard(db, "alfred", { sourceKey: "agent:alfred:feat-x", eventKey: "2026-12-15 08:00:00", title: "feat-x work", kind: "work", status: "working", owner: "alfred", agentName: "feat-x" }).id;
			dup1Id = upsertAutoCard(db, "alfred", { sourceKey: "inbox-row:alfred:10", eventKey: "inbox-row:alfred:10", title: "agent feat-x", kind: "decision", status: "needs_you", owner: "alfred" }).id;
			dup2Id = upsertAutoCard(db, "alfred", { sourceKey: "inbox-row:alfred:11", eventKey: "inbox-row:alfred:11", title: "agent feat-x", kind: "decision", status: "waiting", owner: "alfred" }).id;
		} finally {
			db.close();
		}

		reconcileAutoCards(root, { dryRun: false });
		const cards = cardsOf(root);
		const bound = cards.find((c) => c.id === boundId);
		const dup1 = cards.find((c) => c.id === dup1Id);
		const dup2 = cards.find((c) => c.id === dup2Id);
		strictEqual(bound?.status, "needs_you");
		strictEqual(bound?.hold, "rule");
		strictEqual(dup1?.status, "dismissed");
		strictEqual(dup1?.hold, null);
		strictEqual(dup2?.status, "dismissed");

		const db2 = openBoard({ root, busyTimeoutMs: 5000, create: false });
		try {
			ok(showCard(db2, dup1Id).comments.some((c) => c.body === `folded into #${boundId}`));
			ok(showCard(db2, dup2Id).comments.some((c) => c.body === `folded into #${boundId}`));
			ok(showCard(db2, boundId).comments.some((c) => c.author === "agent-ask" && c.body.startsWith("ask #10:")));
			ok(showCard(db2, boundId).comments.some((c) => c.author === "agent-ask" && c.body.startsWith("ask #11:")));
		} finally {
			db2.close();
		}

		deepStrictEqual(reconcileAutoCards(root, { dryRun: false }), [], "second reconcile is a no-op");
	});

	await check("R16: auto sync does not re-apply an already folded live ask after a person moves the card", async () => {
		const root = join(tmp, "u30-explicit-working");
		mkdirSync(root, { recursive: true });
		seedBot(root, "alfred");
		insertWatch(root, "alfred", { name: "feat-working", mux: "tern", host: "local", pane: "1", goal: "feat-working work", since: "2026-12-15 08:00:00" });
		insertRow(root, { bot: "alfred", id: 10, key: "agents:feat-working:s1:idle:1", subject: "agent feat-working", tag: "ask-wayne", source: "agents" });

		const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
		let boundId;
		try {
			boundId = upsertAutoCard(db, "alfred", { sourceKey: "agent:alfred:feat-working", eventKey: "2026-12-15 08:00:00", title: "feat-working work", kind: "work", status: "working", owner: "alfred", agentName: "feat-working" }).id;
		} finally {
			db.close();
		}

		reconcileAutoCards(root, { dryRun: false });
		strictEqual(cardsOf(root).find((c) => c.id === boundId).status, "needs_you");
		const moved = await board(["update", String(boundId), "--status", "working", "--author", "alfred"], { root });
		strictEqual(moved.status, 0, moved.stderr);
		const synced = reconcileAutoCards(root, { dryRun: false });
		const card = cardsOf(root).find((c) => c.id === boundId);
		strictEqual(card.status, "working", `auto sync re-applied the ask: ${synced.join("; ")}`);
		strictEqual(card.hold, null);
	});

	await check("U36: reconcile steps keep the auto-card invariants (40 runs)", () => {
		const opArb = fc.oneof(
			fc.record({
				type: fc.constant("upsert"),
				key: fc.constantFrom(...KEYS),
				eventKey: fc.constantFrom(...EVENTS),
				kind: fc.constantFrom(...KINDS),
				status: fc.constantFrom(...LIVE_STATUSES),
				refresh: fc.boolean(),
				summary: fc.constantFrom("s1", "s2"),
			}),
			fc.record({
				type: fc.constant("close"),
				key: fc.constantFrom(...KEYS),
				eventKey: fc.option(fc.constantFrom(...EVENTS), { nil: undefined }),
			}),
			fc.record({ type: fc.constant("dismiss"), key: fc.constantFrom(...KEYS) }),
			fc.record({
				type: fc.constant("manual"),
				key: fc.constantFrom(...KEYS),
				owner: fc.constantFrom("alfred", "engai"),
				status: fc.constantFrom("open", "working", "waiting", "done"),
			}),
			fc.record({ type: fc.constant("reconcile") }),
		);
		let seq = 0;
		fc.assert(
			fc.property(fc.array(opArb, { minLength: 5, maxLength: 30 }), (ops) => {
				const root = join(tmp, `u36-${seq++}`);
				mkdirSync(root, { recursive: true });
				seedBot(root, "alfred");
				const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
				try {
					createCard(db, BOTS, "alfred", { title: "manual 1", owner: "alfred" });
					sql(root, "INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES ('alfred', 'w1', 0, ?)", JSON.stringify({ name: "w1", goal: "watch", since: "e1" }));
					let prevCount = db.prepare("SELECT COUNT(*) AS n FROM board_cards").get().n;
					for (const op of ops) {
						const before = db.prepare("SELECT id, status, source_key, source_event_key FROM board_cards ORDER BY id").all();
						const manualBefore = before.filter((r) => r.source_key === null);
						const terminal = op.type === "reconcile" ? before.filter((r) => r.source_key !== null && (r.status === "done" || r.status === "dismissed")) : [];
						if (op.type === "upsert") {
							upsertAutoCard(db, "alfred", {
								sourceKey: op.key,
								eventKey: op.eventKey,
								title: `Card ${op.key}`,
								kind: op.kind,
								status: op.status,
								owner: "alfred",
								summary: op.summary,
								refresh: op.refresh,
							});
						} else if (op.type === "close") {
							closeAutoCard(db, "alfred", op.key, undefined, op.eventKey);
						} else if (op.type === "dismiss") {
							const row = before.find((r) => r.source_key === op.key);
							if (row) updateCard(db, BOTS, "trace-dev", row.id, { status: "dismissed" });
						} else if (op.type === "manual") {
							const row = before.find((r) => r.source_key === op.key);
							if (row) updateCard(db, BOTS, "trace-dev", row.id, { owner: op.owner, status: op.status });
						} else {
							db.exec("UPDATE inbox_rows SET archived = 1, archive_seq = id WHERE bot_slug = 'alfred' AND key = 'ask:live'");
							db.prepare("DELETE FROM agent_watches WHERE bot_slug = 'alfred' AND name = 'gone'").run();
							const first = reconcileAutoCards(root, { dryRun: false });
							const second = reconcileAutoCards(root, { dryRun: false });
							deepStrictEqual(second, [], `second reconcile changed: ${second.join(", ")} after ${first.join(", ")}`);
						}
						const after = db.prepare("SELECT id, status, source_key, source_event_key, title, owner, kind FROM board_cards ORDER BY id").all();
						ok(after.length >= prevCount, `count shrank from ${prevCount} to ${after.length}`);
						prevCount = after.length;
						const counts = new Map();
						for (const row of after) if (row.source_key !== null) counts.set(row.source_key, (counts.get(row.source_key) ?? 0) + 1);
						for (const [k, n] of counts) strictEqual(n, 1, `duplicate key ${k}`);
						deepStrictEqual(
							after.filter((r) => r.source_key === null).map((r) => r.id),
							manualBefore.map((r) => r.id),
						);
						for (const old of terminal) {
							const now = after.find((r) => r.id === old.id);
							if (now && now.source_event_key === old.source_event_key) {
								ok(now.status === "done" || now.status === "dismissed", `terminal card ${old.id} left ${old.status} for ${now.status}`);
							}
						}
					}
				} finally {
					db.close();
				}
			}),
			{ numRuns: 40 },
		);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
