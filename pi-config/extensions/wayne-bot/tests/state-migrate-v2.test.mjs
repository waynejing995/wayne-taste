/**
 * U1, U2 (I1): v1 → v2 is lossless and idempotent, and a newer file is never downgraded.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) unshare -rn node tests/state-migrate-v2.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { SCHEMA_V1, SCHEMA_VERSION, StateError, openState, stateDbPath } = await jiti.import("../state/db.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");

const CARD_V1 = ["id", "title", "status", "owner", "watchers", "links", "summary", "created_by", "created_at", "updated_at"];
const COMMENT_COLS = ["id", "card_id", "author", "body", "mentions", "created_at"];
const EVENT_COLS = ["id", "card_id", "kind", "actor", "comment_id", "payload", "created_at"];
const WAKE_COLS = ["id", "event_id", "target_bot", "card_id", "created_at", "delivered_at"];
const PR_V1 = ["bot_slug", "repo", "number", "owner", "note", "added_at", "closed_at", "close_reason"];
const PR_V2 = [...PR_V1, "pr_state", "ci_state", "review_verdict", "head_sha", "synced_at"];
const KINDS = ["work", "decision", "alert", "review", "routine"];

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

function schemaSql(db) {
	return rows(db, "SELECT type, name, sql FROM sqlite_schema WHERE sql IS NOT NULL ORDER BY type, name").map((r) => `${r.type}:${r.name}:${r.sql}`);
}

function dump(db) {
	return {
		cards: rows(db, `SELECT ${CARD_V1.join(", ")} FROM board_cards ORDER BY id`),
		comments: rows(db, `SELECT ${COMMENT_COLS.join(", ")} FROM board_comments ORDER BY id`),
		events: rows(db, `SELECT ${EVENT_COLS.join(", ")} FROM board_events ORDER BY id`),
		wakes: rows(db, `SELECT ${WAKE_COLS.join(", ")} FROM board_wakes ORDER BY id`),
		prs: rows(db, `SELECT ${PR_V1.join(", ")} FROM pr_watches ORDER BY bot_slug, repo, number`),
	};
}

/** A v1 file built by hand: SCHEMA_V1 plus user_version 1, with a gap in card ids and a sequence above the max id. */
function buildV1(root) {
	mkdirSync(root, { recursive: true });
	const db = openSqlite(stateDbPath(root));
	db.exec("PRAGMA foreign_keys=ON");
	db.exec(SCHEMA_V1);
	db.exec("PRAGMA user_version = 1");
	db.exec(`
		INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES
			(1, 'first', 'open', 'alfred', '["engai"]', '["JIRA-1"]', 'keep', 'trace-dev', '2026-01-01T00:00:00.000Z', '2026-01-02T00:00:00.000Z'),
			(4, 'gap', 'working', NULL, '[]', '[]', '', 'alfred', '2026-01-03T00:00:00.000Z', '2026-01-03T00:00:00.000Z'),
			(7, 'last', 'done', 'wayne', '["alfred","engai"]', '["PR-9"]', 'shipped', 'wayne', '2026-01-04T00:00:00.000Z', '2026-01-05T00:00:00.000Z');
		UPDATE sqlite_sequence SET seq = 40 WHERE name = 'board_cards';
		INSERT INTO board_comments (id, card_id, author, body, mentions, created_at) VALUES
			(1, 1, 'engai', 'seen', '[]', '2026-01-02T01:00:00.000Z'),
			(2, 7, 'alfred', 'shipped @wayne', '["wayne"]', '2026-01-05T01:00:00.000Z');
		INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES
			(1, 1, 'created', 'trace-dev', NULL, '{"owner":"alfred"}', '2026-01-01T00:00:00.000Z'),
			(2, 7, 'commented', 'alfred', 2, '{}', '2026-01-05T01:00:00.000Z');
		INSERT INTO board_wakes (id, event_id, target_bot, card_id, created_at, delivered_at) VALUES
			(1, 1, 'alfred', 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:01:00.000Z'),
			(2, 2, 'wayne', 7, '2026-01-05T01:00:00.000Z', NULL);
		INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, closed_at, close_reason) VALUES
			('alfred', 'o/r', 9, 'wayne', 'watch', '2026-01-01T00:00:00.000Z', NULL, NULL),
			('wayne', 'o/r', 3, 'alfred', 'closed', '2026-01-02T00:00:00.000Z', '2026-01-06T00:00:00.000Z', 'merged');
	`);
	const before = dump(db);
	const seq = Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_cards'").get().seq);
	strictEqual(seq, 40);
	db.close();
	return before;
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-migrate-v2-"));
try {
	await check("U1: a v1 file migrates losslessly; new columns default; checks and the sequence survive", () => {
		const root = join(tmp, "u1");
		const before = buildV1(root);
		const db = openState(root, { write: true });
		ok(db, "openState returned nothing");
		try {
			strictEqual(Number(db.prepare("PRAGMA user_version").get().user_version), SCHEMA_VERSION);
			strictEqual(Number(db.prepare("PRAGMA foreign_keys").get().foreign_keys), 1, "foreign_keys is not ON");
			deepStrictEqual(dump(db), before);
			deepStrictEqual(
				rows(db, "SELECT id, kind, agent_name, pr_ref FROM board_cards ORDER BY id"),
				[
					{ id: 1, kind: "work", agent_name: null, pr_ref: null },
					{ id: 4, kind: "work", agent_name: null, pr_ref: null },
					{ id: 7, kind: "work", agent_name: null, pr_ref: null },
				],
			);
			deepStrictEqual(
				rows(db, `SELECT ${PR_V2.map((c) => c).join(", ")} FROM pr_watches ORDER BY bot_slug, repo, number`).map((r) => ({
					pr_state: r.pr_state,
					ci_state: r.ci_state,
					review_verdict: r.review_verdict,
					head_sha: r.head_sha,
					synced_at: r.synced_at,
				})),
				[
					{ pr_state: null, ci_state: null, review_verdict: null, head_sha: null, synced_at: null },
					{ pr_state: null, ci_state: null, review_verdict: null, head_sha: null, synced_at: null },
				],
			);
			deepStrictEqual(rows(db, "PRAGMA foreign_key_check"), []);
			const childSql = rows(db, "SELECT sql FROM sqlite_schema WHERE name IN ('board_comments', 'board_events', 'board_wakes') ORDER BY name").map((r) => r.sql);
			ok(childSql.every((sql) => sql.includes("REFERENCES board_cards(id)")), childSql.join("\n"));
			throws(() => db.exec("UPDATE board_comments SET body = 'x'"), /comments are append-only/);
			throws(() => db.exec("DELETE FROM board_comments"), /comments are append-only/);
			const inserted = db
				.prepare("INSERT INTO board_cards (title, created_by, created_at, updated_at) VALUES ('next', 'alfred', 't', 't')")
				.run();
			strictEqual(Number(inserted.lastInsertRowid), 41);
			db.prepare("INSERT INTO board_cards (title, status, created_by, created_at, updated_at) VALUES ('gone', 'dismissed', 'alfred', 't', 't')").run();
			for (const kind of KINDS) {
				db.prepare("INSERT INTO board_cards (title, kind, created_by, created_at, updated_at) VALUES (?, ?, 'alfred', 't', 't')").run(kind, kind);
			}
			throws(() => db.prepare("INSERT INTO board_cards (title, kind, created_by, created_at, updated_at) VALUES ('x', 'nope', 'a', 't', 't')").run(), /CHECK/i);
			throws(() => db.prepare("INSERT INTO board_cards (title, status, created_by, created_at, updated_at) VALUES ('x', 'blocked', 'a', 't', 't')").run(), /CHECK/i);
		} finally {
			db.close();
		}
	});

	await check("U1: a board_cards foreign-key violation rolls the whole migration back", () => {
		const root = join(tmp, "fk-rollback");
		buildV1(root);
		const hand = openSqlite(stateDbPath(root));
		hand.exec("PRAGMA foreign_keys=OFF");
		hand.exec("INSERT INTO board_comments (id, card_id, author, body, mentions, created_at) VALUES (9, 99, 'engai', 'orphan', '[]', '2026-01-06T00:00:00.000Z')");
		const beforeCards = hand.prepare("SELECT sql FROM sqlite_schema WHERE name = 'board_cards'").get().sql;
		const before = dump(hand);
		hand.close();
		ok(!beforeCards.includes("kind"), beforeCards);
		throws(() => openState(root, { write: true }), (e) => e instanceof StateError && e.message.startsWith("foreign_key_check:"));
		const read = openState(root, { write: false });
		ok(read, "reopen returned nothing");
		try {
			strictEqual(Number(read.prepare("PRAGMA user_version").get().user_version), 1);
			const cardSql = read.prepare("SELECT sql FROM sqlite_schema WHERE name = 'board_cards'").get().sql;
			ok(!cardSql.includes("kind"), cardSql);
			deepStrictEqual(dump(read), before);
			const prSql = read.prepare("SELECT sql FROM sqlite_schema WHERE name = 'pr_watches'").get().sql;
			for (const col of ["pr_state", "ci_state", "review_verdict", "head_sha", "synced_at"]) ok(!prSql.includes(col), prSql);
		} finally {
			read.close();
		}
	});

	await check("U1: an empty v1 board keeps a null sequence and its child foreign keys", () => {
		const root = join(tmp, "empty");
		mkdirSync(root, { recursive: true });
		const hand = openSqlite(stateDbPath(root));
		hand.exec(SCHEMA_V1);
		hand.exec("PRAGMA user_version = 1");
		hand.close();
		const db = openState(root, { write: true });
		try {
			strictEqual(Number(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_cards'").get().seq), 0);
			strictEqual(db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_cards_v2'").get(), undefined);
			const inserted = db.prepare("INSERT INTO board_cards (title, created_by, created_at, updated_at) VALUES ('first', 'alfred', 't', 't')").run();
			strictEqual(Number(inserted.lastInsertRowid), 1);
			const fks = rows(db, "SELECT `table`, `from`, `to` FROM pragma_foreign_key_list('board_comments') UNION ALL SELECT `table`, `from`, `to` FROM pragma_foreign_key_list('board_events') UNION ALL SELECT `table`, `from`, `to` FROM pragma_foreign_key_list('board_wakes')");
			ok(fks.some((fk) => fk.table === "board_cards" && fk.from === "card_id" && fk.to === "id"), JSON.stringify(fks));
		} finally {
			db.close();
		}
	});

	await check("U2: reopening migrated db is idempotent; a v1 insert gets kind work; a fresh file is SCHEMA_VERSION; version 9 is left alone", () => {
		const root = join(tmp, "u2");
		buildV1(root);
		const first = openState(root, { write: true });
		const schema = schemaSql(first);
		const data = dump(first);
		first.close();

		const second = openState(root, { write: true });
		try {
			strictEqual(Number(second.prepare("PRAGMA user_version").get().user_version), SCHEMA_VERSION);
			deepStrictEqual(schemaSql(second), schema);
			deepStrictEqual(dump(second), data);
			second
				.prepare("INSERT INTO board_cards (title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES ('legacy', 'open', NULL, '[]', '[]', '', 'alfred', 't', 't')")
				.run();
			strictEqual(second.prepare("SELECT kind FROM board_cards WHERE title = 'legacy'").get().kind, "work");
		} finally {
			second.close();
		}

		const fresh = join(tmp, "fresh");
		const created = openState(fresh, { write: true });
		try {
			strictEqual(Number(created.prepare("PRAGMA user_version").get().user_version), SCHEMA_VERSION);
			const cardSql = created.prepare("SELECT sql FROM sqlite_schema WHERE name = 'board_cards'").get().sql;
			ok(cardSql.includes("kind"), cardSql);
			ok(cardSql.includes("'dismissed'"), cardSql);
			deepStrictEqual(rows(created, "SELECT id FROM board_cards"), []);
		} finally {
			created.close();
		}

		const newer = join(tmp, "newer");
		mkdirSync(newer, { recursive: true });
		const hand = openSqlite(stateDbPath(newer));
		hand.exec(SCHEMA_V1);
		hand.exec("PRAGMA user_version = 9");
		hand.exec("INSERT INTO board_cards (title, created_by, created_at, updated_at) VALUES ('untouched', 'alfred', 't', 't')");
		const beforeSql = schemaSql(hand);
		const beforeRows = dump(hand);
		hand.close();
		const read = openState(newer, { write: false });
		try {
			strictEqual(Number(read.prepare("PRAGMA user_version").get().user_version), 9);
			deepStrictEqual(schemaSql(read), beforeSql);
			deepStrictEqual(dump(read), beforeRows);
			ok(!read.prepare("SELECT sql FROM sqlite_schema WHERE name = 'board_cards'").get().sql.includes("kind"));
		} finally {
			read.close();
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
