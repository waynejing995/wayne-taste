import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import * as fc from "fast-check";
import { buildSnapshot } from "../lib/snapshot.mjs";
import { makeSandbox, parseBoardShow, runBoard, runSeed, runTwbSnapshot } from "./helpers.mjs";

const TS = "2026-12-09T10:00:00.000Z";
const DAY_MS = 24 * 60 * 60 * 1000;
const V1_STATUSES = ["open", "working", "waiting", "done"];
const V2_STATUSES = [...V1_STATUSES, "dismissed"];
const PR_LIVE = ["pr_state", "ci_state", "review_verdict", "head_sha", "synced_at"];

// A fixture board: `cfg` picks the v2/v4 columns, the dismissed/needs_you CHECK and the pr live columns; `omit` drops tables.
function createBoard(dir, cfg = {}) {
	fs.mkdirSync(dir, { recursive: true });
	const dbPath = path.join(dir, "wayne-bot.sqlite");
	fs.rmSync(dbPath, { force: true });
	fs.rmSync(`${dbPath}-wal`, { force: true });
	fs.rmSync(`${dbPath}-shm`, { force: true });
	const db = new DatabaseSync(dbPath);
	const omit = new Set(cfg.omit ?? []);
	const statusList = [...(cfg.dismissed ? V2_STATUSES : V1_STATUSES), ...(cfg.needsYou ? ["needs_you"] : [])];
	const statuses = statusList.map((s) => `'${s}'`).join(", ");
	const cardCols = [
		"id INTEGER PRIMARY KEY AUTOINCREMENT",
		"title TEXT NOT NULL",
		`status TEXT NOT NULL DEFAULT 'open' CHECK (status IN (${statuses}))`,
		"owner TEXT",
		"watchers TEXT NOT NULL DEFAULT '[]'",
		"links TEXT NOT NULL DEFAULT '[]'",
		"summary TEXT NOT NULL DEFAULT ''",
		"created_by TEXT NOT NULL",
		"created_at TEXT NOT NULL",
		"updated_at TEXT NOT NULL",
	];
	if (cfg.kind) cardCols.push("kind TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work','decision','alert','review','routine'))");
	if (cfg.agentName) cardCols.push("agent_name TEXT");
	if (cfg.prRef) cardCols.push("pr_ref TEXT");
	if (cfg.sourceKey) cardCols.push("source_key TEXT");
	if (cfg.wake) cardCols.push("wake_at TEXT", "wake_cron TEXT", "wake_note TEXT");
	const prCols = [
		"bot_slug TEXT NOT NULL",
		"repo TEXT NOT NULL",
		"number INTEGER NOT NULL",
		"owner TEXT NOT NULL",
		"note TEXT NOT NULL",
		"added_at TEXT NOT NULL",
		"closed_at TEXT",
		"close_reason TEXT",
		"PRIMARY KEY (bot_slug, repo, number)",
	];
	if (cfg.prLive) prCols.splice(-1, 0, ...PR_LIVE.map((c) => `${c} TEXT`));
	const ddl = {
		board_cards: `CREATE TABLE board_cards (${cardCols.join(", ")})`,
		board_comments: `CREATE TABLE board_comments (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL, author TEXT NOT NULL, body TEXT NOT NULL, mentions TEXT NOT NULL DEFAULT '[]', created_at TEXT NOT NULL)`,
		board_events: `CREATE TABLE board_events (id INTEGER PRIMARY KEY AUTOINCREMENT, card_id INTEGER NOT NULL, kind TEXT NOT NULL, actor TEXT NOT NULL, comment_id INTEGER, payload TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL)`,
		board_wakes: `CREATE TABLE board_wakes (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id INTEGER NOT NULL, target_bot TEXT NOT NULL, card_id INTEGER NOT NULL, created_at TEXT NOT NULL, delivered_at TEXT, UNIQUE (event_id, target_bot))`,
		agent_watches: `CREATE TABLE agent_watches (bot_slug TEXT NOT NULL, name TEXT NOT NULL, ord INTEGER NOT NULL, body TEXT NOT NULL, PRIMARY KEY (bot_slug, name))`,
		pr_watches: `CREATE TABLE pr_watches (${prCols.join(", ")})`,
		cursors: `CREATE TABLE cursors (bot_slug TEXT NOT NULL, name TEXT NOT NULL, value TEXT NOT NULL, updated_at TEXT NOT NULL, PRIMARY KEY (bot_slug, name))`,
		schedule_state: `CREATE TABLE schedule_state (bot_slug TEXT NOT NULL, job TEXT NOT NULL, body TEXT NOT NULL, PRIMARY KEY (bot_slug, job))`,
	};
	for (const [table, sql] of Object.entries(ddl)) {
		if (!omit.has(table)) db.exec(sql);
	}
	db.exec(`PRAGMA user_version = ${cfg.userVersion ?? 1}`);
	db.close();
	return dbPath;
}

function withDb(dbPath, f) {
	const db = new DatabaseSync(dbPath);
	try {
		return f(db);
	} finally {
		db.close();
	}
}

