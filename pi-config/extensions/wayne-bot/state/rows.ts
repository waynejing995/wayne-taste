/**
 * The inbox rows on the shared state database: every bot's live and archived rows in `inbox_rows`, partitioned
 * by `bot_slug`. This is the only module that holds inbox row SQL. It owns the one-time import of a bot's legacy
 * `inbox.sqlite` (or never-imported TSV files) through ROWS_KIND, and the reads, search, export and write
 * transaction the verbs use. The domain rules stay in ledger.ts; every reader and writer reaches the database
 * through `withBotRead`/`withBotWrite`, so the bot's one-time legacy import runs first; connections are opened
 * per operation, so no process caches a snapshot.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { COLUMNS, formatTsv, InboxError, parseTsv, type Row } from "../inbox/cli/ledger.ts";
import { openSqlite, type SqlValue, type SqliteDb } from "../inbox/cli/sqlite.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import { inboxErrors, withBotChange, withRead } from "./db.ts";
import { foldAgentAsk, releaseAgentAsk, rowCardSpec, rowKey } from "./auto-cards.ts";
import { closeAutoCard, upsertAutoCard, withCardSavepoint, type AutoCardSpec } from "./board.ts";
import { detachLegacySqlite, isImported, isSqliteFile, readKind, readLegacyFile, registerKind, type KindSpec } from "./legacy-import.ts";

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
	/** Allocates max(id) + 1 within the bot. `archived` inserts as done at the end of the archive. A live row whose rules give it a card opens it; an explicit `card` wins over the tag. Returns the id. */
	insert(row: Omit<Row, "id">, archived: boolean, opts?: { card?: Pick<AutoCardSpec, "kind" | "status"> }): string;
	/** Live rows only; throws InboxError naming a missing id. A change that sets `ask-wayne` opens the row's card. */
	update(id: string, change: Partial<Pick<Row, "tag" | "action" | "state" | "owner" | "note">>): void;
	/** Archive live rows in seq order: state done, note when given, and each row's card closed. Returns the archived rows. */
	archive(ids: string[], note?: (row: Row) => string | undefined): Row[];
}

// Functions, not constants: ledger.ts and this module import each other, so COLUMNS is read at call time.
const cols = () => COLUMNS.join(", ");
// One placeholder per column, plus bot_slug, archived and archive_seq.
const placeholders = () => Array(COLUMNS.length + 3).fill("?").join(", ");
const SEARCH_COLUMNS = ["key", "subject", "note", "link", "owner", "tag", "source"];

const insertSql = () => `INSERT INTO inbox_rows (bot_slug, ${cols()}, archived, archive_seq) VALUES (${placeholders()})`;
const toRow = (r: Record<string, SqlValue>): Row => Object.fromEntries(COLUMNS.map((c) => [c, String(r[c])]));
const params = (row: Row): SqlValue[] => COLUMNS.map((c) => (c === "id" ? Number(row[c]) : row[c]));

/** One legacy row the import inserts: the Wave 1 columns plus its archived flag and its place in the archive. */
interface LegacyRow extends Row {
	archived: 0 | 1;
	archive_seq: number | null;
}

/** What ROWS_KIND.read returns: the archive in archive order, then the live rows in seq order. */
interface RowsPayload {
	archive: LegacyRow[];
	live: LegacyRow[];
}

/** The rows of a Wave 1 `inbox.sqlite`, read after its WAL is folded: archive rows in archive order, then live rows in seq order. */
function readLegacySqlite(store: InboxStore): RowsPayload {
	const file = store.file("inbox.sqlite");
	detachLegacySqlite(file);
	const db = openSqlite(file);
	try {
		const read = (where: string, order: string): LegacyRow[] =>
			db
				.prepare(`SELECT ${cols()}, archived, archive_seq FROM rows WHERE ${where} ORDER BY ${order}`)
				.all()
				.map((r) => ({
					...toRow(r),
					archived: r.archived === 1 ? 1 : 0,
					archive_seq: r.archive_seq === null || r.archive_seq === undefined ? null : Number(r.archive_seq),
				}));
		return { archive: read("archived = 1", "archive_seq"), live: read("archived = 0", "seq") };
	} finally {
		db.close();
	}
}

/**
 * ledger.tsv / archive.tsv as parsed rows, with cell counts and ids checked: exact column count, a whole number id,
 * and unique among the live rows. A missing file, a Wave 1 tombstone or a Wave 2 tombstone reads as empty. Archive
 * rows take archive_seq by their order in the file, as Wave 1's import did.
 */
