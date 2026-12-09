/**
 * The one-time import of a bot's legacy files into wayne-bot.sqlite, and the fence that stops an older build
 * writing beside it. One generic routine serves every kind; later units register their spec. The board's import
 * uses the same fence step.
 *
 * A source whose first line starts with `# moved to ` (a Wave 1 or Wave 2 tombstone) is already moved: neither
 * imported nor linked. A crash after the commit leaves the sources intact, and the next open finishes the fence.
 */
import { createHash } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, readSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import YAML, { type Document as YAMLDocument } from "yaml";
import { botsRoot } from "../bots/registry.ts";
import { InboxError, ledgerLockWaitMs, parseYaml, stamp, withLock, withRulesLock } from "../inbox/cli/ledger.ts";
import { openSqlite, type SqliteDb } from "../inbox/cli/sqlite.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import { openState, setBotImportHook, withRead, withWrite } from "./db.ts";

export type ImportKind = "rows" | "thens" | "cursors" | "agents" | "schedule" | "prs";

/** A step a test can throw from, to leave the import between its commit and its fence. */
export type ImportStep = "before-commit" | "after-commit" | "after-link" | "after-tombstone" | "after-rules";

export interface ImportOpts {
	onStep?: (step: ImportStep, file?: string) => void;
}

/** What one kind's insert wrote, printed and stored with the import record. */
export type Counts = Record<string, number>;

/** What a rules edit lifted out of rules.yaml. */
export interface RulesEdit {
	lifted: string[];
}

/** One kind's legacy files and how they become rows. Later units push their spec onto `KINDS`. */
export interface KindSpec<P = unknown> {
	kind: ImportKind;
	/** Store-relative lock files, taken in this order. */
	locks: string[];
	/** Store-relative source files. */
	sources: string[];
	read(store: InboxStore): P;
	/** Runs inside the caller's `BEGIN IMMEDIATE`. Inserts the payload and returns its counts. */
	insert(db: SqliteDb, store: InboxStore, payload: P): Counts;
	/** Present when the kind also rewrites rules.yaml after the fence. */
	rules?: (doc: YAMLDocument) => RulesEdit;
}

export interface ImportReport {
	kind: ImportKind;
	inserted: boolean;
	counts: Counts;
	files: Record<string, { sha256: string; bytes: number }>;
}

interface FileRecord {
	sha256: string;
	bytes: number;
}

interface ImportRecord {
	at: string;
	files: Record<string, FileRecord>;
	counts: Counts;
}

const BUSY = /database is locked|SQLITE_BUSY/;
const MOVED = "# moved to ";
const SQLITE_MAGIC = "SQLite format 3\0";
/** Run fields an older build writes onto a schedule job. */
const RUN_FIELDS = ["next_fire", "last", "last_ok", "fires", "streak", "backoff_until", "incident_row", "turn_fire", "backfill_since"];

/** Registered kinds, in the order `ensureBotImported` runs them. */
export const KINDS: KindSpec[] = [];

const memo = new Set<string>();

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The one-line tombstone that replaces a fenced source. */
export function tombstoneLine(name: string): string {
	return `# moved to wayne-bot.sqlite (see ${name}.migrated)`;
}

/** A Wave 1 or Wave 2 tombstone: the file is already moved. */
export function isMovedLine(line: string): boolean {
	return line.startsWith(MOVED);
}

/** The first line of a file, read without loading it whole. */
function firstLine(file: string): string | undefined {
	const fd = openSync(file, "r");
	try {
		const buf = Buffer.alloc(4096);
		const n = readSync(fd, buf, 0, buf.length, 0);
		if (n === 0) return "";
		return buf.subarray(0, n).toString("utf8").split("\n", 1)[0];
	} finally {
		closeSync(fd);
	}
}

function step(opts: ImportOpts | undefined, name: ImportStep, file?: string): void {
	opts?.onStep?.(name, file);
}