function insert(db, table, row) {
	const keys = Object.keys(row).filter((k) => row[k] !== undefined);
	const res = db.prepare(`INSERT INTO ${table} (${keys.join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => row[k]));
	return Number(res.lastInsertRowid);
}

function card(row = {}) {
	return { title: "card", status: "open", owner: null, watchers: "[]", links: "[]", summary: "", created_by: "human", created_at: TS, updated_at: TS, ...row };
}

function snapshotOf(dir) {
	return buildSnapshot({ botsDir: dir, peersDir: path.join(dir, "no-peers") });
}

function localStamp(date) {
	const p = (n) => String(n).padStart(2, "0");
	return `${date.getFullYear()}-${p(date.getMonth() + 1)}-${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`;
}

const NO_CAPS = { kind: false, dismissed: false, needsYou: false, agentName: false, prRef: false, prLive: false, sourceKey: false, wake: false };

test("U1: a v1 database reads as v2 with every capability false, kind work, and no comments key", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 1 });
		withDb(dbPath, (db) => {
			insert(db, "board_cards", card({ title: "old card", status: "working" }));
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/x", number: 1, owner: "atlas", note: "", added_at: TS });
		});
		const snap = snapshotOf(sb.botsDir);
		assert.equal(snap.v, 2);
		assert.equal(snap.board.state, "ok");
		assert.equal(snap.board.schema, 1);
		assert.deepEqual(snap.board.caps, NO_CAPS);
		assert.equal(snap.cards.length, 1);
		assert.equal(snap.cards[0].kind, "work");
		assert.equal(Object.hasOwn(snap.cards[0], "comments"), false);
	} finally {
		sb.cleanup();
	}
});

test("U2: a v3 database reports needsYou false and all other capabilities true; v4 reports all true", () => {
	const sb = makeSandbox();
	try {
		createBoard(sb.botsDir, { userVersion: 3, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true, sourceKey: true });
		const snap3 = snapshotOf(sb.botsDir);
		assert.equal(snap3.board.schema, 3);
		assert.deepEqual(snap3.board.caps, { kind: true, dismissed: true, needsYou: false, agentName: true, prRef: true, prLive: true, sourceKey: true, wake: false });

		createBoard(sb.botsDir, { userVersion: 4, kind: true, agentName: true, prRef: true, dismissed: true, needsYou: true, prLive: true, sourceKey: true });
		const snap4 = snapshotOf(sb.botsDir);
		assert.equal(snap4.board.schema, 4);
		assert.deepEqual(snap4.board.caps, { kind: true, dismissed: true, needsYou: true, agentName: true, prRef: true, prLive: true, sourceKey: true, wake: false });
		assert.equal(snap4.counts.needs_you, 0);
	} finally {
		sb.cleanup();
	}
});

test("U3: missing tables read as empty lists with exit 0; user_version 3, 4 and 5 warn nothing, user_version 6 warns naming v6", () => {
	const sb = makeSandbox();
	try {
		createBoard(sb.botsDir, { userVersion: 2, omit: ["agent_watches", "cursors", "schedule_state", "board_events"] });
		withDb(path.join(sb.botsDir, "wayne-bot.sqlite"), (db) => insert(db, "board_cards", card({ title: "lonely" })));
		const snap = runTwbSnapshot(sb.env);
		assert.equal(snap.board.state, "ok");
		assert.deepEqual(snap.monitors, { agents: [], prs: [], crons: [] });
		assert.equal(snap.cards[0].agent, null);
		assert.deepEqual(snap.cards[0].timeline, []);
		assert.equal(snap.warnings.length, 0);

		createBoard(sb.botsDir, { userVersion: 3, kind: true, dismissed: true });
		const current3 = snapshotOf(sb.botsDir);
		assert.equal(current3.board.state, "ok");
		assert.equal(current3.board.schema, 3);
		assert.equal(current3.warnings.length, 0);

		createBoard(sb.botsDir, { userVersion: 4, kind: true, dismissed: true, needsYou: true });
		const current4 = snapshotOf(sb.botsDir);
		assert.equal(current4.board.state, "ok");
		assert.equal(current4.board.schema, 4);
		assert.equal(current4.warnings.length, 0);

		createBoard(sb.botsDir, { userVersion: 5, kind: true, dismissed: true, needsYou: true, wake: true });
		const current5 = snapshotOf(sb.botsDir);
		assert.equal(current5.board.schema, 5);
		assert.equal(current5.warnings.length, 0);

		createBoard(sb.botsDir, { userVersion: 6, kind: true, dismissed: true, needsYou: true, wake: true });
		const newer = snapshotOf(sb.botsDir);
		assert.equal(newer.board.state, "ok");
		assert.deepEqual(newer.warnings.filter((w) => w.scope === "board").map((w) => w.text), ["Newer board schema v6 (expected v5)"]);
	} finally {
		sb.cleanup();
	}
});

test("U4: capabilities match the columns and CHECK text present, for any subset, and never throw", () => {
	const sb = makeSandbox();
	try {
		const flags = fc.record({
			kind: fc.boolean(),
			agentName: fc.boolean(),
			prRef: fc.boolean(),
			dismissed: fc.boolean(),
			needsYou: fc.boolean(),
			prLive: fc.boolean(),
			sourceKey: fc.boolean(),
			wake: fc.boolean(),
			userVersion: fc.integer({ min: 1, max: 5 }),
		});
		fc.assert(
			fc.property(flags, (cfg) => {
				const dbPath = createBoard(sb.botsDir, cfg);
				withDb(dbPath, (db) => insert(db, "board_cards", card({ title: "p", kind: cfg.kind ? "decision" : undefined, status: "open" })));
				const snap = snapshotOf(sb.botsDir);
				assert.equal(snap.v, 2);
				assert.equal(snap.board.state, "ok");
				assert.deepEqual(snap.board.caps, {
					kind: cfg.kind,
					dismissed: cfg.dismissed,
					needsYou: cfg.needsYou,
					agentName: cfg.agentName,
					prRef: cfg.prRef,
					prLive: cfg.prLive,
					sourceKey: cfg.sourceKey,
					wake: cfg.wake,
				});
			}),
			{ numRuns: 30 },
		);
	} finally {
		sb.cleanup();
	}
});

test("U5: every active card plus the newest 50 done and 50 dismissed, ordered, capped at 500, counts over the table", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 2, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true });
		const kinds = ["work", "decision", "alert", "review", "routine"];
		withDb(dbPath, (db) => {
			kinds.forEach((kind, i) => insert(db, "board_cards", card({ title: `active ${kind}`, status: "working", kind, updated_at: `2026-12-09T09:0${i}:00.000Z` })));
			for (let i = 1; i <= 60; i++) {
				const ts = `2026-12-08T00:00:00.${String(i).padStart(3, "0")}Z`;
				insert(db, "board_cards", card({ title: `done ${i}`, status: "done", kind: "work", updated_at: ts }));
				insert(db, "board_cards", card({ title: `dismissed ${i}`, status: "dismissed", kind: "routine", updated_at: ts }));
			}
		});
		const snap = snapshotOf(sb.botsDir);
		assert.equal(snap.counts.done, 60);
		assert.equal(snap.counts.dismissed, 60);
		assert.equal(snap.counts.working, 5);

		// 5 active cards (one per kind), 60 done as work, 60 dismissed as routine: counts cover the whole table.
		assert.deepEqual(snap.counts.kinds, { work: 61, decision: 1, alert: 1, review: 1, routine: 61 });

		assert.equal(snap.cards.filter((c) => c.status === "working").length, 5);
		assert.equal(snap.cards.filter((c) => c.status === "done").length, 50);
		assert.equal(snap.cards.filter((c) => c.status === "dismissed").length, 50);
		assert.equal(snap.cards.find((c) => c.status === "done").title, "done 60");
		assert.equal(snap.cards.find((c) => c.status === "dismissed").title, "dismissed 60");
		assert.ok(snap.cards.length <= 500);
		for (let i = 1; i < snap.cards.length; i++) {
			const a = snap.cards[i - 1];
			const b = snap.cards[i];
			assert.ok(a.updatedAt > b.updatedAt || (a.updatedAt === b.updatedAt && a.id > b.id));
		}
		for (const c of snap.cards) assert.equal(Object.hasOwn(c, "comments"), false);
	} finally {
		sb.cleanup();
	}
});

function agentWatch(bot, name, extra = {}) {
	return {
		bot_slug: bot,
		name,
		ord: 0,
		body: JSON.stringify({ name, mux: "tern", host: "", pane: "111", since: "2026-12-09T08:00:00Z", goal: "ship it", ...extra }),
	};
}

test("U6 v2: explicit agent_name wins with inferred false; the phase comes from the watch's own bot; empty host reads local; bad JSON skipped", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 2, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true });
		withDb(dbPath, (db) => {
			insert(db, "agent_watches", agentWatch("atlas", "alpha"));
			insert(db, "agent_watches", agentWatch("atlas", "beta", { pane: "main:1.0", host: "box", mux: "tmux" }));
			insert(db, "agent_watches", { bot_slug: "atlas", name: "broken", ord: 2, body: "not json" });
			insert(db, "agent_watches", { bot_slug: "devkit", name: "gamma", ord: 3, body: JSON.stringify({ name: "gamma", mux: "tern", host: "box", pane: "222" }) });
			insert(db, "cursors", { bot_slug: "atlas", name: "observed", value: JSON.stringify({ watches: { alpha: { phase: "working", at: 1765267200000, by: "probe" } } }), updated_at: TS });
			insert(db, "cursors", { bot_slug: "devkit", name: "observed", value: JSON.stringify({ watches: { beta: { phase: "asking", at: 1765267200000, by: "probe" } } }), updated_at: TS });
			insert(db, "board_cards", card({ title: "explicit", agent_name: "beta" }));
			insert(db, "board_cards", card({ title: "alpha card", agent_name: "alpha" }));
			insert(db, "board_cards", card({ title: "gamma card", agent_name: "gamma" }));
			insert(db, "board_cards", card({ title: "no link", summary: "alpha and pane 111 are only mentioned" }));
		});
		const snap = snapshotOf(sb.botsDir);
		const byTitle = (t) => snap.cards.find((c) => c.title === t);

		const beta = byTitle("explicit").agent;
		assert.equal(beta.name, "beta");
		assert.equal(beta.inferred, false);
		assert.equal(beta.host, "box");
		assert.equal(beta.pane, "main:1.0");
		assert.equal(beta.phase, "unknown");
		assert.equal(beta.phaseAt, null);

		const alpha = byTitle("alpha card").agent;
		assert.equal(alpha.name, "alpha");
		assert.equal(alpha.inferred, false);
		assert.equal(alpha.host, "local");
		assert.equal(alpha.phase, "working");
		assert.equal(alpha.phaseAt, new Date(1765267200000).toISOString());
		assert.equal(alpha.goal, "ship it");

		const gamma = byTitle("gamma card").agent;
		assert.equal(gamma.bot, "devkit");
		assert.equal(gamma.phase, "unknown");

		assert.equal(byTitle("no link").agent, null);
		assert.equal(snap.monitors.agents.some((a) => a.name === "broken"), false);
		assert.ok(snap.warnings.some((w) => w.text.includes("broken")));
	} finally {
		sb.cleanup();
	}
});

test("U6 v1: a whole-token watch name in the title or summary links with inferred true; a pane token in the summary links; partial tokens match nothing; phaseAt is ISO", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 1 });
		withDb(dbPath, (db) => {
			insert(db, "agent_watches", agentWatch("atlas", "alpha"));
			insert(db, "agent_watches", agentWatch("atlas", "beta", { pane: "main:1.0", host: "box", mux: "tmux" }));
			insert(db, "cursors", { bot_slug: "atlas", name: "observed", value: JSON.stringify({ watches: { alpha: { phase: "working", at: 1765267200000, by: "probe" } } }), updated_at: TS });
			insert(db, "board_cards", card({ title: "Check alpha progress" }));
			insert(db, "board_cards", card({ title: "pane hit", summary: "stuck on pane 111" }));
			insert(db, "board_cards", card({ title: "partial", summary: "alphabetical and pane 1110" }));
			insert(db, "board_cards", card({ title: "beta in summary", summary: "beta waits" }));
		});
		const snap = snapshotOf(sb.botsDir);
		const byTitle = (t) => snap.cards.find((c) => c.title === t);

		const named = byTitle("Check alpha progress").agent;
		assert.equal(named.name, "alpha");
		assert.equal(named.inferred, true);
		assert.equal(named.phase, "working");
		assert.equal(named.phaseAt, new Date(1765267200000).toISOString());

		const paned = byTitle("pane hit").agent;
		assert.equal(paned.name, "alpha");
		assert.equal(paned.inferred, true);

		assert.equal(byTitle("partial").agent, null);
		assert.equal(byTitle("beta in summary").agent.name, "beta");
		assert.equal(byTitle("beta in summary").agent.phase, "unknown");
	} finally {
		sb.cleanup();
	}
});

test("U7: pr links from ref or URL, first pull URL in links then summary then title, live v2 fields normalized", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 2, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true });
		withDb(dbPath, (db) => {
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/tern-wayne-bot", number: 12, owner: "atlas", note: "n12", added_at: TS, pr_state: "OPEN", ci_state: "SUCCESS", review_verdict: "APPROVED", head_sha: "abc123", synced_at: TS });
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/tern-wayne-bot", number: 13, owner: "atlas", note: "", added_at: TS, pr_state: "MERGED", ci_state: "FAILURE", review_verdict: "CHANGES_REQUESTED", head_sha: "def456", synced_at: TS });
			insert(db, "board_cards", card({ title: "by ref", pr_ref: "example/tern-wayne-bot#12" }));
			insert(db, "board_cards", card({ title: "by url", pr_ref: "https://github.com/example/tern-wayne-bot/pull/13" }));
			insert(db, "board_cards", card({ title: "heuristic", links: JSON.stringify(["https://github.com/example/tern-wayne-bot/pull/14"]), summary: "https://github.com/example/tern-wayne-bot/pull/15" }));
			insert(db, "board_cards", card({ title: "pull in summary only", summary: "see https://github.com/example/tern-wayne-bot/pull/15" }));
			insert(db, "board_cards", card({ title: "pull in title only https://github.com/example/tern-wayne-bot/pull/16", summary: "" }));
			insert(db, "board_cards", card({ title: "unwatched", links: JSON.stringify(["https://github.com/example/other/pull/99"]) }));
		});
		const snap = snapshotOf(sb.botsDir);
		const pr = (t) => snap.cards.find((c) => c.title === t).pr;

		assert.deepEqual(
			{ ...pr("by ref") },
			{
				repo: "example/tern-wayne-bot",
				number: 12,
				url: "https://github.com/example/tern-wayne-bot/pull/12",
				prState: "open",
				ciState: "success",
				reviewVerdict: "APPROVED",
				headSha: "abc123",
				syncedAt: TS,
				watched: true,
				inferred: false,
			},
		);
		assert.equal(pr("by url").number, 13);
		assert.equal(pr("by url").inferred, false);
		assert.equal(pr("by url").prState, "merged");
		assert.equal(pr("by url").ciState, "failure");
		assert.equal(pr("by url").reviewVerdict, "CHANGES_REQUESTED");

		assert.equal(pr("heuristic").number, 14);
		assert.equal(pr("heuristic").inferred, true);
		assert.equal(pr("heuristic").watched, false);
		assert.equal(pr("pull in summary only").number, 15);
		assert.equal(pr("pull in title only https://github.com/example/tern-wayne-bot/pull/16").number, 16);

		const unwatched = pr("unwatched");
		assert.equal(unwatched.watched, false);
		assert.equal(unwatched.inferred, true);
		assert.equal(unwatched.repo, "example/other");
		assert.equal(unwatched.number, 99);
	} finally {
		sb.cleanup();
	}
});

test("U7 v1: pr state derived from closed_at and close_reason, CI and review null", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 1 });
		withDb(dbPath, (db) => {
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/a", number: 1, owner: "o", note: "", added_at: TS });
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/a", number: 2, owner: "o", note: "", added_at: TS, closed_at: localStamp(new Date()), close_reason: "merged" });
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/a", number: 3, owner: "o", note: "", added_at: TS, closed_at: localStamp(new Date()), close_reason: "unwatched" });
			insert(db, "board_cards", card({ title: "a1", summary: "https://github.com/example/a/pull/1" }));
			insert(db, "board_cards", card({ title: "a2", summary: "https://github.com/example/a/pull/2" }));
			insert(db, "board_cards", card({ title: "a3", summary: "https://github.com/example/a/pull/3" }));
		});
		const snap = snapshotOf(sb.botsDir);
		const states = Object.fromEntries(snap.cards.map((c) => [c.title, c.pr.prState]));
		assert.deepEqual(states, { a1: "open", a2: "merged", a3: "closed" });
		for (const c of snap.cards) {
			assert.equal(c.pr.ciState, null);
			assert.equal(c.pr.reviewVerdict, null);
			assert.equal(c.pr.watched, true);
		}
	} finally {
		sb.cleanup();
	}
});

test("U8: timeline text, comment_id events dropped, events before comments at equal time, newest 100 only", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 2, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true });
		withDb(dbPath, (db) => {
			const cardId = insert(db, "board_cards", card({ title: "t", owner: "b" }));
			const at = "2026-12-09T10:00:00.000Z";
			insert(db, "board_events", { card_id: cardId, kind: "created", actor: "a", payload: "{}", created_at: "2026-12-09T09:00:00.000Z" });
			insert(db, "board_events", { card_id: cardId, kind: "assigned", actor: "a", payload: JSON.stringify({ owner: ["a", "b"] }), created_at: "2026-12-09T09:01:00.000Z" });
			insert(db, "board_events", { card_id: cardId, kind: "status", actor: "a", payload: JSON.stringify({ status: ["a", "b"] }), created_at: "2026-12-09T09:02:00.000Z" });
			insert(db, "board_events", { card_id: cardId, kind: "assigned", actor: "a", payload: JSON.stringify({ owner: ["a", "b"], status: ["open", "waiting"] }), created_at: "2026-12-09T09:03:00.000Z" });
			const commentId = insert(db, "board_comments", { card_id: cardId, author: "x", body: "same time", mentions: "[]", created_at: at });
			insert(db, "board_events", { card_id: cardId, kind: "comment", actor: "x", comment_id: commentId, payload: "{}", created_at: at });
			insert(db, "board_events", { card_id: cardId, kind: "status", actor: "x", payload: JSON.stringify({ status: ["a", "c"] }), created_at: at });
			for (let i = 0; i < 120; i++) {
				insert(db, "board_comments", { card_id: cardId, author: "x", body: `c${i}`, mentions: "[]", created_at: `2026-12-09T11:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z` });
			}
		});
		// 121 comments and 5 non-linked events: the newest 100 are comments c20..c119 (all dated after the events).
		const tl = snapshotOf(sb.botsDir).cards[0].timeline;
		assert.equal(tl.length, 100);
		assert.equal(tl.filter((e) => e.type === "event" && e.kind === "comment").length, 0);
		assert.equal(tl[tl.length - 1].text, "c119");
		assert.equal(tl[0].text, "c20");
	} finally {
		sb.cleanup();
	}
});

test("U8 text: created, assigned with and without status, status, and events precede comments at equal time", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 2, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true });
		withDb(dbPath, (db) => {
			const cardId = insert(db, "board_cards", card({ title: "t" }));
			const at = "2026-12-09T10:00:00.000Z";
			const commentId = insert(db, "board_comments", { card_id: cardId, author: "x", body: "hello @devkit", mentions: '["devkit"]', created_at: at });
			insert(db, "board_events", { card_id: cardId, kind: "comment", actor: "x", comment_id: commentId, payload: "{}", created_at: at });
			insert(db, "board_events", { card_id: cardId, kind: "created", actor: "a", payload: "{}", created_at: at });
			insert(db, "board_events", { card_id: cardId, kind: "assigned", actor: "a", payload: JSON.stringify({ owner: ["a", "b"] }), created_at: "2026-12-09T10:01:00.000Z" });
			insert(db, "board_events", { card_id: cardId, kind: "assigned", actor: "a", payload: JSON.stringify({ owner: ["b", "c"], status: ["open", "waiting"] }), created_at: "2026-12-09T10:02:00.000Z" });
			insert(db, "board_events", { card_id: cardId, kind: "status", actor: "a", payload: JSON.stringify({ status: ["waiting", "done"] }), created_at: "2026-12-09T10:03:00.000Z" });
			insert(db, "board_events", { card_id: cardId, kind: "assigned", actor: "a", payload: "{}", created_at: "2026-12-09T10:04:00.000Z" });
		});
		const tl = snapshotOf(sb.botsDir).cards[0].timeline;
		assert.deepEqual(
			tl.map((e) => [e.type, e.text]),
			[
				["event", "created"],
				["comment", "hello @devkit"],
				["event", "assigned @b"],
				["event", "assigned @c · open → waiting"],
				["event", "waiting → done"],
				["event", "assigned"],
			],
		);
		assert.deepEqual(tl[1].mentions, ["devkit"]);
		assert.deepEqual(tl[0].mentions, []);
	} finally {
		sb.cleanup();
	}
});

test("U9: timeline is the newest 100 of events without comment_id and comments, ordered by time, events first, then id", () => {
	const sb = makeSandbox();
	try {
		const times = ["2026-12-09T10:00:00.000Z", "2026-12-09T10:00:01.000Z", "2026-12-09T10:00:02.000Z", "2026-12-09T10:00:03.000Z"];
		const scenario = fc.record({
			comments: fc.uniqueArray(fc.record({ id: fc.integer({ min: 1, max: 300 }), at: fc.constantFrom(...times) }), { selector: (r) => r.id, maxLength: 40 }),
			events: fc.uniqueArray(fc.record({ id: fc.integer({ min: 1, max: 300 }), at: fc.constantFrom(...times), linked: fc.boolean() }), { selector: (r) => r.id, maxLength: 40 }),
		});
		fc.assert(
			fc.property(scenario, ({ comments, events }) => {
				const dbPath = createBoard(sb.botsDir, { userVersion: 2, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true });
				const expected = [];
				withDb(dbPath, (db) => {
					const cardId = insert(db, "board_cards", card({ title: "p", status: "open" }));
					for (const c of comments) {
						db.prepare("INSERT INTO board_comments (id, card_id, author, body, mentions, created_at) VALUES (?, ?, 'x', 'b', '[]', ?)").run(c.id, cardId, c.at);
						expected.push({ type: "comment", id: c.id, at: c.at });
					}
					for (const e of events) {
						const commentId = e.linked && comments.length > 0 ? comments[e.id % comments.length].id : null;
						db.prepare("INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES (?, ?, 'status', 'a', ?, '{\"status\":[\"open\",\"done\"]}', ?)").run(e.id, cardId, commentId, e.at);
						if (commentId === null) expected.push({ type: "event", id: e.id, at: e.at });
					}
				});
				expected.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.type === b.type ? a.id - b.id : a.type === "event" ? -1 : 1));
				const want = expected.slice(-100).map((e) => `${e.type}:${e.id}`);
				const got = snapshotOf(sb.botsDir).cards[0].timeline.map((e) => `${e.type}:${e.id}`);
				assert.deepEqual(got, want);
			}),
			{ numRuns: 30 },
		);
	} finally {
		sb.cleanup();
	}
});

test("U7b: teams links: an explicit Teams link wins, a teams-thread source key builds one with the channel's tenant and team, else none", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 3, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true, sourceKey: true });
		const channel = "19:abc-_x@thread.skype";
		const known = `https://teams.microsoft.com/l/message/19%3Aabc-_x%40thread.skype/100?groupId=g-1&tenantId=t-1&parentMessageId=100`;
		withDb(dbPath, (db) => {
			insert(db, "board_cards", card({ title: "explicit", links: JSON.stringify(["https://github.com/example/x/pull/1", known]), source_key: `teams-thread:${channel}:999` }));
			insert(db, "board_cards", card({ title: "keyed", source_key: `teams-thread:${channel}:1797228081526` }));
			insert(db, "board_cards", card({ title: "other channel", source_key: "teams-thread:19:zzz@thread.tacv2:42" }));
			insert(db, "board_cards", card({ title: "inbox row", source_key: "inbox-row:alfred:9475" }));
			insert(db, "board_cards", card({ title: "unkeyed" }));
		});
		const teams = (t) => snapshotOf(sb.botsDir).cards.find((c) => c.title === t).teams;
		assert.equal(teams("explicit"), known);
		assert.equal(
			teams("keyed"),
			"https://teams.microsoft.com/l/message/19%3Aabc-_x%40thread.skype/1797228081526?tenantId=t-1&groupId=g-1&parentMessageId=1797228081526",
		);
		assert.equal(teams("other channel"), "https://teams.microsoft.com/l/message/19%3Azzz%40thread.tacv2/42?parentMessageId=42");
		assert.equal(teams("inbox row"), null);
		assert.equal(teams("unkeyed"), null);

		// A malformed stored Teams link is skipped, never fatal: the board still reads every card.
		withDb(dbPath, (db) => insert(db, "board_cards", card({ title: "malformed", links: JSON.stringify(["https://teams.microsoft.com/l/message/%ZZ/42"]) })));
		const snap = snapshotOf(sb.botsDir);
		assert.equal(snap.board.state, "ok");
		assert.equal(snap.cards.length, 6);
		assert.equal(snap.cards.find((c) => c.title === "malformed").teams, null);
		assert.equal(snap.cards.find((c) => c.title === "keyed").teams, teams("keyed"));
	} finally {
		sb.cleanup();
	}
});