function checkedRows(store: InboxStore, name: string, live: boolean): LegacyRow[] {
	const hit = readLegacyFile(store, name);
	if (!hit) return [];
	const { file, text } = hit;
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
	return rows.map((row, i) => ({ ...row, archived: (live ? 0 : 1) as 0 | 1, archive_seq: live ? null : i + 1 }));
}

/** The one-time import of a bot's legacy inbox rows into `inbox_rows`. */
export const ROWS_KIND: KindSpec<RowsPayload> = {
	kind: "rows",
	locks: ["ledger.tsv.lock"],
	sources: ["inbox.sqlite", "archive.tsv", "ledger.tsv"],
	// A Wave 1 `inbox.sqlite` is the source when it is a real database; else the TSV files (a tombstoned TSV is empty).
	read: (store) =>
		isSqliteFile(store.file("inbox.sqlite"))
			? readLegacySqlite(store)
			: { archive: checkedRows(store, "archive.tsv", false), live: checkedRows(store, "ledger.tsv", true) },
	insert: (db, store, payload) => {
		const insert = db.prepare(insertSql());
		// The archive goes first, keeping its archive_seq order and every id, as Wave 1's import did.
		for (const row of [...payload.archive, ...payload.live])
			insert.run(store.slug, ...params(row), row.archived, row.archive_seq);
		return { live: payload.live.length, archive: payload.archive.length };
	},
};

registerKind(ROWS_KIND);

/** A read of the bot's rows: the one-time import runs first (Wave 1's `withReadDb` empty semantics). */
function withRowsRead<T>(store: InboxStore, empty: T, fn: (db: SqliteDb) => T): T {
	return readKind(store, ROWS_KIND, empty, fn);
}

function selectRows(db: SqliteDb, store: InboxStore, where: string, order: string): Row[] {
	return db
		.prepare(`SELECT ${cols()} FROM inbox_rows WHERE bot_slug = ? AND ${where} ORDER BY ${order}`)
		.all(store.slug)
		.map(toRow);
}

function rowTx(db: SqliteDb, store: InboxStore): RowTx {
	const slug = store.slug;
	const liveStmt = db.prepare(`SELECT ${cols()} FROM inbox_rows WHERE bot_slug = ? AND archived = 0 ORDER BY seq`);
	const byKeyStmt = db.prepare(`SELECT ${cols()} FROM inbox_rows WHERE bot_slug = ? AND key = ? ORDER BY archived, seq LIMIT 1`);
	const byIdStmt = db.prepare(`SELECT ${cols()} FROM inbox_rows WHERE bot_slug = ? AND archived = 0 AND id = ?`);
	const maxIdStmt = db.prepare("SELECT coalesce(max(id), 0) AS m FROM inbox_rows WHERE bot_slug = ?");
	const nextArchiveStmt = db.prepare("SELECT coalesce(max(archive_seq), 0) + 1 AS n FROM inbox_rows WHERE bot_slug = ? AND archived = 1");
	const insertStmt = db.prepare(insertSql());
	const archiveStmt = db.prepare("UPDATE inbox_rows SET archived = 1, state = 'done', note = ?, archive_seq = ? WHERE bot_slug = ? AND archived = 0 AND id = ?");
	const maxId = () => Number(maxIdStmt.get(slug)?.m);
	const nextArchiveSeq = () => Number(nextArchiveStmt.get(slug)?.n);
	const live = () => liveStmt.all(slug).map(toRow);
	// The row's card, in a savepoint: a card failure rolls back alone and the row write still commits [D6].
	const openCard = (id: string, row: Row, card?: Pick<AutoCardSpec, "kind" | "status">) => {
		if (!card && row.tag === "ask-wayne") {
			const folded = withCardSavepoint(db, "row-fold", () => foldAgentAsk(db, slug, id, row) ?? null);
			if (folded !== null) return;
		}
		const spec = rowCardSpec(slug, id, row, card);
		if (spec) withCardSavepoint(db, "row", () => upsertAutoCard(db, slug, spec));
	};
	return {
		live,
		byKey: (key) => {
			const r = byKeyStmt.get(slug, key);
			return r === undefined ? undefined : toRow(r);
		},
		insert: (row, archived, opts) => {
			const id = maxId() + 1;
			const seq = archived ? nextArchiveSeq() : null;
			insertStmt.run(slug, ...params({ ...row, id: String(id), state: archived ? "done" : row.state }), archived ? 1 : 0, seq);
			if (!archived) openCard(String(id), row, opts?.card);
			return String(id);
		},
		update: (id, change) => {
			const entries = Object.entries(change).filter(([, v]) => v !== undefined) as Array<[string, string]>;
			if (entries.length === 0) throw new InboxError("nothing to set");
			const sets = entries.map(([k]) => `${k} = ?`).join(", ");
			const r = db.prepare(`UPDATE inbox_rows SET ${sets} WHERE bot_slug = ? AND archived = 0 AND id = ?`).run(...entries.map(([, v]) => v), slug, Number(id));
			if (r.changes === 0) throw new InboxError(`no such live id: ${id}`);
			// `done --verdict waiting-user` turns a stopped session's row into Wayne's question: the card follows.
			if (change.tag === "ask-wayne") {
				const after = byIdStmt.get(slug, Number(id));
				if (after !== undefined && after !== null) openCard(id, toRow(after));
			}
		},
		archive: (ids, note) => {
			const want = new Set(ids);
			let seq = nextArchiveSeq();
			return live()
				.filter((row) => want.has(row.id))
				.map((row) => {
					const text = note?.(row) ?? row.note;
					archiveStmt.run(text, seq++, slug, Number(row.id));
					// Whichever of the seven callers asked, the row's card closes with it.
					withCardSavepoint(db, "row-close", () => closeAutoCard(db, slug, rowKey(slug, row.id)));
					if (row.tag === "ask-wayne") withCardSavepoint(db, "row-release", () => releaseAgentAsk(db, slug, row));
					return { ...row, state: "done", note: text };
				});
		},
	};
}