/** A source that is a SQLite file, so the import must fold its WAL before reading it. */
export function isSqliteFile(file: string): boolean {
	if (!existsSync(file)) return false;
	const fd = openSync(file, "r");
	try {
		const buf = Buffer.alloc(SQLITE_MAGIC.length);
		const n = readSync(fd, buf, 0, buf.length, 0);
		return n === SQLITE_MAGIC.length && buf.toString("utf8") === SQLITE_MAGIC;
	} finally {
		closeSync(fd);
	}
}

/**
 * Fold a legacy SQLite file's WAL into the file. Busy, or a mode that did not become "delete", means another
 * process holds it: an older build must be stopped before the import can fence the file.
 */
export function detachLegacySqlite(file: string): void {
	if (!existsSync(file)) return;
	const db = openSqlite(file);
	try {
		let mode: string | undefined;
		try {
			mode = String(Object.values(db.prepare("PRAGMA journal_mode=DELETE").get() ?? {})[0]);
		} catch (e) {
			if (!(e instanceof Error && BUSY.test(e.message))) throw e;
		}
		if (mode !== "delete") throw new InboxError(`${file} is open in another process; stop the sessions using this inbox and run again`);
	} finally {
		db.close();
	}
}

function importRow(store: InboxStore, kind: string): { record: string; fenced_at: string | null } | undefined {
	return withRead(store.root, undefined, (db) => {
		const row = db.prepare("SELECT record, fenced_at FROM bot_imports WHERE bot_slug = ? AND kind = ?").get(store.slug, kind);
		return row ? { record: String(row.record), fenced_at: row.fenced_at === null ? null : String(row.fenced_at) } : undefined;
	}, { busyTimeoutMs: store.busyTimeoutMs });
}

/** Whether this bot's kind already has an import record. */
export function isImported(store: InboxStore, kind: ImportKind): boolean {
	return importRow(store, kind) !== undefined;
}

function sourceMoved(file: string): boolean {
	if (!existsSync(file)) return false;
	const line = firstLine(file);
	return line !== undefined && isMovedLine(line);
}

/** A source rewritten in place, never tombstoned: rules.yaml stays the operator's policy file. */
function rulesSource(name: string): boolean {
	return name === "rules.yaml" || name.endsWith("/rules.yaml");
}

/** Fast path: the kind is recorded and every source is already a tombstone, gone, or was never there. */
function fenced(store: InboxStore, spec: KindSpec): boolean {
	const row = importRow(store, spec.kind);
	if (!row || row.fenced_at === null) return false;
	// A source the import recorded nothing for was absent then; absent now, it is still fenced. Without this a
	// later process sees the source missing, re-runs the import and reprints it.
	const recorded = (JSON.parse(row.record) as ImportRecord).files ?? {};
	return spec.sources.every((name) => {
		if (rulesSource(name)) return true;
		const file = store.file(name);
		if (!existsSync(file)) return !recorded[name];
		return sourceMoved(file);
	});
}

/** Record sha256 of the sources the fence will check. A missing or already-moved source has no record. */
function readSources(store: InboxStore, spec: KindSpec): { payload: unknown; files: Record<string, FileRecord> } {
	const files: Record<string, FileRecord> = {};
	for (const name of spec.sources) {
		const file = store.file(name);
		// Missing or already moved: no sha, and the fence leaves the file as it is.
		if (!existsSync(file) || sourceMoved(file)) continue;
		const bytes = readFileSync(file);
		files[name] = { sha256: sha256(bytes), bytes: bytes.length };
	}
	return { payload: spec.read(store), files };
}

/**
 * Fence one source file. Absent: write the tombstone, so an older build cannot create the file. A tombstone: skip.
 * Bytes that differ from the recorded sha fail naming the path and both hashes; the rows stay.
 */
