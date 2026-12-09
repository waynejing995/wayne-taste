/**
 * FROZEN WAVE 1 COPY — never edit: the exact `inbox/cli/db.ts` of faa565d, with only its import paths moved to
 * fit this directory. Tests use it to build a real Wave 1 inbox (a live WAL `inbox.sqlite`, TSV tombstones `# moved
 * to inbox.sqlite`, `*.tsv.migrated` backups) that the Wave 2 rows import then reads. It is the Wave 1 oracle for
 * the row layout, not production code.
 */
/**
 * The inbox store: every row of one inbox, live and archived, in `inbox.sqlite`. This is the only module that holds
 * inbox SQL. It owns the schema, the one-time import of ledger.tsv and archive.tsv, the tombstones that fence an old
 * build off the imported inbox, and the reads, search, export and write transaction the verbs use. The domain rules
 * stay in ledger.ts; every connection is opened per operation, so no process caches a snapshot.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COLUMNS, formatTsv, InboxError, ledgerLockWaitMs, parseTsv, type Row, stamp, withLock } from "../../cli/ledger.ts";
import { openSqlite, type SqlValue, type SqliteDb } from "../../cli/sqlite.ts";
import type { InboxStore } from "../../cli/store.ts";

export type SearchState = "live" | "done" | "all";
export interface SearchQuery {
	terms: string[];
	month?: string;
	state: SearchState;
	limit: number;
}
export interface SearchResult {
	rows: Array<Row & { archived: "0" | "1" }>;
	more: number;
}

export interface RowTx {
	/** Live rows in seq order. */
	live(): Row[];
	/** First row with this key: live first, then archive order. */
	byKey(key: string): Row | undefined;
	maxId(): number;
	/** Allocates max(id) + 1. `archived` inserts as done at the end of the archive. Returns the id. */
	insert(row: Omit<Row, "id">, archived: boolean): string;
	/** Live rows only; throws InboxError naming a missing id. */
	update(id: string, change: Partial<Pick<Row, "tag" | "action" | "state" | "owner" | "note">>): void;
	/** Archive live rows in seq order: state done, note when given. Returns the archived rows. */
	archive(ids: string[], note?: (row: Row) => string | undefined): Row[];
}

// Functions, not constants: ledger.ts and this module import each other, so COLUMNS is read at call time.
const cols = () => COLUMNS.join(", ");
const placeholders = () => Array(COLUMNS.length + 2).fill("?").join(", ");
const SEARCH_COLUMNS = ["key", "subject", "note", "link", "owner", "tag", "source"];
const BUSY = /database is locked|SQLITE_BUSY/;
/** Imported in this order: the archive first, so its rows keep their archive order ahead of the live rows. */
const TSV_FILES = [
	{ name: "archive.tsv", key: "archive", live: false },
	{ name: "ledger.tsv", key: "ledger", live: true },
];

const SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS rows (
	seq INTEGER PRIMARY KEY AUTOINCREMENT,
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
CREATE UNIQUE INDEX IF NOT EXISTS rows_live_id ON rows(id) WHERE archived = 0;
CREATE INDEX IF NOT EXISTS rows_key ON rows(key);
CREATE INDEX IF NOT EXISTS rows_id ON rows(id);
CREATE INDEX IF NOT EXISTS rows_live_seq ON rows(seq) WHERE archived = 0;
CREATE INDEX IF NOT EXISTS rows_archive_seq ON rows(archive_seq) WHERE archived = 1;
CREATE INDEX IF NOT EXISTS rows_month ON rows(month, archived, seq);
CREATE TABLE IF NOT EXISTS meta (k TEXT PRIMARY KEY, v TEXT NOT NULL);
CREATE VIRTUAL TABLE IF NOT EXISTS rows_fts USING fts5(key, subject, note, link, owner, tag, source, content='rows', content_rowid='seq', tokenize='trigram');
CREATE TRIGGER IF NOT EXISTS rows_fts_ai AFTER INSERT ON rows BEGIN
	INSERT INTO rows_fts (rowid, key, subject, note, link, owner, tag, source) VALUES (new.seq, new.key, new.subject, new.note, new.link, new.owner, new.tag, new.source);
END;
CREATE TRIGGER IF NOT EXISTS rows_fts_ad AFTER DELETE ON rows BEGIN
	INSERT INTO rows_fts (rows_fts, rowid, key, subject, note, link, owner, tag, source) VALUES ('delete', old.seq, old.key, old.subject, old.note, old.link, old.owner, old.tag, old.source);
END;
CREATE TRIGGER IF NOT EXISTS rows_fts_au AFTER UPDATE ON rows BEGIN
	INSERT INTO rows_fts (rows_fts, rowid, key, subject, note, link, owner, tag, source) VALUES ('delete', old.seq, old.key, old.subject, old.note, old.link, old.owner, old.tag, old.source);
	INSERT INTO rows_fts (rowid, key, subject, note, link, owner, tag, source) VALUES (new.seq, new.key, new.subject, new.note, new.link, new.owner, new.tag, new.source);
END;
`;

/** The one-line file that replaces a TSV after import: an old build's writes and CLI reads (parseTsv) fail on the bad header; an old build's in-process delivery reader (card.ts parseLedger in a session started before the deploy) reads the tombstone as an empty ledger and delivers nothing until that session reloads; its cursor does not move, so no row is lost. */
const tombstone = (name: string) => `# moved to inbox.sqlite (see ${name}.migrated)`;
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The database file, `<inbox>/inbox.sqlite`. */
export function dbPath(store: InboxStore): string {
	return store.file("inbox.sqlite");
}

/** Maps every driver error (busy timeout, constraint failure, missing driver) to an InboxError with the driver's message. */
function mapped<T>(f: () => T): T {
	try {
		return f();
	} catch (e) {
		if (e instanceof InboxError) throw e;
		throw new InboxError(e instanceof Error ? e.message : String(e));
	}
}

function guard(raw: SqliteDb): SqliteDb {
	return {
		exec: (sql) => mapped(() => raw.exec(sql)),
		prepare: (sql) => {
			const st = mapped(() => raw.prepare(sql));
			return {
				run: (...params) => mapped(() => st.run(...params)),
				get: (...params) => mapped(() => st.get(...params)),
				all: (...params) => mapped(() => st.all(...params)),
			};
		},
		close: () => mapped(() => raw.close()),
	};
}

/** One connection with the lock wait as busy timeout. */
function openConn(file: string): SqliteDb {
	const db = mapped(() => guard(openSqlite(file)));
	try {
		db.exec(`PRAGMA busy_timeout=${ledgerLockWaitMs()}`);
		db.exec("PRAGMA synchronous=NORMAL");
		return db;
	} catch (e) {
		db.close();
		throw e;
	}
}

function metaValue(db: SqliteDb, k: string): string | undefined {
	const row = db.prepare("SELECT v FROM meta WHERE k = ?").get(k);
	return row === undefined ? undefined : String(row.v);
}

function userVersion(db: SqliteDb): number {
	return Number(db.prepare("PRAGMA user_version").get()?.user_version);
}

function journalMode(db: SqliteDb): string {
	return String(Object.values(db.prepare("PRAGMA journal_mode").get() ?? {})[0]);
}

/** The first line of a file, read without loading it whole. */
function firstLine(file: string): string | undefined {
	if (!existsSync(file)) return undefined;
	const fd = openSync(file, "r");
	try {
		const head = Buffer.alloc(4096);
		return head.subarray(0, readSync(fd, head, 0, head.length, 0)).toString("utf8").split("\n", 1)[0];
	} finally {
		closeSync(fd);
	}
}

/** Fast path: WAL, schema and import recorded, both TSV files already tombstones. Takes no file lock. */
function openFast(store: InboxStore, file: string): SqliteDb | undefined {
	const db = openConn(file);
	let ready = false;
	try {
		ready =
			journalMode(db) === "wal" &&
			userVersion(db) >= 1 &&
			metaValue(db, "imported") !== undefined &&
			TSV_FILES.every(({ name }) => firstLine(store.file(name)) === tombstone(name));
	} finally {
		if (!ready) db.close();
	}
	return ready ? db : undefined;
}

/** Bring the file to schema v1. Re-reads inside the write lock: another process may have migrated first. */
function migrate(db: SqliteDb): void {
	if (userVersion(db) >= 1) return;
	db.exec("BEGIN IMMEDIATE");
	try {
		if (userVersion(db) < 1) {
			db.exec(SCHEMA_V1);
			db.exec("PRAGMA user_version = 1");
		}
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
}

/** ledger.tsv / archive.tsv as parsed rows, with cell counts and ids checked: exact column count, a whole number id, and unique among the live rows. */
function checkedRows(text: string, file: string, live: boolean): Row[] {
	const rows = parseTsv(text, file);
	// Physical line numbers and raw text of the non-empty lines (parseTsv drops empty ones): the header is first, row i is at i + 1.
	const lines = text.split("\n").flatMap((raw, i) => (raw === "" ? [] : [{ line: i + 1, raw }]));
	const seen = new Set<string>();
	rows.forEach((row, i) => {
		const { line, raw } = lines[i + 1];
		const at = `${file}:${line}`;
		const n = raw.split("\t").length;
		if (n !== COLUMNS.length) throw new InboxError(`${at}: ${n} cells, expected ${COLUMNS.length}`);
		if (!/^\d+$/.test(row.id)) throw new InboxError(`${at}: id '${row.id}' is not a whole number`);
		if (live) {
			if (seen.has(row.id)) throw new InboxError(`${at}: id ${row.id} appears twice among live rows`);
			seen.add(row.id);
		}
	});
	return rows;
}

const params = (row: Row): SqlValue[] => COLUMNS.map((c) => (c === "id" ? Number(row.id) : row[c]));

/** Insert every TSV row, archive first, and record the import. Runs inside the caller's BEGIN IMMEDIATE. */
function importFiles(store: InboxStore, db: SqliteDb): { live: number; archive: number } {
	const files = TSV_FILES.map(({ name, key, live }) => {
		const file = store.file(name);
		if (!existsSync(file)) return { key, live, sha: null, rows: [] as Row[] };
		const bytes = readFileSync(file);
		return { key, live, sha: sha256(bytes), rows: checkedRows(bytes.toString("utf8"), file, live) };
	});
	const insert = db.prepare(`INSERT INTO rows (${cols()}, archived, archive_seq) VALUES (${placeholders()})`);
	let archiveSeq = 0;
	for (const f of files)
		for (const row of f.rows) {
			const archived = f.live ? 0 : 1;
			insert.run(...params(row), archived, archived ? ++archiveSeq : null);
		}
	const record: Record<string, string | number | null> = { at: stamp(new Date(), true) };
	for (const f of files) {
		record[`${f.key}_rows`] = f.rows.length;
		record[`${f.key}_sha256`] = f.sha;
	}
	db.prepare("INSERT INTO meta (k, v) VALUES ('imported', ?)").run(JSON.stringify(record));
	const count = (live: boolean) => files.filter((f) => f.live === live).reduce((n, f) => n + f.rows.length, 0);
	return { live: count(true), archive: count(false) };
}

/**
 * Tell the delivery watchers that the inbox changed. Written after a commit, through a temp file and a rename, so a
 * watcher sees one event per commit. The temp name carries the pid: writers in other processes rename their own.
 * The row is already committed when this fails, so the error says so.
 */
function signalChange(store: InboxStore): void {
	const file = store.file("inbox.changed");
	const tmp = `${file}.${process.pid}.tmp`;
	try {
		writeFileSync(tmp, `${stamp(new Date(), true)}\n`);
		renameSync(tmp, file);
	} catch (e) {
		throw new InboxError(`${file}: ${e instanceof Error ? e.message : String(e)}; the row is committed, but delivery was not signalled`);
	}
}

/** Import the TSV files once. Runs only on the fenced path, under ledger.tsv.lock. */
function ensureImported(store: InboxStore, db: SqliteDb): void {
	if (metaValue(db, "imported") !== undefined) return;
	db.exec("BEGIN IMMEDIATE");
	let counts: { live: number; archive: number } | undefined;
	try {
		if (metaValue(db, "imported") === undefined) counts = importFiles(store, db);
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
	if (!counts) return;
	if (counts.live + counts.archive > 0)
		process.stderr.write(`imported ${counts.live} live and ${counts.archive} archived rows from ${store.dir} into inbox.sqlite\n`);
	signalChange(store);
}

/** Keep the bytes as `<name>.migrated`; an existing backup must already hold the imported bytes. */
function backUp(file: string, name: string, sha: string): void {
	const backup = `${file}.migrated`;
	if (existsSync(backup)) {
		if (sha256(readFileSync(backup)) === sha) return;
		throw new InboxError(`${backup} exists and does not hold the bytes imported from ${name}; move it aside`);
	}
	linkSync(file, backup);
}

function writeTombstone(file: string, name: string): void {
	const tmp = `${file}.tmp`;
	writeFileSync(tmp, `${tombstone(name)}\n`);
	renameSync(tmp, file);
}

/**
 * Finish the fence after the import, under the lock. A TSV that is still the imported bytes gets its backup and its
 * tombstone (a crash after the commit left it so). Any other content was written after the import and fails loud.
 */
function finishFence(store: InboxStore, db: SqliteDb): void {
	const record = JSON.parse(metaValue(db, "imported") ?? "{}") as Record<string, string | number | null>;
	for (const { name, key } of TSV_FILES) {
		const file = store.file(name);
		if (!existsSync(file)) {
			writeTombstone(file, name);
			continue;
		}
		const bytes = readFileSync(file);
		if (bytes.toString("utf8").split("\n", 1)[0] === tombstone(name)) continue;
		const sha = sha256(bytes);
		if (sha !== record[`${key}_sha256`])
			throw new InboxError(
				`${file} was written after the import into inbox.sqlite (sha256 ${sha}, imported ${record[`${key}_sha256`] ?? "none"}); merge it by hand or remove it`,
			);
		backUp(file, name, sha);
		writeTombstone(file, name);
	}
}

/** Slow path: under ledger.tsv.lock, switch to WAL, migrate, import, and finish the fence. */
function openFenced(store: InboxStore, file: string): SqliteDb {
	const db = openConn(file);
	try {
		db.exec("PRAGMA journal_mode=WAL");
		migrate(db);
		ensureImported(store, db);
		finishFence(store, db);
		return db;
	} catch (e) {
		db.close();
		throw e;
	}
}

/** A connection to the inbox, or undefined for a read of an inbox with neither a database nor TSV files (nothing is created). */
function connect(store: InboxStore, write: boolean): SqliteDb | undefined {
	const file = dbPath(store);
	if (!write && !existsSync(file) && TSV_FILES.every(({ name }) => !existsSync(store.file(name)))) return undefined;
	const fast = existsSync(file) ? openFast(store, file) : undefined;
	return fast ?? withLock(store.file("ledger.tsv.lock"), ledgerLockWaitMs(), () => openFenced(store, file));
}

function withReadDb<T>(store: InboxStore, empty: T, fn: (db: SqliteDb) => T): T {
	const db = connect(store, false);
	if (!db) return empty;
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

const toRow = (r: Record<string, SqlValue>): Row => Object.fromEntries(COLUMNS.map((c) => [c, String(r[c])]));

function selectRows(db: SqliteDb, where: string, order: string): Row[] {
	return db
		.prepare(`SELECT ${cols()} FROM rows WHERE ${where} ORDER BY ${order}`)
		.all()
		.map(toRow);
}

function rowTx(db: SqliteDb): RowTx {
	const liveStmt = db.prepare(`SELECT ${cols()} FROM rows WHERE archived = 0 ORDER BY seq`);
	const byKeyStmt = db.prepare(`SELECT ${cols()} FROM rows WHERE key = ? ORDER BY archived, seq LIMIT 1`);
	const maxIdStmt = db.prepare("SELECT coalesce(max(id), 0) AS m FROM rows");
	const nextArchiveStmt = db.prepare("SELECT coalesce(max(archive_seq), 0) + 1 AS n FROM rows WHERE archived = 1");
	const insertStmt = db.prepare(`INSERT INTO rows (${cols()}, archived, archive_seq) VALUES (${placeholders()})`);
	const archiveStmt = db.prepare("UPDATE rows SET archived = 1, state = 'done', note = ?, archive_seq = ? WHERE archived = 0 AND id = ?");
	const maxId = () => Number(maxIdStmt.get()?.m);
	const nextArchiveSeq = () => Number(nextArchiveStmt.get()?.n);
	const live = () => liveStmt.all().map(toRow);
	return {
		live,
		byKey: (key) => {
			const r = byKeyStmt.get(key);
			return r === undefined ? undefined : toRow(r);
		},
		maxId,
		insert: (row, archived) => {
			const id = maxId() + 1;
			const seq = archived ? nextArchiveSeq() : null;
			insertStmt.run(...params({ ...row, id: String(id), state: archived ? "done" : row.state }), archived ? 1 : 0, seq);
			return String(id);
		},
		update: (id, change) => {
			const entries = Object.entries(change).filter(([, v]) => v !== undefined) as Array<[string, string]>;
			if (entries.length === 0) throw new InboxError("nothing to set");
			const sets = entries.map(([k]) => `${k} = ?`).join(", ");
			const r = db.prepare(`UPDATE rows SET ${sets} WHERE archived = 0 AND id = ?`).run(...entries.map(([, v]) => v), Number(id));
			if (r.changes === 0) throw new InboxError(`no such live id: ${id}`);
		},
		archive: (ids, note) => {
			const want = new Set(ids);
			let seq = nextArchiveSeq();
			return live()
				.filter((row) => want.has(row.id))
				.map((row) => {
					const text = note?.(row) ?? row.note;
					archiveStmt.run(text, seq++, Number(row.id));
					return { ...row, state: "done", note: text };
				});
		},
	};
}

/** One BEGIN IMMEDIATE transaction over the inbox; imports the TSV files first when needed. */
export function withRows<T>(store: InboxStore, fn: (tx: RowTx) => T): T {
	const db = connect(store, true) as SqliteDb;
	try {
		db.exec("BEGIN IMMEDIATE");
		let out: T;
		try {
			out = fn(rowTx(db));
			db.exec("COMMIT");
		} catch (e) {
			db.exec("ROLLBACK");
			throw e;
		}
		signalChange(store);
		return out;
	} finally {
		db.close();
	}
}

/** Live rows in seq order; [] when the inbox has no database and no TSV. */
export function readLive(store: InboxStore): Row[] {
	return withReadDb(store, [], (db) => selectRows(db, "archived = 0", "seq"));
}

/** Archived rows in archive order; [] when the inbox has no database and no TSV. */
export function readArchive(store: InboxStore): Row[] {
	return withReadDb(store, [], (db) => selectRows(db, "archived = 1", "archive_seq"));
}

/** Rows of full history whose key starts with `prefix`, live first then archive order. */
export function rowsWithKeyPrefix(store: InboxStore, prefix: string): Row[] {
	const n = [...prefix].length;
	return withReadDb(store, [], (db) =>
		db
			.prepare(`SELECT ${cols()} FROM rows WHERE substr(key, 1, ?) = ? ORDER BY archived, coalesce(archive_seq, seq)`)
			.all(n, prefix)
			.map(toRow),
	);
}

/** The subset of `keys` present anywhere in history. */
export function keysExist(store: InboxStore, keys: string[]): Set<string> {
	return withReadDb(store, new Set<string>(), (db) => {
		const st = db.prepare("SELECT 1 AS hit FROM rows WHERE key = ? LIMIT 1");
		return new Set(keys.filter((k) => st.get(k) !== undefined));
	});
}

export function maxId(store: InboxStore, scope: "live" | "all"): number {
	return withReadDb(store, 0, (db) => Number(db.prepare(`SELECT coalesce(max(id), 0) AS m FROM rows${scope === "live" ? " WHERE archived = 0" : ""}`).get()?.m));
}

/** Rows whose searched columns hold every term (case-insensitive substring), newest first. */
export function search(store: InboxStore, q: SearchQuery): SearchResult {
	if (q.month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(q.month)) throw new InboxError("--month must be YYYY-MM");
	if (!Number.isInteger(q.limit) || q.limit < 0) throw new InboxError("--limit must be a whole number");
	const terms = q.terms.flatMap((t) => t.split(/\s+/)).filter((t) => t !== "");
	if (terms.length === 0 && q.month === undefined) throw new InboxError("search needs a term or --month");
	const where: string[] = [];
	const bound: SqlValue[] = [];
	// The trigram index matches substrings of three or more characters; shorter terms scan the same columns.
	const long = terms.filter((t) => [...t].length >= 3);
	if (long.length) {
		where.push("seq IN (SELECT rowid FROM rows_fts WHERE rows_fts MATCH ?)");
		bound.push(long.map((t) => `"${t.replaceAll('"', '""')}"`).join(" "));
	}
	for (const t of terms.filter((t) => [...t].length < 3)) {
		where.push(`(${SEARCH_COLUMNS.map((c) => `instr(lower(${c}), lower(?)) > 0`).join(" OR ")})`);
		bound.push(...SEARCH_COLUMNS.map(() => t));
	}
	if (q.month !== undefined) {
		where.push("month = ?");
		bound.push(q.month);
	}
	if (q.state === "live") where.push("archived = 0");
	if (q.state === "done") where.push("archived = 1");
	const cond = where.length ? `WHERE ${where.join(" AND ")}` : "";
	return withReadDb(store, { rows: [], more: 0 }, (db) => {
		const total = Number(db.prepare(`SELECT count(*) AS n FROM rows ${cond}`).get(...bound)?.n);
		const rows = db
			.prepare(`SELECT ${cols()}, archived FROM rows ${cond} ORDER BY first_seen DESC, seq DESC LIMIT ?`)
			.all(...bound, q.limit === 0 ? -1 : q.limit);
		return { rows: rows.map((r) => ({ ...toRow(r), archived: String(r.archived) as "0" | "1" })), more: total - rows.length };
	});
}

/** Live rows (seq order) and archived rows (archive order) as the previous build's TSV files, into a directory holding neither. */
export function exportTsv(store: InboxStore, dir: string): { ledger: number; archive: number } {
	const liveFile = join(dir, "ledger.tsv");
	const doneFile = join(dir, "archive.tsv");
	if (existsSync(liveFile) || existsSync(doneFile)) throw new InboxError(`${dir} already holds ledger.tsv or archive.tsv`);
	const { live, done } = withReadDb(store, { live: [] as Row[], done: [] as Row[] }, (db) => {
		db.exec("BEGIN");
		try {
			return { live: selectRows(db, "archived = 0", "seq"), done: selectRows(db, "archived = 1", "archive_seq") };
		} finally {
			db.exec("COMMIT");
		}
	});
	mkdirSync(dir, { recursive: true });
	writeFileSync(liveFile, formatTsv(live));
	writeFileSync(doneFile, formatTsv(done));
	return { ledger: live.length, archive: done.length };
}

/** For migrate-inbox, under ledger.tsv.lock: fold the WAL into the database file. Throws when another connection holds it. */
export function detachWal(store: InboxStore): void {
	const file = dbPath(store);
	if (!existsSync(file)) return;
	const db = openConn(file);
	try {
		let mode: string | undefined;
		try {
			mode = String(Object.values(db.prepare("PRAGMA journal_mode=DELETE").get() ?? {})[0]);
		} catch (e) {
			if (!(e instanceof InboxError && BUSY.test(e.message))) throw e;
		}
		if (mode !== "delete") throw new InboxError(`${file} is open in another process; stop the sessions using this inbox and run again`);
	} finally {
		db.close();
	}
}