test("U10: monitors carry the first goal line cut to 120 chars, open PRs only, and cron first-line details", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 2, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true });
		const longGoal = `${"g".repeat(150)}\nsecond line`;
		const day = (n) => localStamp(new Date(Date.now() - n * DAY_MS));
		withDb(dbPath, (db) => {
			insert(db, "agent_watches", { bot_slug: "atlas", name: "multi", ord: 0, body: JSON.stringify({ name: "multi", mux: "tern", host: "", pane: "1", goal: "first\nsecond" }) });
			insert(db, "agent_watches", { bot_slug: "atlas", name: "long", ord: 1, body: JSON.stringify({ name: "long", mux: "tern", host: "", pane: "2", goal: longGoal }) });
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/open", number: 1, owner: "o", note: "open one", added_at: TS, pr_state: "OPEN" });
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/recent", number: 2, owner: "o", note: "", added_at: TS, closed_at: day(3), close_reason: "merged" });
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/old", number: 3, owner: "o", note: "", added_at: TS, closed_at: day(10), close_reason: "merged" });
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/state-merged", number: 4, owner: "o", note: "", added_at: TS, closed_at: null, pr_state: "MERGED" });
			insert(db, "pr_watches", { bot_slug: "atlas", repo: "example/state-closed", number: 5, owner: "o", note: "", added_at: TS, closed_at: null, pr_state: "CLOSED" });
			insert(db, "schedule_state", {
				bot_slug: "atlas",
				job: "digest",
				body: JSON.stringify({ next_fire: "2026-12-11T09:00:00.000Z", fires: 3, last: { status: "ok", at: "2026-12-10T09:00:00.000Z", detail: "line one\nline two" } }),
			});
		});
		const mon = snapshotOf(sb.botsDir).monitors;
		assert.equal(mon.agents.find((a) => a.name === "multi").goal, "first");
		assert.equal(mon.agents.find((a) => a.name === "long").goal.length, 120);
		assert.equal(mon.agents.find((a) => a.name === "long").goal, "g".repeat(120));

		assert.deepEqual(mon.prs.map((p) => `${p.repo}#${p.number}`).sort(), ["example/open#1"]);
		assert.equal(mon.prs.some((p) => p.prState === "merged" || p.prState === "closed"), false);
		const open = mon.prs.find((p) => p.repo === "example/open");
		assert.equal(open.owner, "o");
		assert.equal(open.note, "open one");
		assert.equal(open.addedAt, TS);
		assert.equal(open.closedAt, null);

		assert.deepEqual(mon.crons, [
			{ bot: "atlas", job: "digest", fires: 3, next: "2026-12-11T09:00:00.000Z", lastStatus: "ok", lastAt: "2026-12-10T09:00:00.000Z", lastDetail: "line one" },
		]);
	} finally {
		sb.cleanup();
	}
});