export function fenceSource(file: string, recordedSha: string | undefined, opts?: ImportOpts): void {
	const name = basename(file);
	if (!existsSync(file)) {
		mkdirSync(file.slice(0, file.length - name.length), { recursive: true });
		writeTombstone(file, name);
		step(opts, "after-tombstone", file);
		return;
	}
	const line = firstLine(file);
	if (line !== undefined && isMovedLine(line)) return;
	const bytes = readFileSync(file);
	const sha = sha256(bytes);
	if (sha !== recordedSha)
		throw new InboxError(`${file} was written after the import into wayne-bot.sqlite (sha256 ${sha}, imported ${recordedSha ?? "none"}); merge it by hand or remove it`);
	const backup = `${file}.migrated`;
	if (existsSync(backup)) {
		if (sha256(readFileSync(backup)) !== sha) throw new InboxError(`${backup} exists and does not hold the bytes imported from ${name}; move it aside`);
	} else {
		linkSync(file, backup);
	}
	step(opts, "after-link", file);
	writeTombstone(file, name);
	step(opts, "after-tombstone", file);
}

function writeTombstone(file: string, name: string): void {
	const tmp = `${file}.${process.pid}.tmp`;
	writeFileSync(tmp, `${tombstoneLine(name)}\n`);
	renameSync(tmp, file);
}

/**
 * Rewrite rules.yaml under its lock. `edit` deletes the keys and items the kind lifted; comments outside those
 * nodes stay, because the document keeps them. A no-op is an edit that removes no node, compared on the parsed
 * value, so a reserialize that only changes formatting writes nothing. The first rewrite that removes a node links the original bytes as
 * `rules.yaml.migrated` and later rewrites keep that link, so two kinds can each remove their own key.
 */
export function rewriteRules(store: InboxStore, edit: (doc: YAMLDocument) => RulesEdit, opts?: ImportOpts): RulesEdit {
	return withRulesLock(store, () => {
		const file = store.file("rules.yaml");
		if (!existsSync(file)) return { lifted: [] };
		const before = readFileSync(file);
		const doc = YAML.parseDocument(before.toString("utf8"));
		const nodes = () => JSON.stringify(doc.toJS());
		const beforeNodes = nodes();
		const result = edit(doc);
		// A reserialize that only changes formatting is not a rewrite: the operator's bytes stay.
		if (nodes() === beforeNodes) return result;
		const backup = `${file}.migrated`;
		if (!existsSync(backup)) linkSync(file, backup);
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, doc.toString());
		renameSync(tmp, file);
		step(opts, "after-rules", file);
		return result;
	});
}

function countsText(counts: Counts): string {
	return Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(", ");
}

/**
 * Import one kind once, then fence its sources. The fast path returns when the kind is imported and every source
 * is a tombstone or absent. Otherwise the legacy locks are taken, SQLite sources are detached, and one
 * `BEGIN IMMEDIATE` inserts the rows and the record; the fence runs after that transaction closes.
 */
export function importKind(store: InboxStore, spec: KindSpec, opts?: ImportOpts): ImportReport {
	if (fenced(store, spec)) {
		const row = importRow(store, spec.kind);
		const record = JSON.parse(row?.record ?? "{}") as ImportRecord;
		return { kind: spec.kind, inserted: false, counts: record.counts ?? {}, files: record.files ?? {} };
	}
	const locks = spec.locks.map((name) => store.file(name));
	const take = (i: number): ImportReport => {
		if (i === locks.length) return importLocked(store, spec, opts);
		// A lock in a missing subdirectory (e.g. cursors/ on an empty inbox) has no writer holding it; creating the
		// directory just to create and unlink a lock file would leave an empty legacy directory behind.
		if (!existsSync(dirname(locks[i]))) return take(i + 1);
		return withLock(locks[i], ledgerLockWaitMs(), () => take(i + 1));
	};
	return take(0);
}

