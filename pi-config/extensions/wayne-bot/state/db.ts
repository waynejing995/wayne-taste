/**
 * The bot state database, `<root>/wayne-bot.sqlite`: every bot's inbox, then-actions, cursors, watches, schedule run
 * state, hints and the board, partitioned by `bot_slug` except the board, which belongs to everyone.
 *
 * This module owns the file, the pragmas, the v1 schema and the transaction helpers. Connections are opened per
 * operation and closed after it, so no process holds a snapshot. Driver errors surface as StateError with the
 * driver's message; callers re-map them to their own error class.
 */
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { botsRoot } from "../bots/registry.ts";
import { InboxError, stamp, withLock } from "../inbox/cli/ledger.ts";
import { openSqlite, type SqlValue, type SqliteDb, type SqliteStatement } from "../inbox/cli/sqlite.ts";
import type { InboxStore } from "../inbox/cli/store.ts";

/** A driver failure against the state database. The message is the driver's. */
export class StateError extends Error {}

/** The bot a data-access call acts for: its slug, and the bots root that holds the database. */
export interface BotScope {
	readonly slug: string;
	readonly root: string;
}

export const SCHEMA_VERSION = 5;
export const KEYED_SCHEMA_VERSION = 3;

/** Schema v1, frozen. Versions after 1 are migration steps; a newer `user_version` is read, never downgraded. */
export const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS bot_imports (
	bot_slug TEXT NOT NULL,
	kind TEXT NOT NULL,
	record TEXT NOT NULL,
	fenced_at TEXT,
	PRIMARY KEY (bot_slug, kind)
);
CREATE TABLE IF NOT EXISTS inbox_rows (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
	bot_slug TEXT NOT NULL,
	id INTEGER NOT NULL,
	key TEXT NOT NULL,
	subject TEXT NOT NULL,
	first_seen TEXT NOT NULL,
	source TEXT NOT NULL,
	tag TEXT NOT NULL,
	action TEXT NOT NULL,
	state TEXT NOT NULL,
	owner TEXT NOT NULL,
	note TEXT NOT NULL,
	link TEXT NOT NULL,
	archived INTEGER NOT NULL DEFAULT 0 CHECK (archived IN (0, 1)),
	archive_seq INTEGER,
	month TEXT GENERATED ALWAYS AS (substr(first_seen, 1, 7)) VIRTUAL
);
CREATE UNIQUE INDEX IF NOT EXISTS inbox_rows_live_id ON inbox_rows(bot_slug, id) WHERE archived = 0;
CREATE INDEX IF NOT EXISTS inbox_rows_key ON inbox_rows(bot_slug, key);
CREATE INDEX IF NOT EXISTS inbox_rows_id ON inbox_rows(bot_slug, id);
CREATE INDEX IF NOT EXISTS inbox_rows_live_seq ON inbox_rows(bot_slug, seq) WHERE archived = 0;
CREATE INDEX IF NOT EXISTS inbox_rows_archive_seq ON inbox_rows(bot_slug, archive_seq) WHERE archived = 1;
CREATE INDEX IF NOT EXISTS inbox_rows_month ON inbox_rows(bot_slug, month, archived, seq);
CREATE VIRTUAL TABLE IF NOT EXISTS inbox_rows_fts USING fts5(key, subject, note, link, owner, tag, source, content='inbox_rows', content_rowid='seq', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS inbox_rows_fts_ai AFTER INSERT ON inbox_rows BEGIN
	INSERT INTO inbox_rows_fts (rowid, key, subject, note, link, owner, tag, source) VALUES (new.seq, new.key, new.subject, new.note, new.link, new.owner, new.tag, new.source);
END;
CREATE TRIGGER IF NOT EXISTS inbox_rows_fts_ad AFTER DELETE ON inbox_rows BEGIN
	INSERT INTO inbox_rows_fts (inbox_rows_fts, rowid, key, subject, note, link, owner, tag, source) VALUES ('delete', old.seq, old.key, old.subject, old.note, old.link, old.owner, old.tag, old.source);
END;
CREATE TRIGGER IF NOT EXISTS inbox_rows_fts_au AFTER UPDATE ON inbox_rows BEGIN
	INSERT INTO inbox_rows_fts (inbox_rows_fts, rowid, key, subject, note, link, owner, tag, source) VALUES ('delete', old.seq, old.key, old.subject, old.note, old.link, old.owner, old.tag, old.source);
	INSERT INTO inbox_rows_fts (rowid, key, subject, note, link, owner, tag, source) VALUES (new.seq, new.key, new.subject, new.note, new.link, new.owner, new.tag, new.source);
END;
CREATE TABLE IF NOT EXISTS thens (
	bot_slug TEXT NOT NULL,
	row_id INTEGER NOT NULL,
	n INTEGER NOT NULL,
	body TEXT NOT NULL,
	done INTEGER GENERATED ALWAYS AS (json_extract(body, '$.done') IS NOT NULL) VIRTUAL,
	PRIMARY KEY (bot_slug, row_id, n)
);
CREATE TABLE IF NOT EXISTS cursors (
	bot_slug TEXT NOT NULL,
	name TEXT NOT NULL,
	value TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	PRIMARY KEY (bot_slug, name)
);
CREATE TABLE IF NOT EXISTS agent_watches (
	bot_slug TEXT NOT NULL,
	name TEXT NOT NULL,
	ord INTEGER NOT NULL,
	body TEXT NOT NULL,
	PRIMARY KEY (bot_slug, name)
);
CREATE TABLE IF NOT EXISTS pr_watches (
	bot_slug TEXT NOT NULL,
	repo TEXT NOT NULL,
	number INTEGER NOT NULL,
	owner TEXT NOT NULL,
	note TEXT NOT NULL,
	added_at TEXT NOT NULL,
	closed_at TEXT,
	close_reason TEXT,
	PRIMARY KEY (bot_slug, repo, number)
);
CREATE TABLE IF NOT EXISTS schedule_state (
	bot_slug TEXT NOT NULL,
	job TEXT NOT NULL,
	body TEXT NOT NULL,
	PRIMARY KEY (bot_slug, job)
);
CREATE TABLE IF NOT EXISTS schedule_claims (
	bot_slug TEXT NOT NULL,
	job TEXT NOT NULL,
	fire TEXT NOT NULL,
	pid INTEGER NOT NULL,
	claimed_at_ms INTEGER NOT NULL,
	PRIMARY KEY (bot_slug, job, fire)
);
CREATE TABLE IF NOT EXISTS hints (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	bot_slug TEXT NOT NULL,
	key TEXT NOT NULL,
	text TEXT NOT NULL,
	due_at TEXT NOT NULL,
	every_minutes INTEGER,
	created_at TEXT NOT NULL,
	injected_at TEXT,
	done_at TEXT,
	UNIQUE (bot_slug, key)
);
CREATE INDEX IF NOT EXISTS hints_due ON hints(bot_slug, due_at) WHERE done_at IS NULL;
CREATE TABLE IF NOT EXISTS board_cards (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'working', 'waiting', 'done')),
	owner TEXT,
	watchers TEXT NOT NULL DEFAULT '[]',
	links TEXT NOT NULL DEFAULT '[]',
	summary TEXT NOT NULL DEFAULT '',
	created_by TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS board_comments (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	card_id INTEGER NOT NULL REFERENCES board_cards(id),
	author TEXT NOT NULL,
	body TEXT NOT NULL,
	mentions TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS board_comments_card ON board_comments(card_id, id);
CREATE TRIGGER IF NOT EXISTS board_comments_append_only_update BEFORE UPDATE ON board_comments
	BEGIN SELECT RAISE(ABORT, 'comments are append-only'); END;
CREATE TRIGGER IF NOT EXISTS board_comments_append_only_delete BEFORE DELETE ON board_comments
	BEGIN SELECT RAISE(ABORT, 'comments are append-only'); END;
CREATE TABLE IF NOT EXISTS board_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	card_id INTEGER NOT NULL REFERENCES board_cards(id),
	kind TEXT NOT NULL,
	actor TEXT NOT NULL,
	comment_id INTEGER REFERENCES board_comments(id),
	payload TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS board_wakes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	event_id INTEGER NOT NULL REFERENCES board_events(id),
	target_bot TEXT NOT NULL,
	card_id INTEGER NOT NULL REFERENCES board_cards(id),
	created_at TEXT NOT NULL,
	delivered_at TEXT,
	UNIQUE (event_id, target_bot)
);
CREATE INDEX IF NOT EXISTS board_wakes_pending ON board_wakes(target_bot, id) WHERE delivered_at IS NULL;
`;

/** The database file under `root`, the bots root by default. */
export function stateDbPath(root = botsRoot()): string {
	return join(root, "wayne-bot.sqlite");
}

/** Maps a driver failure on the state database (a StateError with the driver's message) to an InboxError. */
export function inboxErrors<T>(f: () => T): T {
	try {
		return f();
	} catch (e) {
		if (e instanceof InboxError) throw e;
		throw new InboxError(e instanceof Error ? e.message : String(e));
	}
}

/** Maps every driver error to a StateError with the driver's message; a StateError passes through. */
function mapped<T>(f: () => T): T {
	try {
		return f();
	} catch (e) {
		if (e instanceof StateError) throw e;
		throw new StateError(e instanceof Error ? e.message : String(e));
	}
}

function guardStatement(st: SqliteStatement): SqliteStatement {
	return {
		run: (...params: SqlValue[]) => mapped(() => st.run(...params)),
		get: (...params: SqlValue[]) => mapped(() => st.get(...params)),
		all: (...params: SqlValue[]) => mapped(() => st.all(...params)),
	};
}

function guard(raw: SqliteDb): SqliteDb {
	return {
		exec: (sql) => mapped(() => raw.exec(sql)),
		prepare: (sql) => guardStatement(mapped(() => raw.prepare(sql))),
		close: () => mapped(() => raw.close()),
	};
}

const BOARD_CARDS_V1_COLS = "id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at";

/**
 * v1 → v2. Rebuilds `board_cards` (SQLite cannot add or replace a CHECK) and adds the watch columns. Child tables
 * keep their rows, indexes and triggers; their `REFERENCES board_cards(id)` follows the rename.
 */
export const MIGRATE_V2 = `
CREATE TABLE board_cards_v2 (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'working', 'waiting', 'done', 'dismissed')),
	owner TEXT,
	watchers TEXT NOT NULL DEFAULT '[]',
	links TEXT NOT NULL DEFAULT '[]',
	summary TEXT NOT NULL DEFAULT '',
	created_by TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work', 'decision', 'alert', 'review', 'routine')),
	agent_name TEXT,
	pr_ref TEXT
);
INSERT INTO board_cards_v2 (${BOARD_CARDS_V1_COLS}) SELECT ${BOARD_CARDS_V1_COLS} FROM board_cards;
DROP TABLE board_cards;
ALTER TABLE board_cards_v2 RENAME TO board_cards;
ALTER TABLE pr_watches ADD COLUMN pr_state TEXT;
ALTER TABLE pr_watches ADD COLUMN ci_state TEXT;
ALTER TABLE pr_watches ADD COLUMN review_verdict TEXT;
ALTER TABLE pr_watches ADD COLUMN head_sha TEXT;
ALTER TABLE pr_watches ADD COLUMN synced_at TEXT;
`;

/**
 * v2 → v3. Adds source identity columns and the unique partial index on non-NULL `source_key`.
 */
export const MIGRATE_V3 = `
ALTER TABLE board_cards ADD COLUMN source_key TEXT;
ALTER TABLE board_cards ADD COLUMN source_event_key TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS board_cards_source_key ON board_cards(source_key) WHERE source_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS board_inbound (id TEXT PRIMARY KEY, body TEXT NOT NULL, created_at TEXT NOT NULL);
`;

/** v3 → v4. Adds the hold marker and expands the card status contract. */
export const MIGRATE_V4 = `
CREATE TABLE board_cards_v4 (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'working', 'waiting', 'needs_you', 'done', 'dismissed')),
	owner TEXT,
	watchers TEXT NOT NULL DEFAULT '[]',
	links TEXT NOT NULL DEFAULT '[]',
	summary TEXT NOT NULL DEFAULT '',
	created_by TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL,
	kind TEXT NOT NULL DEFAULT 'work' CHECK (kind IN ('work', 'decision', 'alert', 'review', 'routine')),
	agent_name TEXT,
	pr_ref TEXT,
	source_key TEXT,
	source_event_key TEXT,
	hold TEXT,
	CHECK (hold IS NULL OR status = 'needs_you')
);
INSERT INTO board_cards_v4 (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key, hold)
	SELECT id, title, CASE WHEN status = 'waiting' THEN 'needs_you' ELSE status END, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key, CASE WHEN status = 'waiting' THEN 'migrated' END
	FROM board_cards;