test("U12: a missing database, user_version 0 and a corrupt file give the right state, empty monitors and caps", () => {
	const sb = makeSandbox();
	try {
		fs.mkdirSync(sb.botsDir, { recursive: true });
		const dbPath = path.join(sb.botsDir, "wayne-bot.sqlite");

		const missing = snapshotOf(sb.botsDir);
		assert.equal(missing.board.state, "missing");
		assert.deepEqual(missing.board.caps, NO_CAPS);
		assert.deepEqual(missing.monitors, { agents: [], prs: [], crons: [] });
		assert.equal(fs.existsSync(dbPath), false);

		createBoard(sb.botsDir, { userVersion: 0, kind: true });
		const zero = snapshotOf(sb.botsDir);
		assert.equal(zero.board.state, "missing");
		assert.deepEqual(zero.board.caps, NO_CAPS);
		assert.deepEqual(zero.monitors, { agents: [], prs: [], crons: [] });

		fs.rmSync(dbPath, { force: true });
		fs.writeFileSync(dbPath, "not a sqlite file");
		const corrupt = snapshotOf(sb.botsDir);
		assert.equal(corrupt.board.state, "error");
		assert.ok(corrupt.board.error);
		assert.deepEqual(corrupt.board.caps, NO_CAPS);
		assert.deepEqual(corrupt.monitors, { agents: [], prs: [], crons: [] });
		assert.deepEqual(corrupt.cards, []);
	} finally {
		sb.cleanup();
	}
});