function importLocked(store: InboxStore, spec: KindSpec, opts?: ImportOpts): ImportReport {
	for (const name of spec.sources) {
		const file = store.file(name);
		if (isSqliteFile(file)) detachLegacySqlite(file);
	}
	const { payload, files } = readSources(store, spec);
	step(opts, "before-commit");
	let inserted = false;
	let counts: Counts = {};
	withWrite(store.root, (db) => {
		const existing = db.prepare("SELECT record FROM bot_imports WHERE bot_slug = ? AND kind = ?").get(store.slug, spec.kind);
		if (existing) {
			const record = JSON.parse(String(existing.record)) as ImportRecord;
			counts = record.counts;
			return;
		}
		counts = spec.insert(db, store, payload);
		const record: ImportRecord = { at: stamp(new Date(), true), files, counts };
		db.prepare("INSERT INTO bot_imports (bot_slug, kind, record) VALUES (?, ?, ?)").run(store.slug, spec.kind, JSON.stringify(record));
		inserted = true;
	}, { busyTimeoutMs: store.busyTimeoutMs });
	step(opts, "after-commit");
	// An import that found nothing is not news: a bot whose legacy files were never there would otherwise announce
	// "imported 0" on its first access, and a tool surfaces that stderr line as a warning.
	if (inserted && Object.values(counts).some((n) => n > 0)) process.stderr.write(`imported ${store.slug} ${spec.kind}: ${countsText(counts)}\n`);
	const recorded = importRow(store, spec.kind);
	const record = JSON.parse(recorded?.record ?? "{}") as ImportRecord;
	for (const name of spec.sources) {
		// rules.yaml is the operator's policy file: the kind's rules edit rewrites it, a tombstone would drop every rule.
		if (rulesSource(name)) continue;
		// Already moved, or never there: the fence leaves it. A source that existed at import time keeps its recorded
		// sha, so one deleted since is still re-tombstoned. Writing a tombstone for a source that was never there
		// would make the next process see it absent, fail the fast path and import the bot again.
		if ((sourceMoved(store.file(name)) || !existsSync(store.file(name))) && !record.files?.[name]) continue;
		fenceSource(store.file(name), record.files?.[name]?.sha256, opts);
	}
	if (spec.rules) rewriteRules(store, spec.rules, opts);
	withWrite(store.root, (db) => {
		db.prepare("UPDATE bot_imports SET fenced_at = ? WHERE bot_slug = ? AND kind = ? AND fenced_at IS NULL").run(stamp(new Date(), true), store.slug, spec.kind);
	}, { busyTimeoutMs: store.busyTimeoutMs });
	return { kind: spec.kind, inserted, counts, files: record.files ?? files };
}

/** Register a kind. A kind registered twice keeps its first spec: later units register once, at module load. */
export function registerKind(spec: KindSpec): void {
	if (KINDS.some((k) => k.kind === spec.kind)) return;
	KINDS.push(spec);
}

const KIND_ORDER: ImportKind[] = ["rows", "thens", "cursors", "agents", "schedule", "prs"];

/** The kinds this build imported and fenced for the bot: their `bot_imports.fenced_at` is set. */
function fencedKinds(store: InboxStore): Set<string> {
	return withRead(store.root, new Set<string>(), (db) => {
		const rows = db.prepare("SELECT kind FROM bot_imports WHERE bot_slug = ? AND fenced_at IS NOT NULL").all(store.slug);
		return new Set(rows.map((row) => String(row.kind)));
	}, { busyTimeoutMs: store.busyTimeoutMs });
}

/**
 * A fenced source that exists again with other bytes was rebuilt by an older build that had read it before the
 * import and never saw the tombstone: its atomic rename landed over it after the fence. Every bot-scoped access
 * fails naming the file until that build's sessions are stopped and the file deleted; the database keeps the
 * imported value, and events the older build already polled are deduplicated by key when they come around again.
 */