/** One write transaction over the bot's rows: the one-time import runs first, then `fn` inside `BEGIN IMMEDIATE … COMMIT`. `fn` also receives the connection, for callers that touch other tables of the same database in the same transaction. */
export function withRows<T>(store: InboxStore, fn: (tx: RowTx, db: SqliteDb) => T): T {
	return withBotChange(store, (db) => fn(rowTx(db, store), db));
}

/** Live rows in seq order; `[]` when the bot has no imported rows and no legacy sources. */
export function readLive(store: InboxStore): Row[] {
	return inboxErrors(() => withRowsRead(store, [], (db) => selectRows(db, store, "archived = 0", "seq")));
}

/** Archived rows in archive order; `[]` when the bot has no imported rows and no legacy sources. */
export function readArchive(store: InboxStore): Row[] {
	return inboxErrors(() => withRowsRead(store, [], (db) => selectRows(db, store, "archived = 1", "archive_seq")));
}

/**
 * The bot's live and archived row counts, read without touching anything: `bot rm`'s dry run and refusal read
 * this. An imported bot counts its rows in `inbox_rows`; an unimported bot's legacy sources are read directly,
 * so the one-time import never runs and the state database stays uncreated for a never-imported bot.
 */
export function peekRowCounts(store: InboxStore): { live: number; archive: number; imported: boolean } {
	return inboxErrors(() => {
		if (isImported(store, "rows")) {
			return withRead(
				store.root,
				{ live: 0, archive: 0, imported: true },
				(db) => ({
					live: selectRows(db, store, "archived = 0", "seq").length,
					archive: selectRows(db, store, "archived = 1", "archive_seq").length,
					imported: true,
				}),
				{ busyTimeoutMs: store.busyTimeoutMs },
			);
		}
		if (isSqliteFile(store.file("inbox.sqlite"))) return { ...legacySqliteCounts(store), imported: false };
		return {
			live: checkedRows(store, "ledger.tsv", true).length,
			archive: checkedRows(store, "archive.tsv", false).length,
			imported: false,
		};
	});
}

/**
 * A legacy `inbox.sqlite`'s live and archived row counts, through a read-only connection: peeking must not fold
 * the file's WAL or create side files, so unlike the import it never opens the database for writing. Lazy like
 * sqlite.ts's driver, so importing the inbox resolves no SQLite module.
 */
function legacySqliteCounts(store: InboxStore): { live: number; archive: number } {
	const DatabaseSync = process.getBuiltinModule?.("node:sqlite")?.DatabaseSync;
	if (!DatabaseSync) throw new InboxError("counting a legacy inbox.sqlite needs node:sqlite (node >= 22.13)");
	const db = new DatabaseSync(store.file("inbox.sqlite"), { readOnly: true });
	try {
		const count = (where: string): number => {
			const row = db.prepare(`SELECT COUNT(*) AS n FROM rows WHERE ${where}`).get() as { n?: number | bigint } | undefined;
			return Number(row?.n ?? 0);
		};
		return { live: count("archived = 0"), archive: count("archived = 1") };
	} finally {
		db.close();
	}
}