test("U25: a v4 board carries caps.wake, armed wake on open cards only, scheduled_wake timeline text; v3 has no wake", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 4, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true, sourceKey: true, wake: true });
		const at = "2026-12-20T09:00:00.000Z";
		withDb(dbPath, (db) => {
			const armed = insert(db, "board_cards", card({ title: "armed", status: "open", wake_at: at, wake_cron: "0 9 * * *", wake_note: "check PR" }));
			insert(db, "board_cards", card({ title: "done stale", status: "done", wake_at: at, wake_cron: null, wake_note: "stale" }));
			insert(db, "board_cards", card({ title: "dismissed stale", status: "dismissed", wake_at: at, wake_note: "stale" }));
			insert(db, "board_cards", card({ title: "no wake", status: "open" }));
			insert(db, "board_events", { card_id: armed, kind: "scheduled_wake", actor: "a", payload: JSON.stringify({ note: "check PR" }), created_at: "2026-12-19T09:00:00.000Z" });
			insert(db, "board_events", { card_id: armed, kind: "scheduled_wake", actor: "a", payload: "{}", created_at: "2026-12-19T09:01:00.000Z" });
		});
		const snap = snapshotOf(sb.botsDir);
		assert.equal(snap.board.schema, 4);
		assert.equal(snap.board.caps.wake, true);
		const byTitle = Object.fromEntries(snap.cards.map((c) => [c.title, c]));
		assert.deepEqual(byTitle.armed.wake, { at, cron: "0 9 * * *", note: "check PR", offsetMin: -new Date(at).getTimezoneOffset() });
		assert.equal(byTitle["done stale"].wake, null);
		assert.equal(byTitle["dismissed stale"].wake, null);
		assert.equal(byTitle["no wake"].wake, null);
		assert.deepEqual(byTitle.armed.timeline.map((e) => e.text), ["Scheduled wake: check PR", "Scheduled wake"]);
	} finally {
		sb.cleanup();
	}

	const legacy = makeSandbox();
	try {
		createBoard(legacy.botsDir, { userVersion: 3, kind: true, agentName: true, prRef: true, dismissed: true, prLive: true, sourceKey: true });
		withDb(path.join(legacy.botsDir, "wayne-bot.sqlite"), (db) => insert(db, "board_cards", card({ title: "v3 card" })));
		const snap = snapshotOf(legacy.botsDir);
		assert.equal(snap.board.caps.wake, false);
		assert.equal(snap.cards[0].wake, null);
	} finally {
		legacy.cleanup();
	}
});

test("U5 differential: every seeded card matches bin/board show", () => {
	const sb = makeSandbox();
	try {
		runSeed([sb.root], sb.env);
		const snap = buildSnapshot({ botsDir: sb.botsDir, peersDir: sb.peersDir });
		assert.equal(snap.cards.length, 8);

		for (const card of snap.cards) {
			const parsed = parseBoardShow(runBoard(sb.env, ["show", String(card.id)]));
			assert.equal(card.id, parsed.id);
			assert.equal(card.title, parsed.title);
			assert.equal(card.status, parsed.status);
			assert.equal(card.owner, parsed.owner);
			assert.deepEqual(card.watchers, parsed.watchers);
			assert.deepEqual(card.links, parsed.links);
			assert.equal(card.summary, parsed.summary);
			assert.equal(card.createdBy, parsed.createdBy);
			assert.equal(card.createdAt, parsed.createdAt);
			assert.equal(card.updatedAt, parsed.updatedAt);

			const comments = card.timeline
				.filter((e) => e.type === "comment")
				.map((e) => ({ id: e.id, author: e.actor, createdAt: e.at, body: e.text }));
			assert.deepEqual(comments, parsed.comments);
			assert.deepEqual(card.pending.map((w) => ({ bot: w.bot, eventId: w.eventId })), parsed.pending);
		}
	} finally {
		sb.cleanup();
	}
});