export function assertFencedSources(store: InboxStore): void {
	if (KINDS.length === 0) return;
	const done = fencedKinds(store);
	for (const spec of KINDS) {
		if (!done.has(spec.kind)) continue;
		for (const name of spec.sources) {
			// rules.yaml is the operator's policy file: rewritten in place, never fenced.
			if (rulesSource(name)) continue;
			const file = store.file(name);
			if (existsSync(file) && !sourceMoved(file))
				throw new InboxError(`${file} was rewritten by an older wayne-bot build after the import into wayne-bot.sqlite; stop that build's sessions, delete ${file} (the database keeps the imported value; later events are polled again and deduplicated by key), and retry`);
		}
	}
}

/**
 * Import every registered kind for this bot, in kind order, and remember the bot once all of them are imported
 * and fenced. A memo hit skips the imports but still checks the fenced sources: an older build that rebuilt one
 * fails the access, and the check also runs before the sha fence can misread the rebuilt bytes as a change.
 */
export function ensureBotImported(store: InboxStore, opts?: ImportOpts): void {
	assertFencedSources(store);
	const key = `${store.root}\0${store.slug}`;
	if (memo.has(key)) return;
	const ordered = [...KINDS].sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
	for (const spec of ordered) importKind(store, spec, opts);
	if (ordered.length > 0 && ordered.every((spec) => fenced(store, spec))) memo.add(key);
}

/**
 * Once `agents` or `schedule` is imported, a rules.yaml that again holds that runtime state was written by an
 * older build that missed the fence. The reading verb fails naming the file, the key and the remedy.
 */
export function assertNoStrayRuntime(store: InboxStore): void {
	const file = store.file("rules.yaml");
	if (!existsSync(file)) return;
	const data = parseYaml(readFileSync(file, "utf8")) ?? {};
	if (typeof data !== "object" || Array.isArray(data)) return;
	const doc = data as Record<string, unknown>;
	const stray: string[] = [];
	if (isImported(store, "agents") && "agent_watch" in doc) stray.push("agent_watch");
	if (isImported(store, "schedule") && Array.isArray(doc.schedule)) {
		for (const job of doc.schedule) {
			if (typeof job !== "object" || job === null) continue;
			for (const field of RUN_FIELDS) if (field in job) stray.push(`schedule.${field}`);
		}
	}
	if (stray.length === 0) return;
	const key = stray[0];
	throw new InboxError(`${file}: ${key} holds runtime state written by an older build; re-add each agent watch with \`inbox agent add\` (or drop it) and delete the key; compare with rules.yaml.migrated`);
}

export interface BoardImportReport {
	inserted: boolean;
	counts: { cards: number; comments: number; events: number; wakes: number };
	sha256: string;
}

interface BoardImportRecord {
	at: string;
	sha256: string;
	bytes: number;
	counts: { cards: number; comments: number; events: number; wakes: number };
}

function boardImportRecord(root: string, busyTimeoutMs?: number): BoardImportRecord | undefined {
	return withRead(
		root,
		undefined,
		(db) => {
			const row = db.prepare("SELECT v FROM meta WHERE k = 'board_import'").get();
			return row ? (JSON.parse(String(row.v)) as BoardImportRecord) : undefined;
		},
		{ busyTimeoutMs },
	);
}

/**
 * Import `<root>/board.sqlite` once into `wayne-bot.sqlite`, preserving all IDs and `sqlite_sequence`,
 * then fence it with `.migrated` and a tombstone. If already committed but not yet fenced, finishes the
 * fence without importing again. Missing legacy file records nothing.
 */
