/**
 * U1, U2, U3, U4 (I1): schema v3 migration, v2 preservation without rebuild, v2-column compatibility, and source_key uniqueness.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/state-migrate-v3.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { MIGRATE_V2, MIGRATE_V3, SCHEMA_V1, SCHEMA_VERSION, openState, stateDbPath } = await jiti.import("../state/db.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");

const CARD_V2 = [
	"id", "title", "status", "owner", "watchers", "links", "summary",
	"created_by", "created_at", "updated_at", "kind", "agent_name", "pr_ref",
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

function rows(db, sql, ...params) {
	return db.prepare(sql).all(...params).map((r) => ({ ...r }));
}

function dumpV2(db) {
	return {
		cards: rows(db, `SELECT ${CARD_V2.join(", ")} FROM board_cards ORDER BY id`),
		comments: rows(db, `SELECT ${COMMENT_COLS.join(", ")} FROM board_comments ORDER BY id`),
		events: rows(db, `SELECT ${EVENT_COLS.join(", ")} FROM board_events ORDER BY id`),
		wakes: rows(db, `SELECT ${WAKE_COLS.join(", ")} FROM board_wakes ORDER BY id`),
	};
}

/** Build a v2 state database directly using SCHEMA_V1 + MIGRATE_V2 and user_version 2. */
function buildV2(root) {
	mkdirSync(root, { recursive: true });
	const db = openSqlite(stateDbPath(root));
	db.exec("PRAGMA foreign_keys=OFF");
	db.exec(SCHEMA_V1);
	db.exec(MIGRATE_V2);
	db.exec("PRAGMA user_version = 2");
	db.exec("PRAGMA foreign_keys=ON");
	db.exec(`
		INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref) VALUES
			(2, 'v2 open', 'open', 'alfred', '["engai"]', '["PR-1"]', 'notes', 'trace-dev', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z', 'review', NULL, 'o/r#1'),
			(5, 'v2 dismissed', 'dismissed', NULL, '[]', '[]', '', 'alfred', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z', 'work', 'a1', NULL);
		UPDATE sqlite_sequence SET seq = 30 WHERE name = 'board_cards';
		INSERT INTO board_comments (id, card_id, author, body, mentions, created_at) VALUES
			(1, 2, 'engai', 'comment on 2', '[]', '2026-01-02T01:00:00.000Z'),
			(3, 5, 'alfred', 'comment on 5', '[]', '2026-01-03T01:00:00.000Z');
		INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES
			(1, 2, 'created', 'trace-dev', NULL, '{"owner":"alfred"}', '2026-01-01T00:00:00.000Z');
		INSERT INTO board_wakes (id, event_id, target_bot, card_id, created_at, delivered_at) VALUES
			(1, 1, 'alfred', 2, '2026-01-01T00:00:00.000Z', NULL);
	`);
	const tableSql = db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'board_cards'").get().sql;
	const before = dumpV2(db);
	const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_cards'").get().seq);
	strictEqual(seq, 30);
	db.close();
	return { before, tableSql, seq };
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-migrate-v3-"));
try {
	await check("U1: fresh root migrates to user_version 4 with source_key, source_event_key, and board_cards_source_key index", () => {
		strictEqual(SCHEMA_VERSION, 4);
		ok(typeof MIGRATE_V3 === "string" && MIGRATE_V3.includes("board_cards_source_key"));
		const root = join(tmp, "u1");
		const db = openState(root, { write: true });
		ok(db, "openState returned nothing");
		try {
			strictEqual(Number(db.prepare("PRAGMA user_version").get().user_version), SCHEMA_VERSION);
			strictEqual(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1);
			const cols = rows(db, "PRAGMA table_info(board_cards)").map((c) => c.name);
			ok(cols.includes("source_key"), `missing source_key in ${cols}`);
			ok(cols.includes("source_event_key"), `missing source_event_key in ${cols}`);
			const idx = db
				.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'index' AND name = 'board_cards_source_key'")
				.get();
			ok(idx, "missing board_cards_source_key index");
			ok(idx.sql.includes("UNIQUE") && idx.sql.includes("WHERE source_key IS NOT NULL"), idx.sql);
		} finally {
			db.close();
		}
	});

	await check("U2: v2 file migrates to v3 without table rebuild and reaches v4 preserving cards, comments, sqlite_sequence", () => {
		// Verify the v3 migration step itself adds columns via ALTER TABLE without rebuilding board_cards.
		const v3Root = join(tmp, "u2-v3-step");
		const { tableSql: v2SqlBefore } = buildV2(v3Root);
		const v3Db = openSqlite(stateDbPath(v3Root));
		try {
			v3Db.exec(MIGRATE_V3);
			v3Db.exec("PRAGMA user_version = 3");
			const v3Sql = v3Db.prepare("SELECT sql FROM sqlite_schema WHERE type = 'table' AND name = 'board_cards'").get().sql;
			const v2Body = v2SqlBefore.slice(0, v2SqlBefore.lastIndexOf(")"));
			ok(v3Sql.startsWith(v2Body), `v3 step rebuilt board_cards instead of ALTER TABLE ADD COLUMN:\nbefore:\n${v2SqlBefore}\nafter:\n${v3Sql}`);
			ok(v3Sql.includes("source_key TEXT") && v3Sql.includes("source_event_key TEXT"), v3Sql);
		} finally {
			v3Db.close();
		}

		const root = join(tmp, "u2");
		const { before, seq } = buildV2(root);
		const db = openState(root, { write: true });
		ok(db, "openState returned nothing");
		try {
			strictEqual(Number(db.prepare("PRAGMA user_version").get().user_version), SCHEMA_VERSION);
			strictEqual(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1);
			deepStrictEqual(dumpV2(db), before);
			deepStrictEqual(
				rows(db, "SELECT id, source_key, source_event_key FROM board_cards ORDER BY id"),
				[
					{ id: 2, source_key: null, source_event_key: null },
					{ id: 5, source_key: null, source_event_key: null },
				],
			);
			strictEqual(Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_cards'").get().seq), seq);
			const next = db
				.prepare("INSERT INTO board_cards (title, created_by, created_at, updated_at) VALUES ('after', 'alfred', 't', 't')")
				.run();
			strictEqual(Number(next.lastInsertRowid), seq + 1);
		} finally {
			db.close();
		}

		// Reopen is idempotent.
		const again = openState(root, { write: true });
		try {
			strictEqual(Number(again.prepare("PRAGMA user_version").get().user_version), SCHEMA_VERSION);
			strictEqual(again.prepare("SELECT COUNT(*) AS n FROM board_cards").get().n, 3);
		} finally {
			again.close();
		}
	});

	await check("U3: v2-column INSERT, UPDATE, and SELECT against a v3 file succeed and leave keys NULL", () => {
		const root = join(tmp, "u3");
		const db = openState(root, { write: true });
		try {
			const res = db
				.prepare(
					"INSERT INTO board_cards (title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
				)
				.run("manual v2", "open", "alfred", "[]", "[]", "s", "alfred", "t1", "t1", "work", null, null);
			const id = Number(res.lastInsertRowid);
			db.prepare("UPDATE board_cards SET status = ?, summary = ?, updated_at = ? WHERE id = ?").run("working", "s2", "t2", id);
			const v2Row = db
				.prepare(`SELECT ${CARD_V2.join(", ")} FROM board_cards WHERE id = ?`)
				.get(id);
			strictEqual(v2Row.title, "manual v2");
			strictEqual(v2Row.status, "working");
			strictEqual(v2Row.summary, "s2");
			const full = db.prepare("SELECT source_key, source_event_key FROM board_cards WHERE id = ?").get(id);
			strictEqual(full.source_key, null);
			strictEqual(full.source_event_key, null);
		} finally {
			db.close();
		}
	});

	await check("U4: partial unique index allows multiple NULL source_keys and rejects duplicate non-NULL source_key", () => {
		const root = join(tmp, "u4");
		const db = openState(root, { write: true });
		try {
			const insert = db.prepare(
				"INSERT INTO board_cards (title, created_by, created_at, updated_at, source_key, source_event_key) VALUES (?, 'alfred', 't', 't', ?, ?)",
			);
			insert.run("manual 1", null, null);
			insert.run("manual 2", null, null);
			insert.run("auto 1", "inbox-row:alfred:1", "inbox-row:alfred:1");
			throws(
				() => insert.run("auto dup", "inbox-row:alfred:1", "inbox-row:alfred:1"),
				/UNIQUE/i,
			);
			strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_cards").get().n, 3);
		} finally {
			db.close();
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
