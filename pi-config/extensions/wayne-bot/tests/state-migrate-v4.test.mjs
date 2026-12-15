/**
 * U1, U2, U3 (I1): schema v4 migration, pre-added wake column compatibility, and disarm trigger.
 *
 *   WAYNE_BOTS_DIR=$(mktemp -d) node tests/state-migrate-v4.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { MIGRATE_V2, MIGRATE_V3, MIGRATE_V4, SCHEMA_V1, SCHEMA_VERSION, openState, stateDbPath } = await jiti.import("../state/db.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");

const CARD_V3 = [
	"id", "title", "status", "owner", "watchers", "links", "summary",
	"created_by", "created_at", "updated_at", "kind", "agent_name", "pr_ref",
	"source_key", "source_event_key",
];
const COMMENT_COLS = ["id", "card_id", "author", "body", "mentions", "created_at"];
const EVENT_COLS = ["id", "card_id", "kind", "actor", "comment_id", "payload", "created_at"];
const WAKE_COLS = ["id", "event_id", "target_bot", "card_id", "created_at", "delivered_at"];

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

function row(db, sql, ...params) {
	return { ...db.prepare(sql).get(...params) };
}

function rows(db, sql, ...params) {
	return db.prepare(sql).all(...params).map((r) => ({ ...r }));
}

function dumpV3(db) {
	return {
		cards: rows(db, `SELECT ${CARD_V3.join(", ")} FROM board_cards ORDER BY id`),
		comments: rows(db, `SELECT ${COMMENT_COLS.join(", ")} FROM board_comments ORDER BY id`),
		events: rows(db, `SELECT ${EVENT_COLS.join(", ")} FROM board_events ORDER BY id`),
		wakes: rows(db, `SELECT ${WAKE_COLS.join(", ")} FROM board_wakes ORDER BY id`),
		seq: rows(db, "SELECT name, seq FROM sqlite_sequence ORDER BY name"),
	};
}

/** Build a v3 state database directly using SCHEMA_V1 + MIGRATE_V2 + MIGRATE_V3 and user_version 3. */
function buildV3(root, extraSql = "") {
	mkdirSync(root, { recursive: true });
	const db = openSqlite(stateDbPath(root));
	db.exec("PRAGMA foreign_keys=OFF");
	db.exec(SCHEMA_V1);
	db.exec(MIGRATE_V2);
	db.exec(MIGRATE_V3);
	if (extraSql) db.exec(extraSql);
	db.exec("PRAGMA user_version = 3");
	db.exec("PRAGMA foreign_keys=ON");
	db.exec(`
		INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key) VALUES
			(2, 'v3 open', 'open', 'alfred', '["engai"]', '["PR-1"]', 'notes', 'trace-dev', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'review', NULL, 'o/r#1', 'pr:o/r#1', 'critical@h1'),
			(4, 'v3 working', 'working', 'engai', '[]', '[]', '', 'alfred', '2026-01-02T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'work', 'a1', NULL, 'agent:engai:a1', 'e1'),
			(6, 'v3 waiting', 'waiting', 'alfred', '["trace-dev"]', '[]', 'wait', 'alfred', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 'decision', NULL, NULL, 'inbox-row:alfred:6', 'inbox-row:alfred:6'),
			(8, 'v3 done', 'done', 'alfred', '[]', '[]', 'done', 'alfred', '2026-01-04T00:00:00.000Z', '2026-01-04T00:00:00.000Z', 'routine', NULL, NULL, NULL, NULL),
			(11, 'v3 dismissed', 'dismissed', NULL, '[]', '[]', '', 'alfred', '2026-01-05T00:00:00.000Z', '2026-01-05T00:00:00.000Z', 'alert', NULL, NULL, 'inbox-row:alfred:11', 'inbox-row:alfred:11');
		UPDATE sqlite_sequence SET seq = 30 WHERE name = 'board_cards';
		INSERT INTO board_comments (id, card_id, author, body, mentions, created_at) VALUES
			(1, 2, 'engai', 'comment on 2', '["alfred"]', '2026-01-02T01:00:00.000Z'),
			(3, 11, 'alfred', 'comment on 11', '[]', '2026-01-05T01:00:00.000Z');
		INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES
			(1, 2, 'created', 'trace-dev', NULL, '{"owner":"alfred"}', '2026-01-01T00:00:00.000Z'),
			(2, 4, 'comment', 'engai', 1, '{}', '2026-01-02T01:00:00.000Z');
		INSERT INTO board_wakes (id, event_id, target_bot, card_id, created_at, delivered_at) VALUES
			(1, 1, 'alfred', 2, '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z'),
			(2, 2, 'engai', 4, '2026-01-02T01:00:00.000Z', NULL);
	`);
	const tableSql = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'board_cards'").get().sql;
	const before = dumpV3(db);
	const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_cards'").get().seq);
	strictEqual(seq, 30);
	db.close();
	return { before, tableSql, seq };
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-migrate-v4-"));
try {
	await check("U1 (fresh): fresh root migrates to user_version 4 with wake columns, board_cards_wake_due, board_cards_wake_disarm, and board_cards_wake_settle", () => {
		strictEqual(SCHEMA_VERSION, 4);
		ok(
			typeof MIGRATE_V4 === "string" &&
				MIGRATE_V4.includes("board_cards_wake_due") &&
				MIGRATE_V4.includes("board_cards_wake_disarm") &&
				MIGRATE_V4.includes("board_cards_wake_settle"),
		);
		const root = join(tmp, "u1-fresh");
		const db = openState(root, { write: true });
		ok(db, "openState returned nothing");
		try {
			strictEqual(Number(db.prepare("PRAGMA user_version").get().user_version), 4);
			strictEqual(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1);
			const cols = rows(db, "PRAGMA table_info(board_cards)").map((c) => c.name);
			for (const col of ["wake_at", "wake_cron", "wake_note"]) {
				ok(cols.includes(col), `missing ${col} in ${cols}`);
			}
			const idx = db
				.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'index' AND name = 'board_cards_wake_due'")
				.get();
			ok(idx, "missing board_cards_wake_due index");
			ok(idx.sql.includes("WHERE wake_at IS NOT NULL"), idx.sql);
			const trig = db
				.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name = 'board_cards_wake_disarm'")
				.get();
			ok(trig, "missing board_cards_wake_disarm trigger");
			ok(trig.sql.includes("AFTER UPDATE OF status ON board_cards"), trig.sql);
			const settle = db
				.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'trigger' AND name = 'board_cards_wake_settle'")
				.get();
			ok(settle, "missing board_cards_wake_settle trigger");
			ok(settle.sql.includes("AFTER UPDATE OF status ON board_cards"), settle.sql);
		} finally {
			db.close();
		}
	});

	await check("U1 (S1): v3 fixture in every status with comments, events, delivered/pending wakes migrates losslessly to v4", () => {
		const root = join(tmp, "u1-s1");
		const { before, tableSql, seq } = buildV3(root);
		const db = openState(root, { write: true });
		ok(db, "openState returned nothing");
		try {
			strictEqual(Number(db.prepare("PRAGMA user_version").get().user_version), 4);
			strictEqual(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1);
			deepStrictEqual(dumpV3(db), before);
			deepStrictEqual(
				rows(db, "SELECT id, wake_at, wake_cron, wake_note FROM board_cards ORDER BY id"),
				[
					{ id: 2, wake_at: null, wake_cron: null, wake_note: null },
					{ id: 4, wake_at: null, wake_cron: null, wake_note: null },
					{ id: 6, wake_at: null, wake_cron: null, wake_note: null },
					{ id: 8, wake_at: null, wake_cron: null, wake_note: null },
					{ id: 11, wake_at: null, wake_cron: null, wake_note: null },
				],
			);
			strictEqual(Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_cards'").get().seq), seq);
			ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'board_cards_wake_due'").get());
			ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'board_cards_wake_disarm'").get());
			ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'board_cards_wake_settle'").get());

			// No table rebuild: SQLite ALTER TABLE ADD COLUMN appends columns to the v3 table SQL.
			const newSql = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'board_cards'").get().sql;
			const v3Body = tableSql.slice(0, tableSql.lastIndexOf(")"));
			ok(newSql.startsWith(v3Body), `board_cards was rebuilt:\nbefore:\n${tableSql}\nafter:\n${newSql}`);
			for (const col of ["wake_at TEXT", "wake_cron TEXT", "wake_note TEXT"]) {
				ok(newSql.includes(col), `missing ${col} in:\n${newSql}`);
			}
		} finally {
			db.close();
		}

		// Idempotent reopen.
		const again = openState(root, { write: true });
		try {
			strictEqual(Number(again.prepare("PRAGMA user_version").get().user_version), 4);
			deepStrictEqual(dumpV3(again), before);
		} finally {
			again.close();
		}
	});

	await check("U2 (S2): v3 file whose board_cards already has the three wake columns migrates without error and preserves values", () => {
		const root = join(tmp, "u2-s2-all");
		buildV3(
			root,
			`
			ALTER TABLE board_cards ADD COLUMN wake_at TEXT;
			ALTER TABLE board_cards ADD COLUMN wake_cron TEXT;
			ALTER TABLE board_cards ADD COLUMN wake_note TEXT;
			`,
		);
		const pre = openSqlite(stateDbPath(root));
		pre.prepare("UPDATE board_cards SET wake_at = ?, wake_cron = ?, wake_note = ? WHERE id = 2").run(
			"2026-02-01T00:00:00.000Z",
			"0 9 * * *",
			"check morning",
		);
		const beforeCols = rows(pre, "PRAGMA table_info(board_cards)");
		const beforeWakes = rows(pre, "SELECT id, wake_at, wake_cron, wake_note FROM board_cards ORDER BY id");
		pre.close();

		const db = openState(root, { write: true });
		ok(db, "openState returned nothing");
		try {
			strictEqual(Number(db.prepare("PRAGMA user_version").get().user_version), 4);
			deepStrictEqual(rows(db, "PRAGMA table_info(board_cards)"), beforeCols);
			deepStrictEqual(rows(db, "SELECT id, wake_at, wake_cron, wake_note FROM board_cards ORDER BY id"), beforeWakes);
			ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'board_cards_wake_due'").get());
			ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'board_cards_wake_disarm'").get());
			ok(db.prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' AND name = 'board_cards_wake_settle'").get());
		} finally {
			db.close();
		}

		// Also verify partial pre-existing wake columns (only wake_at already present).
		const partialRoot = join(tmp, "u2-s2-partial");
		buildV3(partialRoot, "ALTER TABLE board_cards ADD COLUMN wake_at TEXT;");
		const partialDb = openState(partialRoot, { write: true });
		try {
			strictEqual(Number(partialDb.prepare("PRAGMA user_version").get().user_version), 4);
			const cols = rows(partialDb, "PRAGMA table_info(board_cards)").map((c) => c.name);
			for (const col of ["wake_at", "wake_cron", "wake_note"]) {
				ok(cols.includes(col), `missing ${col} in ${cols}`);
			}
		} finally {
			partialDb.close();
		}
	});

	await check("U3 (S9 raw half): board_cards_wake_disarm clears wake on done/dismissed, keeps NULL on reopen, preserves wake on waiting/working", () => {
		const root = join(tmp, "u3-s9");
		const db = openState(root, { write: true });
		ok(db, "openState returned nothing");
		try {
			const insert = db.prepare(
				"INSERT INTO board_cards (title, status, created_by, created_at, updated_at, wake_at, wake_cron, wake_note) VALUES (?, ?, 'alfred', 't', 't', ?, ?, ?)",
			);
			const idDone = Number(insert.run("to done", "open", "2026-02-01T00:00:00.000Z", "0 9 * * *", "n1").lastInsertRowid);
			const idDismissed = Number(insert.run("to dismissed", "working", "2026-02-02T00:00:00.000Z", null, "n2").lastInsertRowid);
			const idWait = Number(insert.run("to waiting", "open", "2026-02-03T00:00:00.000Z", "*/15 * * * *", "n3").lastInsertRowid);

			db.prepare("UPDATE board_cards SET status = 'done' WHERE id = ?").run(idDone);
			deepStrictEqual(
				row(db, "SELECT status, wake_at, wake_cron, wake_note FROM board_cards WHERE id = ?", idDone),
				{ status: "done", wake_at: null, wake_cron: null, wake_note: null },
			);

			db.prepare("UPDATE board_cards SET status = 'dismissed' WHERE id = ?").run(idDismissed);
			deepStrictEqual(
				row(db, "SELECT status, wake_at, wake_cron, wake_note FROM board_cards WHERE id = ?", idDismissed),
				{ status: "dismissed", wake_at: null, wake_cron: null, wake_note: null },
			);

			// Reopening afterwards keeps wake columns NULL.
			db.prepare("UPDATE board_cards SET status = 'open' WHERE id = ?").run(idDone);
			deepStrictEqual(
				row(db, "SELECT status, wake_at, wake_cron, wake_note FROM board_cards WHERE id = ?", idDone),
				{ status: "open", wake_at: null, wake_cron: null, wake_note: null },
			);

			// Updating status to waiting keeps the wake intact.
			db.prepare("UPDATE board_cards SET status = 'waiting' WHERE id = ?").run(idWait);
			deepStrictEqual(
				row(db, "SELECT status, wake_at, wake_cron, wake_note FROM board_cards WHERE id = ?", idWait),
				{ status: "waiting", wake_at: "2026-02-03T00:00:00.000Z", wake_cron: "*/15 * * * *", wake_note: "n3" },
			);

			// Updating status to working also keeps the wake intact.
			db.prepare("UPDATE board_cards SET status = 'working' WHERE id = ?").run(idWait);
			deepStrictEqual(
				row(db, "SELECT status, wake_at, wake_cron, wake_note FROM board_cards WHERE id = ?", idWait),
				{ status: "working", wake_at: "2026-02-03T00:00:00.000Z", wake_cron: "*/15 * * * *", wake_note: "n3" },
			);
		} finally {
			db.close();
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