DROP TABLE board_cards;
ALTER TABLE board_cards_v4 RENAME TO board_cards;
CREATE UNIQUE INDEX board_cards_source_key ON board_cards(source_key) WHERE source_key IS NOT NULL;
`;

/**
 * v4 → v5. Adds the wake columns, the due index, the disarm trigger and the wake-settle trigger; `applyMigrateV5` adds any missing wake column first.
 * Any later rebuild of `board_cards` must recreate `board_cards_wake_due`, `board_cards_wake_disarm`, and `board_cards_wake_settle`.
 */
export const MIGRATE_V5 = `
CREATE INDEX IF NOT EXISTS board_cards_wake_due ON board_cards(wake_at) WHERE wake_at IS NOT NULL;
CREATE TRIGGER IF NOT EXISTS board_cards_wake_disarm AFTER UPDATE OF status ON board_cards WHEN NEW.status IN ('done', 'dismissed') AND (NEW.wake_at IS NOT NULL OR NEW.wake_cron IS NOT NULL OR NEW.wake_note IS NOT NULL) BEGIN UPDATE board_cards SET wake_at = NULL, wake_cron = NULL, wake_note = NULL WHERE id = NEW.id; END;
-- Settled rows were never sent; closing marks pending scheduled_wake rows delivered so they never wake the bot.
CREATE TRIGGER IF NOT EXISTS board_cards_wake_settle AFTER UPDATE OF status ON board_cards WHEN NEW.status IN ('done', 'dismissed') AND OLD.status NOT IN ('done', 'dismissed') BEGIN UPDATE board_wakes SET delivered_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now') WHERE card_id = NEW.id AND delivered_at IS NULL AND event_id IN (SELECT id FROM board_events WHERE card_id = NEW.id AND kind = 'scheduled_wake'); END;
`;

const WAKE_COLS = ["wake_at", "wake_cron", "wake_note"] as const;

/** Adds any missing wake columns, then creates the due index and wake triggers; driver errors roll back in `migrate`. */
function applyMigrateV5(db: SqliteDb): void {
	const cols = new Set(db.prepare("PRAGMA table_info(board_cards)").all().map((row) => String(row.name)));
	for (const col of WAKE_COLS) {
		if (!cols.has(col)) db.exec(`ALTER TABLE board_cards ADD COLUMN ${col} TEXT`);
	}
	db.exec(MIGRATE_V5);
}

/** Rebuilds `board_cards` through `tmp` and copies its sqlite_sequence row across, including a missing row when the table was empty. */
function rebuildBoardCards(db: SqliteDb, sql: string, tmp: string): void {
	const saved = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'board_cards'").get()?.seq;
	db.exec(sql);
	db.prepare("DELETE FROM sqlite_sequence WHERE name = ?").run(tmp);
	if (saved !== undefined && saved !== null) {
		const updated = db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'board_cards'").run(saved);
		if (updated.changes === 0) db.prepare("INSERT INTO sqlite_sequence (name, seq) VALUES ('board_cards', ?)").run(saved);
	}
}

/** Bring the file to the schema this build knows. Re-reads inside the write lock: another process may have migrated first. */
function migrate(db: SqliteDb): void {
	const initialV = Number(db.prepare("PRAGMA user_version").get()?.user_version);
	if (initialV >= SCHEMA_VERSION) return;
	// A foreign_keys change is a no-op inside a transaction, so it has to land before BEGIN for either table rebuild.
	const fkOff = initialV < 4;
	if (fkOff) db.exec("PRAGMA foreign_keys=OFF");
	db.exec("BEGIN IMMEDIATE");
	try {
		const v = Number(db.prepare("PRAGMA user_version").get()?.user_version);
		if (v < SCHEMA_VERSION) {
			if (v < 1) db.exec(SCHEMA_V1);
			if (v < 2) rebuildBoardCards(db, MIGRATE_V2, "board_cards_v2");
			if (v < 3) db.exec(MIGRATE_V3);
			if (v < 4) {
				rebuildBoardCards(db, MIGRATE_V4, "board_cards_v4");
				const broken = db.prepare("PRAGMA foreign_key_check").all().filter((row) => row.parent === "board_cards");
				if (broken.length > 0) throw new StateError(`foreign_key_check: ${JSON.stringify(broken)}`);
			}
			if (v < 5) applyMigrateV5(db);
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		}
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	} finally {
		if (fkOff) db.exec("PRAGMA foreign_keys=ON");
	}
}

/** Lock file that serializes the first open of a fresh database file. */
const INIT_LOCK = "wayne-bot.sqlite.init.lock";

/**
 * A writer's first open of a file not yet in WAL: the switch and the migration run under one advisory lock. The
 * journal-mode switch takes an exclusive lock the busy handler does not wait for, so two fresh opens raced on it
 * and the loser failed at once. A connection that finds WAL already set skips the lock; `migrate` re-reads under
 * BEGIN IMMEDIATE.
 */
function initialize(db: SqliteDb, root: string, busyTimeoutMs: number): void {
	if (journalMode(db) === "wal") {
		migrate(db);
		return;
	}
	mapped(() =>
		withLock(join(root, INIT_LOCK), busyTimeoutMs, () => {
			if (journalMode(db) !== "wal") db.exec("PRAGMA journal_mode=WAL");
			migrate(db);
		}),
	);
}

function journalMode(db: SqliteDb): string {
	return String(Object.values(db.prepare("PRAGMA journal_mode").get() ?? {})[0]);
}

/**
 * A connection to the state database. A writer creates the root and the file, switches to WAL and migrates; a read
 * of a missing file, or of one whose schema a concurrent writer is still creating (`user_version` 0), gets
 * `undefined`, so no read creates anything. A read opens the file read-only, so closing it cannot checkpoint the
 * WAL. The read path's pragmas (busy_timeout, synchronous, foreign_keys, user_version) are all connection
 * settings or queries, valid on a read-only connection.
 */
export function openState(root: string, opts: { write: boolean; busyTimeoutMs?: number }): SqliteDb | undefined {
	const file = stateDbPath(root);
	if (!opts.write && !existsSync(file)) return undefined;
	if (opts.write) mkdirSync(root, { recursive: true });
	const db = guard(mapped(() => openSqlite(file, { readOnly: !opts.write })));
	try {
		// INBOX_LOCK_WAIT_MS is the lock wait every inbox connection uses; 12 s unless the env or the caller says otherwise.
		const busy = opts.busyTimeoutMs ?? Number(process.env.INBOX_LOCK_WAIT_MS ?? 12_000);
		db.exec(`PRAGMA busy_timeout=${busy}`);
		db.exec("PRAGMA synchronous=NORMAL");
		db.exec("PRAGMA foreign_keys=ON");
		// A writer creates the file before its schema commit lands: a reader in that window sees no tables yet, and
		// every table this build reads arrives with `user_version` 2, so version 0 reads as an absent database.
		if (!opts.write && Number(db.prepare("PRAGMA user_version").get()?.user_version) === 0) {
			db.close();
			return undefined;
		}
		if (opts.write) initialize(db, root, busy);
		return db;
	} catch (e) {
		db.close();
		throw e;
	}
}

/** Runs `fn` on a read connection; `empty` when the database file does not exist. */
export function withRead<T>(root: string, empty: T, fn: (db: SqliteDb) => T, opts: { busyTimeoutMs?: number } = {}): T {
	const db = openState(root, { write: false, busyTimeoutMs: opts.busyTimeoutMs });
	if (!db) return empty;
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

/** Runs `fn` in one `BEGIN IMMEDIATE … COMMIT`; a throw rolls back and rethrows. */
export function withWrite<T>(root: string, fn: (db: SqliteDb) => T, opts: { busyTimeoutMs?: number } = {}): T {
	const db = openState(root, { write: true, busyTimeoutMs: opts.busyTimeoutMs }) as SqliteDb;
	try {
		db.exec("BEGIN IMMEDIATE");
		let out: T;
		try {
			out = fn(db);
			db.exec("COMMIT");
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
		return out;
	} finally {
		db.close();
	}
}

/**
 * Runs before every bot-scoped access. state/legacy-import registers the one-time import here; until one does,
 * nothing runs before the access.
 *
 * `var`, not `let`: loading state/db.ts first walks bots/registry.ts → inbox/cli/ledger.ts → state/rows.ts →
 * state/legacy-import.ts, whose top level calls setBotImportHook back here while this module is still evaluating,
 * and a `let` would still be in its temporal dead zone then. A `var` is hoisted, so the call lands on the slot.
 */
var beforeBotAccess: ((store: InboxStore) => void) | undefined;
var afterRekey: ((root: string, from: string, to: string) => void) | undefined;

export function setBotImportHook(hook: (store: InboxStore) => void): void {
	beforeBotAccess = hook;
}

export function setRekeyHook(hook: (root: string, from: string, to: string) => void): void {
	afterRekey = hook;
}

const BOT_SCOPED_TABLES = [
	"bot_imports",
	"inbox_rows",
	"thens",
	"cursors",
	"agent_watches",
	"pr_watches",
	"schedule_state",
	"schedule_claims",
	"hints",
] as const;

/**
 * Whether `slug`'s partition holds any row of the bot's own state. `bot_imports` is left out: an import writes its
 * record for every kind on first access, empty or not, so its rows say nothing about data.
 */
export function partitionHasData(root: string, slug: string): boolean {
	return withRead(root, false, (db) =>
		BOT_SCOPED_TABLES.some((table) => table !== "bot_imports" && db.prepare(`SELECT 1 FROM ${table} WHERE bot_slug = ? LIMIT 1`).get(slug) !== undefined),
	);
}

/** Moves every bot-scoped row from `from` to `to` in one transaction over every bot-scoped table. */
export function rekeyPartition(root: string, from: string, to: string): void {
	if (from === to || !existsSync(stateDbPath(root))) return;
	withWrite(root, (db) => {
		for (const table of BOT_SCOPED_TABLES) db.prepare(`UPDATE ${table} SET bot_slug = ? WHERE bot_slug = ?`).run(to, from);
	});
	afterRekey?.(root, from, to);
}

/** A read of one bot's partition: the bot's legacy import runs first. */
export function withBotRead<T>(store: InboxStore, empty: T, fn: (db: SqliteDb) => T): T {
	beforeBotAccess?.(store);
	return withRead(store.root, empty, fn, { busyTimeoutMs: store.busyTimeoutMs });
}

/** A write to one bot's partition: the bot's legacy import runs first. */
export function withBotWrite<T>(store: InboxStore, fn: (db: SqliteDb) => T): T {
	beforeBotAccess?.(store);
	return withWrite(store.root, fn, { busyTimeoutMs: store.busyTimeoutMs });
}

/**
 * Tell the delivery watchers that the inbox changed. Written after a commit, through a temp file and a rename, so a
 * watcher sees one event per commit. The temp name carries the pid: writers in other processes rename their own.
 * The row is already committed when this fails, so the error says so.
 */
export function signalChange(store: InboxStore): void {
	const file = store.file("inbox.changed");
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		mkdirSync(store.dir, { recursive: true });
		writeFileSync(tmp, `${stamp(new Date(), true)}\n`);
		renameSync(tmp, file);
	} catch (e) {
		throw new InboxError(`${file}: ${e instanceof Error ? e.message : String(e)}; the row is committed, but delivery was not signalled`);
	}
}

/** A bot write that delivery must see: `fn` commits, then `inbox.changed` is signalled. Errors map to InboxError. */
export function withBotChange<T>(store: InboxStore, fn: (db: SqliteDb) => T): T {
	return inboxErrors(() => {
		const out = withBotWrite(store, fn);
		signalChange(store);
		return out;
	});
}