test("seeded board: bin/board list order, pending wake, counts, idempotent seed", () => {
	const sb = makeSandbox();
	try {
		assert.throws(() => runSeed(["--board", sb.root], sb.env));

		runSeed([sb.root], sb.env);
		const firstPid = fs.readFileSync(path.join(sb.root, "sleep.pid"), "utf8").trim();
		runSeed(["--bots", sb.root], sb.env);
		const secondPid = fs.readFileSync(path.join(sb.root, "sleep.pid"), "utf8").trim();
		assert.equal(secondPid, firstPid);

		const snap = runTwbSnapshot(sb.env);
		assert.equal(snap.v, 2);
		assert.equal(snap.board.state, "ok");
		assert.ok(snap.board.schema >= 1 && snap.board.schema <= 5);
		const capsAtSchema = snap.board.schema === 1
			? NO_CAPS
			: { kind: true, dismissed: true, needsYou: snap.board.schema >= 4, agentName: true, prRef: true, prLive: true, sourceKey: snap.board.schema >= 3, wake: snap.board.schema >= 5 };
		assert.deepEqual(snap.board.caps, capsAtSchema);
		assert.deepEqual(
			{ open: snap.counts.open, working: snap.counts.working, waiting: snap.counts.waiting, done: snap.counts.done },
			{ open: 2, working: 1, waiting: 1, done: 4 },
		);
		assert.ok(snap.counts.pendingWakes >= 1);

		const listOut = runBoard(sb.env, ["list", "--all"]).trim();
		const expectedIds = listOut.split("\n").map((line) => Number(/^#(\d+)/.exec(line)[1]));
		assert.deepEqual(snap.cards.map((c) => c.id), expectedIds);

		const waiting = snap.cards.find((c) => c.status === "waiting");
		assert.equal(waiting.owner, "atlas");
		assert.deepEqual(waiting.watchers, ["devkit"]);
		assert.equal(waiting.links.length, 2);
		const comments = waiting.timeline.filter((e) => e.type === "comment");
		assert.ok(comments.length >= 3);
		assert.equal(waiting.commentCount, comments.length);
		assert.ok(waiting.pending.some((w) => w.bot === "devkit"));

		const bySlug = new Map(snap.bots.map((b) => [b.slug, b]));
		assert.equal(bySlug.get("atlas")?.presence, "online");
		assert.equal(bySlug.get("devkit")?.presence, "exited");
		assert.equal(bySlug.get("scout")?.presence, "offline");
	} finally {
		sb.cleanup();
	}
});

test("U6 seeded: 60 done cards cap at 50 newest; 120 comments: commentCount 120 and timeline newest 100 by time", () => {
	const sb = makeSandbox();
	try {
		runSeed(["--bots", sb.root], sb.env);
		runBoard(sb.env, ["create", "Active card 1", "--status", "open"]);
		runBoard(sb.env, ["create", "Active card 2", "--status", "open"]);

		const dbPath = path.join(sb.botsDir, "wayne-bot.sqlite");
		withDb(dbPath, (db) => {
			db.exec("BEGIN IMMEDIATE");
			const insertCard = db.prepare(
				"INSERT INTO board_cards (title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES (?, 'done', 'atlas', '[]', '[]', '', 'human', ?, ?)",
			);
			for (let i = 1; i <= 60; i++) {
				const ts = `2026-12-09T00:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
				insertCard.run(`Done card ${i}`, ts, ts);
			}
			const insertComment = db.prepare("INSERT INTO board_comments (card_id, author, body, mentions, created_at) VALUES (1, 'human', ?, '[]', ?)");
			for (let i = 1; i <= 120; i++) {
				const ts = `2026-12-09T01:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}.000Z`;
				insertComment.run(`Comment body #${i}`, ts);
			}
			db.exec("COMMIT");
		});

		const snap = buildSnapshot({ botsDir: sb.botsDir, peersDir: sb.peersDir });
		assert.equal(snap.board.state, "ok");
		assert.equal(snap.counts.done, 60);
		assert.equal(snap.counts.open, 2);
		const doneCards = snap.cards.filter((c) => c.status === "done");
		assert.equal(doneCards.length, 50);
		assert.equal(doneCards[0].title, "Done card 60");
		assert.equal(doneCards[doneCards.length - 1].title, "Done card 11");

		const card1 = snap.cards.find((c) => c.id === 1);
		assert.equal(card1.commentCount, 120);
		assert.equal(card1.timeline.length, 100);
		assert.equal(card1.timeline[card1.timeline.length - 1].text, "Comment body #120");
		assert.equal(card1.timeline[0].text, "Comment body #21");
	} finally {
		sb.cleanup();
	}
});

test("U13: malformed peer, dead pid, nameless bot.yaml, disabled bot, and orphan peer handled gracefully", () => {
	const sb = makeSandbox();
	try {
		fs.mkdirSync(path.join(sb.botsDir, "atlas"), { recursive: true });
		fs.mkdirSync(path.join(sb.botsDir, "nameless"), { recursive: true });
		fs.mkdirSync(path.join(sb.botsDir, "dormant"), { recursive: true });
		fs.mkdirSync(path.join(sb.botsDir, "ghost"), { recursive: true });
		fs.mkdirSync(sb.peersDir, { recursive: true });

		fs.writeFileSync(path.join(sb.botsDir, "atlas", "bot.yaml"), 'id: a1\nname: "Atlas"\nenabled: true\nrole: "main"\n');
		fs.writeFileSync(path.join(sb.botsDir, "nameless", "bot.yaml"), "id: n1\nenabled: true\n");
		fs.writeFileSync(path.join(sb.botsDir, "dormant", "bot.yaml"), 'id: d1\nname: "Dormant"\nenabled: false\n');
		fs.writeFileSync(path.join(sb.botsDir, "ghost", "bot.yaml"), 'id: g1\nname: "Ghost"\nenabled: true\n');

		runBoard(sb.env, ["create", "Survives bad bot files", "--owner", "atlas"]);

		fs.writeFileSync(
			path.join(sb.peersDir, "atlas.json"),
			JSON.stringify({ slug: "atlas", name: "Atlas", pid: process.pid, peer: `agent://${process.pid}`, cwd: sb.root, sessionId: "sess-1", updated_at: "2026-12-09T10:00:00.000Z" }),
		);
		const deadOut = execFileSync("/bin/sh", ["-c", "true & echo $!; wait"], { encoding: "utf8" }).trim();
		const deadPid = Number(deadOut);
		fs.writeFileSync(
			path.join(sb.peersDir, "ghost.json"),
			JSON.stringify({ slug: "ghost", name: "Ghost", pid: deadPid, peer: `agent://${deadPid}`, cwd: sb.root, sessionId: "sess-dead", updated_at: "2026-12-09T09:00:00.000Z" }),
		);
		fs.writeFileSync(
			path.join(sb.peersDir, "orphan.json"),
			JSON.stringify({ slug: "orphan", name: "Orphan Peer", pid: process.pid, peer: `agent://${process.pid}`, cwd: sb.root, sessionId: "sess-orphan", updated_at: "2026-12-09T10:05:00.000Z" }),
		);
		fs.writeFileSync(path.join(sb.peersDir, "broken.json"), "{not-valid-json");
		fs.writeFileSync(path.join(sb.peersDir, "badfields.json"), JSON.stringify({ slug: "bad", pid: -1, updated_at: 123 }));
		fs.writeFileSync(path.join(sb.peersDir, ".atlas.999.tmp"), "{ignored");

		const snap = runTwbSnapshot(sb.env);
		assert.equal(snap.board.state, "ok");
		assert.equal(snap.cards.length, 1);
		assert.equal(snap.cards[0].title, "Survives bad bot files");

		const bySlug = new Map(snap.bots.map((b) => [b.slug, b]));
		assert.equal(bySlug.has("nameless"), false);
		assert.equal(bySlug.get("atlas")?.presence, "online");
		assert.equal(bySlug.get("atlas")?.peer?.pid, process.pid);
		assert.equal(bySlug.get("ghost")?.presence, "exited");
		assert.equal(bySlug.get("dormant")?.presence, "disabled");
		assert.equal(bySlug.get("dormant")?.enabled, false);
		assert.equal(bySlug.get("orphan")?.presence, "online");
		assert.equal(bySlug.get("orphan")?.name, "Orphan Peer");

		const botWarnings = snap.warnings.filter((w) => w.scope === "bots").map((w) => w.text);
		assert.ok(botWarnings.some((t) => t.includes("nameless/bot.yaml")));
		assert.ok(botWarnings.some((t) => t.includes("broken.json")));
		assert.ok(botWarnings.some((t) => t.includes("badfields.json")));
		assert.equal(botWarnings.some((t) => t.includes(".atlas.999.tmp")), false);
	} finally {
		sb.cleanup();
	}
});

test("F4: peer slug validated; bad JSON in links/watchers/mentions/payload warns without failing the board", () => {
	const sb = makeSandbox();
	try {
		fs.mkdirSync(sb.peersDir, { recursive: true });
		fs.writeFileSync(path.join(sb.peersDir, "traversal.json"), JSON.stringify({ slug: "../../x", pid: process.pid, updated_at: TS }));
		fs.writeFileSync(path.join(sb.peersDir, "spacey.json"), JSON.stringify({ slug: "Bad Slug", pid: process.pid, updated_at: TS }));
		fs.writeFileSync(path.join(sb.peersDir, "good.json"), JSON.stringify({ slug: "good", pid: process.pid, updated_at: TS }));

		const dbPath = createBoard(sb.botsDir, { userVersion: 2 });
		let badLinksId = 0;
		let badWatchersId = 0;
		withDb(dbPath, (db) => {
			badLinksId = insert(db, "board_cards", card({ title: "bad links", links: "not json" }));
			badWatchersId = insert(db, "board_cards", card({ title: "bad watchers", watchers: "{" }));
			const ok = insert(db, "board_cards", card({ title: "good" }));
			insert(db, "board_events", { card_id: ok, kind: "status", actor: "a", payload: "[", created_at: TS });
			insert(db, "board_comments", { card_id: ok, author: "x", body: "hi", mentions: "{", created_at: TS });
		});

		const snap = buildSnapshot({ botsDir: sb.botsDir, peersDir: sb.peersDir });
		assert.equal(snap.board.state, "ok");

		const byTitle = new Map(snap.cards.map((c) => [c.title, c]));
		assert.deepEqual(byTitle.get("bad links")?.links, []);
		assert.deepEqual(byTitle.get("bad watchers")?.watchers, []);
		const okCard = byTitle.get("good");
		assert.ok(okCard);
		assert.equal(okCard.timeline.length, 2);
		const ev = okCard.timeline.find((t) => t.type === "event");
		assert.equal(ev?.text, "status");
		const comment = okCard.timeline.find((t) => t.type === "comment");
		assert.deepEqual(comment?.mentions, []);

		const bySlug = new Map(snap.bots.map((b) => [b.slug, b]));
		assert.equal(bySlug.has("good"), true);
		assert.equal(bySlug.has("../../x"), false);
		assert.equal(bySlug.has("Bad Slug"), false);

		const texts = snap.warnings.map((w) => w.text);
		assert.equal(texts.some((t) => t.includes("traversal.json")), true);
		assert.equal(texts.some((t) => t.includes("spacey.json")), true);
		assert.equal(texts.filter((t) => t.includes(`card #${badLinksId}`) && t.includes("links")).length, 1);
		assert.equal(texts.filter((t) => t.includes(`card #${badWatchersId}`) && t.includes("watchers")).length, 1);
		assert.equal(texts.filter((t) => t.includes("payload")).length, 1);
		assert.equal(texts.filter((t) => t.includes("mentions")).length, 1);
	} finally {
		sb.cleanup();
	}
});

test("L1 bots: role, onlineSince from live child pid, null when offline/exited/disabled", () => {
	const sb = makeSandbox();
	const child = spawn("sleep", ["30"]);
	try {
		const beforeMs = Date.now();
		fs.mkdirSync(path.join(sb.botsDir, "atlas"), { recursive: true });
		fs.mkdirSync(path.join(sb.botsDir, "scout"), { recursive: true });
		fs.mkdirSync(path.join(sb.botsDir, "dormant"), { recursive: true });
		fs.mkdirSync(path.join(sb.botsDir, "ghost"), { recursive: true });
		fs.mkdirSync(sb.peersDir, { recursive: true });

		fs.writeFileSync(path.join(sb.botsDir, "atlas", "bot.yaml"), 'id: a1\nname: "Atlas"\nenabled: true\nrole: "chief of staff"\n');
		fs.writeFileSync(path.join(sb.botsDir, "scout", "bot.yaml"), 'id: s1\nname: "Scout"\nenabled: true\n');
		fs.writeFileSync(path.join(sb.botsDir, "dormant", "bot.yaml"), 'id: d1\nname: "Dormant"\nenabled: false\nrole: "backup"\n');
		fs.writeFileSync(path.join(sb.botsDir, "ghost", "bot.yaml"), 'id: g1\nname: "Ghost"\nenabled: true\nrole: ""\n');

		fs.writeFileSync(
			path.join(sb.peersDir, "atlas.json"),
			JSON.stringify({ slug: "atlas", name: "Atlas", pid: child.pid, peer: `agent://${child.pid}`, cwd: sb.root, sessionId: "s-live", updated_at: TS }),
		);
		const deadPid = Number(execFileSync("/bin/sh", ["-c", "true & echo $!; wait"], { encoding: "utf8" }).trim());
		fs.writeFileSync(
			path.join(sb.peersDir, "ghost.json"),
			JSON.stringify({ slug: "ghost", name: "Ghost", pid: deadPid, peer: `agent://${deadPid}`, cwd: sb.root, sessionId: "s-dead", updated_at: TS }),
		);

		const snap = buildSnapshot({ botsDir: sb.botsDir, peersDir: sb.peersDir });
		const afterMs = Date.now();
		const bySlug = new Map(snap.bots.map((b) => [b.slug, b]));

		const atlas = bySlug.get("atlas");
		assert.equal(atlas.role, "chief of staff");
		assert.equal(atlas.presence, "online");
		assert.equal(typeof atlas.onlineSince, "string");
		assert.match(atlas.onlineSince, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
		const startMs = Date.parse(atlas.onlineSince);
		assert.ok(startMs >= beforeMs - 3000 && startMs <= afterMs + 3000, `onlineSince ${atlas.onlineSince} out of range [${beforeMs}, ${afterMs}]`);
		assert.equal(atlas.lastActivity, null);
		assert.deepEqual(atlas.cards, { active: 0, needsYou: 0, waiting: 0 });
		assert.equal(atlas.pendingWakes, 0);

		const scout = bySlug.get("scout");
		assert.equal(scout.role, null);
		assert.equal(scout.presence, "offline");
		assert.equal(scout.onlineSince, null);

		const dormant = bySlug.get("dormant");
		assert.equal(dormant.role, "backup");
		assert.equal(dormant.presence, "disabled");
		assert.equal(dormant.onlineSince, null);

		const ghost = bySlug.get("ghost");
		assert.equal(ghost.role, null);
		assert.equal(ghost.presence, "exited");
		assert.equal(ghost.onlineSince, null);
	} finally {
		child.kill("SIGKILL");
		sb.cleanup();
	}
});

test("L1 bots: lastActivity max across cursors, board_events, board_comments; cards and pendingWakes per bot", () => {
	const sb = makeSandbox();
	try {
		for (const [slug, name, role] of [
			["atlas", "Atlas", "main"],
			["devkit", "Devkit", "triage"],
			["scout", "Scout", "observer"],
			["idle-bot", "Idle", ""],
		]) {
			fs.mkdirSync(path.join(sb.botsDir, slug), { recursive: true });
			fs.writeFileSync(path.join(sb.botsDir, slug, "bot.yaml"), `id: ${slug}\nname: "${name}"\nenabled: true\n${role ? `role: "${role}"\n` : ""}`);
		}

		const dbPath = createBoard(sb.botsDir, { userVersion: 4, kind: true, agentName: true, prRef: true, dismissed: true, needsYou: true, prLive: true });
		const cursorLocalDate = new Date("2026-12-09T14:00:00.000Z");
		const cursorLocalStr = localStamp(cursorLocalDate);

		withDb(dbPath, (db) => {
			// atlas: cursor (local stamp) is newest (14:00Z > event 11:00Z > comment 12:00Z)
			insert(db, "cursors", { bot_slug: "atlas", name: "observed", value: "{}", updated_at: "2026-12-09T09:00:00.000Z" });
			insert(db, "cursors", { bot_slug: "atlas", name: "github", value: "{}", updated_at: cursorLocalStr });
			const c1 = insert(db, "board_cards", card({ title: "a-open", status: "open", owner: "atlas" }));
			const c2 = insert(db, "board_cards", card({ title: "a-work", status: "working", owner: "atlas" }));
			const c3 = insert(db, "board_cards", card({ title: "a-wait", status: "waiting", owner: "atlas" }));
			insert(db, "board_cards", card({ title: "a-need", status: "needs_you", owner: "atlas" }));
			insert(db, "board_cards", card({ title: "a-done", status: "done", owner: "atlas" }));
			insert(db, "board_cards", card({ title: "a-dismissed", status: "dismissed", owner: "atlas" }));
			insert(db, "board_cards", card({ title: "unowned", status: "waiting", owner: null }));

			const evA = insert(db, "board_events", { card_id: c1, kind: "status", actor: "atlas", payload: "{}", created_at: "2026-12-09T11:00:00.000Z" });
			insert(db, "board_comments", { card_id: c1, author: "atlas", body: "hi", mentions: "[]", created_at: "2026-12-09T12:00:00.000Z" });

			// devkit: board_events is newest (15:00Z > cursor 10:00Z > comment 13:00Z)
			insert(db, "cursors", { bot_slug: "devkit", name: "observed", value: "{}", updated_at: "2026-12-09T10:00:00.000Z" });
			const c4 = insert(db, "board_cards", card({ title: "t-wait-1", status: "waiting", owner: "devkit" }));
			insert(db, "board_cards", card({ title: "t-wait-2", status: "waiting", owner: "devkit" }));
			const evT = insert(db, "board_events", { card_id: c4, kind: "status", actor: "devkit", payload: "{}", created_at: "2026-12-09T15:00:00.000Z" });
			insert(db, "board_comments", { card_id: c4, author: "devkit", body: "working", mentions: "[]", created_at: "2026-12-09T13:00:00.000Z" });

			// scout: board_comments is newest (16:00Z > cursor 10:00Z > event 14:30Z)
			insert(db, "cursors", { bot_slug: "scout", name: "observed", value: "{}", updated_at: "2026-12-09T10:00:00.000Z" });
			const evS = insert(db, "board_events", { card_id: c2, kind: "status", actor: "scout", payload: "{}", created_at: "2026-12-09T14:30:00.000Z" });
			insert(db, "board_comments", { card_id: c2, author: "scout", body: "done", mentions: "[]", created_at: "2026-12-09T16:00:00.000Z" });

			// pending wakes: 2 undelivered for atlas (+1 delivered ignored), 1 undelivered for devkit
			insert(db, "board_wakes", { event_id: evA, target_bot: "atlas", card_id: c1, created_at: TS, delivered_at: null });
			insert(db, "board_wakes", { event_id: evT, target_bot: "atlas", card_id: c4, created_at: TS, delivered_at: null });
			insert(db, "board_wakes", { event_id: evS, target_bot: "atlas", card_id: c2, created_at: TS, delivered_at: TS });
			insert(db, "board_wakes", { event_id: evA, target_bot: "devkit", card_id: c1, created_at: TS, delivered_at: null });
			insert(db, "board_wakes", { event_id: evS, target_bot: "scout", card_id: c3, created_at: TS, delivered_at: TS });
		});

		const snap = snapshotOf(sb.botsDir);
		const bySlug = new Map(snap.bots.map((b) => [b.slug, b]));

		assert.equal(snap.counts.needs_you, 1);
		assert.equal(bySlug.get("atlas").lastActivity, cursorLocalDate.toISOString());
		assert.deepEqual(bySlug.get("atlas").cards, { active: 4, needsYou: 1, waiting: 1 });
		assert.equal(bySlug.get("atlas").pendingWakes, 2);

		assert.equal(bySlug.get("devkit").lastActivity, "2026-12-09T15:00:00.000Z");
		assert.deepEqual(bySlug.get("devkit").cards, { active: 2, needsYou: 0, waiting: 2 });
		assert.equal(bySlug.get("devkit").pendingWakes, 1);

		assert.equal(bySlug.get("scout").lastActivity, "2026-12-09T16:00:00.000Z");
		assert.deepEqual(bySlug.get("scout").cards, { active: 0, needsYou: 0, waiting: 0 });
		assert.equal(bySlug.get("scout").pendingWakes, 0);

		assert.equal(bySlug.get("idle-bot").lastActivity, null);
		assert.deepEqual(bySlug.get("idle-bot").cards, { active: 0, needsYou: 0, waiting: 0 });
		assert.equal(bySlug.get("idle-bot").pendingWakes, 0);
	} finally {
		sb.cleanup();
	}
});

test("L1 bots: missing cursors/events/comments/wakes tables default cleanly", () => {
	const sb = makeSandbox();
	try {
		fs.mkdirSync(path.join(sb.botsDir, "atlas"), { recursive: true });
		fs.writeFileSync(path.join(sb.botsDir, "atlas", "bot.yaml"), 'id: a1\nname: "Atlas"\nenabled: true\nrole: "main"\n');
		const dbPath = createBoard(sb.botsDir, {
			userVersion: 2,
			omit: ["cursors", "board_events", "board_comments", "board_wakes"],
		});
		withDb(dbPath, (db) => {
			insert(db, "board_cards", card({ title: "c1", status: "working", owner: "atlas" }));
		});
		const snap = snapshotOf(sb.botsDir);
		const atlas = snap.bots.find((b) => b.slug === "atlas");
		assert.equal(atlas.role, "main");
		assert.equal(atlas.onlineSince, null);
		assert.equal(atlas.lastActivity, null);
		assert.deepEqual(atlas.cards, { active: 1, needsYou: 0, waiting: 0 });
		assert.equal(atlas.pendingWakes, 0);
	} finally {
		sb.cleanup();
	}
});

test("I7: observed idle with error maps to phase word error", () => {
	const sb = makeSandbox();
	try {
		const dbPath = createBoard(sb.botsDir, { userVersion: 4, kind: true, agentName: true, prRef: true, dismissed: true, needsYou: true, prLive: true });
		withDb(dbPath, (db) => {
			insert(db, "agent_watches", agentWatch("atlas", "alpha"));
			insert(db, "agent_watches", agentWatch("atlas", "beta"));
			insert(db, "cursors", {
				bot_slug: "atlas",
				name: "observed",
				value: JSON.stringify({
					watches: {
						alpha: { phase: "idle", error: "provider 500", at: 1765267200000, by: "event" },
						beta: { phase: "idle", at: 1765267200000, by: "event" },
					},
				}),
				updated_at: TS,
			});
			insert(db, "board_cards", card({ title: "errored", status: "needs_you", agent_name: "alpha" }));
			insert(db, "board_cards", card({ title: "ok", status: "open", agent_name: "beta" }));
		});
		const snap = snapshotOf(sb.botsDir);
		assert.equal(snap.cards.find((c) => c.title === "errored").agent.phase, "error");
		assert.equal(snap.monitors.agents.find((a) => a.name === "alpha").phase, "error");
		assert.equal(snap.cards.find((c) => c.title === "ok").agent.phase, "idle");
	} finally {
		sb.cleanup();
	}
});