export function importLegacyBoard(
	root = botsRoot(),
	opts?: ImportOpts & { busyTimeoutMs?: number },
): BoardImportReport | undefined {
	const legacy = join(root, "board.sqlite");
	if (sourceMoved(legacy)) return undefined;
	const existing = boardImportRecord(root, opts?.busyTimeoutMs);
	if (existing) {
		fenceSource(legacy, existing.sha256, opts);
		return { inserted: false, counts: existing.counts, sha256: existing.sha256 };
	}
	if (!isSqliteFile(legacy)) return undefined;
	return withLock(`${legacy}.lock`, ledgerLockWaitMs(), () => {
		if (sourceMoved(legacy)) return undefined;
		const lockedExisting = boardImportRecord(root, opts?.busyTimeoutMs);
		if (lockedExisting) {
			fenceSource(legacy, lockedExisting.sha256, opts);
			return { inserted: false, counts: lockedExisting.counts, sha256: lockedExisting.sha256 };
		}
		if (!isSqliteFile(legacy)) return undefined;
		detachLegacySqlite(legacy);
		const bytes = readFileSync(legacy);
		const sha = sha256(bytes);
		step(opts, "before-commit");
		let inserted = false;
		let counts = { cards: 0, comments: 0, events: 0, wakes: 0 };
		let recordedSha = sha;
		const db = openState(root, { write: true, busyTimeoutMs: opts?.busyTimeoutMs }) as SqliteDb;
		try {
			db.prepare("ATTACH DATABASE ? AS legacy_board").run(legacy);
			try {
				db.exec("BEGIN IMMEDIATE");
				try {
					const again = db.prepare("SELECT v FROM meta WHERE k = 'board_import'").get();
					if (again) {
						const rec = JSON.parse(String(again.v)) as BoardImportRecord;
						counts = rec.counts;
						recordedSha = rec.sha256;
					} else {
						const cards = db
							.prepare(
								"INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at) SELECT id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at FROM legacy_board.cards",
							)
							.run().changes;
						const comments = db
							.prepare(
								"INSERT INTO board_comments (id, card_id, author, body, mentions, created_at) SELECT id, card_id, author, body, mentions, created_at FROM legacy_board.comments",
							)
							.run().changes;
						const events = db
							.prepare(
								"INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) SELECT id, card_id, kind, actor, comment_id, payload, created_at FROM legacy_board.board_events",
							)
							.run().changes;
						const wakes = db
							.prepare(
								"INSERT INTO board_wakes (id, event_id, target_bot, card_id, created_at, delivered_at) SELECT id, event_id, target_bot, card_id, created_at, delivered_at FROM legacy_board.wakes",
							)
							.run().changes;
						const hasLegacySeq =
							db.prepare("SELECT name FROM legacy_board.sqlite_master WHERE type = 'table' AND name = 'sqlite_sequence'").get() !== undefined;
						for (const [oldTable, newTable] of [
							["cards", "board_cards"],
							["comments", "board_comments"],
							["board_events", "board_events"],
							["wakes", "board_wakes"],
						] as const) {
							const legacySeq = hasLegacySeq
								? Number(db.prepare("SELECT seq FROM legacy_board.sqlite_sequence WHERE name = ?").get(oldTable)?.seq ?? 0)
								: 0;
							const maxId = Number(db.prepare(`SELECT COALESCE(MAX(id), 0) AS m FROM main.${newTable}`).get()?.m ?? 0);
							const seq = Math.max(legacySeq, maxId);
							if (seq > 0) {
								db.prepare("DELETE FROM main.sqlite_sequence WHERE name = ?").run(newTable);
								db.prepare("INSERT INTO main.sqlite_sequence (name, seq) VALUES (?, ?)").run(newTable, seq);
							}
						}
						counts = { cards, comments, events, wakes };
						const record: BoardImportRecord = {
							at: stamp(new Date(), true),
							sha256: sha,
							bytes: bytes.length,
							counts,
						};
						db.prepare("INSERT INTO meta (k, v) VALUES ('board_import', ?)").run(JSON.stringify(record));
						inserted = true;
					}
					db.exec("COMMIT");
				} catch (e) {
					db.exec("ROLLBACK");
					throw e;
				}
			} finally {
				db.exec("DETACH DATABASE legacy_board");
			}
		} finally {
			db.close();
		}
		step(opts, "after-commit");
		if (inserted) process.stderr.write(`imported board: ${countsText(counts)}\n`);
		fenceSource(legacy, recordedSha, opts);
		return { inserted, counts, sha256: recordedSha };
	});
}

setBotImportHook(ensureBotImported);