/** Rows of full history whose key starts with `prefix`, live first then archive order. */
export function rowsWithKeyPrefix(store: InboxStore, prefix: string): Row[] {
	const n = [...prefix].length;
	return inboxErrors(() =>
		withRowsRead(store, [], (db) =>
			db
				.prepare(`SELECT ${cols()} FROM inbox_rows WHERE bot_slug = ? AND substr(key, 1, ?) = ? ORDER BY archived, coalesce(archive_seq, seq)`)
				.all(store.slug, n, prefix)
				.map(toRow),
		),
	);
}

/** The subset of `keys` present anywhere in the bot's history. */
export function keysExist(store: InboxStore, keys: string[]): Set<string> {
	return inboxErrors(() =>
		withRowsRead(store, new Set<string>(), (db) => {
			const st = db.prepare("SELECT 1 AS hit FROM inbox_rows WHERE bot_slug = ? AND key = ? LIMIT 1");
			return new Set(keys.filter((k) => st.get(store.slug, k) !== undefined));
		}),
	);
}

/** The bot's max id, live only or over full history. */
export function maxId(store: InboxStore, which: "live" | "all"): number {
	return inboxErrors(() =>
		withRowsRead(store, 0, (db) =>
			Number(db.prepare(`SELECT coalesce(max(id), 0) AS m FROM inbox_rows WHERE bot_slug = ?${which === "live" ? " AND archived = 0" : ""}`).get(store.slug)?.m),
		),
	);
}

/** Rows of the bot whose searched columns hold every term (case-insensitive substring), newest first. */
export function search(store: InboxStore, q: SearchQuery): SearchResult {
	if (q.month !== undefined && !/^\d{4}-(0[1-9]|1[0-2])$/.test(q.month)) throw new InboxError("--month must be YYYY-MM");
	if (!Number.isInteger(q.limit) || q.limit < 0) throw new InboxError("--limit must be a whole number");
	const terms = q.terms.flatMap((t) => t.split(/\s+/)).filter((t) => t !== "");
	if (terms.length === 0 && q.month === undefined) throw new InboxError("search needs a term or --month");
	// Every condition is scoped to the bot; the trigram index matches substrings of three or more characters, shorter
	// terms scan the same columns inside the bot's rows.
	const where: string[] = ["bot_slug = ?"];
	const bound: SqlValue[] = [store.slug];
	const long = terms.filter((t) => [...t].length >= 3);
	if (long.length) {
		where.push("seq IN (SELECT rowid FROM inbox_rows_fts WHERE inbox_rows_fts MATCH ?)");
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
	const cond = `WHERE ${where.join(" AND ")}`;
	return inboxErrors(() =>
		withRowsRead(store, { rows: [], more: 0 }, (db) => {
			const total = Number(db.prepare(`SELECT count(*) AS n FROM inbox_rows ${cond}`).get(...bound)?.n);
			const rows = db
				.prepare(`SELECT ${cols()}, archived FROM inbox_rows ${cond} ORDER BY first_seen DESC, seq DESC LIMIT ?`)
				.all(...bound, q.limit === 0 ? -1 : q.limit);
			return { rows: rows.map((r) => ({ ...toRow(r), archived: String(r.archived) as "0" | "1" })), more: total - rows.length };
		}),
	);
}

/** Live rows (seq order) and archived rows (archive order) as the previous build's TSV files, into a directory holding neither. */
export function exportTsv(store: InboxStore, dir: string): { ledger: number; archive: number } {
	const liveFile = join(dir, "ledger.tsv");
	const doneFile = join(dir, "archive.tsv");
	if (existsSync(liveFile) || existsSync(doneFile)) throw new InboxError(`${dir} already holds ledger.tsv or archive.tsv`);
	const { live, done } = inboxErrors(() =>
		withRowsRead(store, { live: [] as Row[], done: [] as Row[] }, (db) => {
			db.exec("BEGIN");
			try {
				return { live: selectRows(db, store, "archived = 0", "seq"), done: selectRows(db, store, "archived = 1", "archive_seq") };
			} finally {
				db.exec("COMMIT");
		}
		}),
	);
	mkdirSync(dir, { recursive: true });
	writeFileSync(liveFile, formatTsv(live));
	writeFileSync(doneFile, formatTsv(done));
	return { ledger: live.length, archive: done.length };
}
