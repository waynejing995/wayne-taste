/**
 * The one-time import of a bot's legacy files into wayne-bot.sqlite, and the fence that stops an older build
 * writing beside it. One generic routine serves every kind; later units register their spec. The board's import
 * uses the same fence step.
 *
 * A source whose first line starts with `# moved to ` (a Wave 1 or Wave 2 tombstone) is already moved: neither
 * imported nor linked. A crash after the commit leaves the sources intact, and the next open finishes the fence.
 */
import { createHash } from "node:crypto";
import { closeSync, copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import YAML, { isMap, isSeq, YAMLMap, YAMLSeq, type Document as YAMLDocument } from "yaml";
import { BotConfigError, type BotProfile, botsRoot, findBot, listBots } from "../bots/registry.ts";
import { InboxError, ledgerLockWaitMs, parseYaml, stamp, withLock, withRulesLock } from "../inbox/cli/ledger.ts";
import { openSqlite, type SqliteDb } from "../inbox/cli/sqlite.ts";
import { inboxOwner, openStore, storeForBot, type InboxStore } from "../inbox/cli/store.ts";
import { getCursor, JSON_CURSORS, LEGACY_CURSOR_FILES, type CursorName } from "./cursors.ts";
import { inboxErrors, openState, SCHEMA_VERSION, setBotImportHook, setRekeyHook, stateDbPath, withBotRead, withRead, withWrite } from "./db.ts";
import { exportTsv } from "./rows.ts";
import { RUN_FIELDS, runStates } from "./schedule.ts";
import { listThens } from "./thens.ts";
import { canonicalTriple, isCanonicalTriple, listAgentWatches, listPrWatches, scanPlace } from "./watches.ts";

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
/**
 * Registered kinds, in the order `ensureBotImported` runs them.
 * `var` + `??=`: state/rows.ts et al. call `registerKind` while circular ESM evaluation may still be walking back here.
 */
export var KINDS: KindSpec[];
KINDS ??= [];

/** `var`: `registerKind` reads it while circular ESM evaluation may still be walking back here, so it is set there. */
var KIND_ORDER: ImportKind[];

var memo: Set<string>;
memo ??= new Set<string>();

const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");

/** The one-line tombstone that replaces a fenced source. */
export function tombstoneLine(name: string): string {
	return `# moved to wayne-bot.sqlite (see ${name}.migrated)`;
}

/** A Wave 1 or Wave 2 tombstone: the file is already moved. */
export function isMovedLine(line: string): boolean {
	return line.startsWith(MOVED);
}

/** A legacy source file, unless it is missing or already a tombstone. */
export function readLegacyFile(store: InboxStore, rel: string): { file: string; text: string } | undefined {
	const file = store.file(rel);
	if (!existsSync(file)) return undefined;
	const text = readFileSync(file, "utf8");
	if (isMovedLine(text.split("\n", 1)[0] ?? "")) return undefined;
	return { file, text };
}

/** `text` as JSON; a parse error names the file. */
export function parseLegacyJson(file: string, text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (e) {
		throw new InboxError(`${file}: ${(e as Error).message}`);
	}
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

/**
 * A read of one kind: `empty` when no source file exists and the kind is not imported (so the read creates
 * nothing), otherwise the bot's partition after its one-time import. A driver failure becomes an InboxError.
 */
export function readKind<T>(store: InboxStore, spec: KindSpec, empty: T, fn: (db: SqliteDb) => T): T {
	return inboxErrors(() => {
		if (!spec.sources.some((name) => existsSync(store.file(name))) && !isImported(store, spec.kind)) return empty;
		return withBotRead(store, empty, fn);
	});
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

/** The stored import record, or an empty one when the row holds none. */
function recordOf(row: { record: string } | undefined): ImportRecord {
	return JSON.parse(row?.record ?? "{}") as ImportRecord;
}

/** Fast path: the kind is recorded and every source is already a tombstone, gone, or was never there. */
function fenced(store: InboxStore, spec: KindSpec): ImportRecord | undefined {
	const row = importRow(store, spec.kind);
	if (!row || row.fenced_at === null) return undefined;
	// A source the import recorded nothing for was absent then; absent now, it is still fenced. Without this a
	// later process sees the source missing, re-runs the import and reprints it.
	const record = recordOf(row);
	const recorded = record.files ?? {};
	const done = spec.sources.every((name) => {
		if (rulesSource(name)) return true;
		const file = store.file(name);
		if (!existsSync(file)) return !recorded[name];
		return sourceMoved(file);
	});
	return done ? record : undefined;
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
		// An empty or comment-only rules.yaml holds no runtime list to lift.
		if (doc.contents === null) return { lifted: [] };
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
	const recorded = fenced(store, spec);
	if (recorded) return { kind: spec.kind, inserted: false, counts: recorded.counts ?? {}, files: recorded.files ?? {} };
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
			const record = recordOf(existing);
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
	const record = recordOf(recorded);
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
	KINDS ??= [];
	KIND_ORDER ??= ["rows", "thens", "cursors", "agents", "schedule", "prs"];
	if (KINDS.some((k) => k.kind === spec.kind)) return;
	// Kept in kind order, so every reader walks KINDS without sorting.
	const at = KINDS.findIndex((k) => KIND_ORDER.indexOf(k.kind) > KIND_ORDER.indexOf(spec.kind));
	if (at === -1) KINDS.push(spec);
	else KINDS.splice(at, 0, spec);
}

/** The kinds this build imported and fenced for the bot: their `bot_imports.fenced_at` is set. */
function fencedKinds(store: InboxStore): Set<string> {
	return withRead(store.root, new Set<string>(), (db) => {
		const rows = db.prepare("SELECT kind FROM bot_imports WHERE bot_slug = ? AND fenced_at IS NOT NULL").all(store.slug);
		return new Set(rows.map((row) => String(row.kind)));
	}, { busyTimeoutMs: store.busyTimeoutMs });
}

function strayPath(file: string): string {
	const ts = stamp(new Date(), true).replace(/[-:]/g, "").replace(" ", "T");
	const base = `${file}.stray-${ts}`;
	if (!existsSync(base)) return base;
	const withPid = `${base}.${process.pid}`;
	if (!existsSync(withPid)) return withPid;
	let n = 1;
	while (existsSync(`${withPid}.${n}`)) n++;
	return `${withPid}.${n}`;
}

/**
 * A fenced source that exists again with other bytes was rebuilt by an older build that had read it before the
 * import and never saw the tombstone: its atomic rename landed over it after the fence. For `cursors` sources,
 * the rewritten file is moved aside to `<file>.stray-<stamp>`, the tombstone is written back, and one stderr
 * warning is printed while the database keeps the imported cursor. Every other kind still fails the access
 * naming the file until that build's sessions are stopped and the file deleted.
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
			if (existsSync(file) && !sourceMoved(file)) {
				if (spec.kind === "cursors") {
					const stray = strayPath(file);
					renameSync(file, stray);
					writeTombstone(file, basename(file));
					process.stderr.write(
						`warning: ${file} was rewritten by an older wayne-bot build after the import; kept as ${stray}; the database keeps the imported cursor\n`,
					);
					continue;
				}
				throw new InboxError(`${file} was rewritten by an older wayne-bot build after the import into wayne-bot.sqlite; stop that build's sessions, delete ${file} (the database keeps the imported value; later events are polled again and deduplicated by key), and retry`);
			}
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
	memo ??= new Set<string>();
	const key = `${store.root}\0${store.slug}`;
	if (memo.has(key)) return;
	const ordered = KINDS;
	for (const spec of ordered) importKind(store, spec, opts);
	if (ordered.length > 0 && ordered.every((spec) => fenced(store, spec) !== undefined)) memo.add(key);
}

interface StrayRuntime {
	agents: boolean;
	schedule: boolean;
	keys: string[];
}

/** Printed once per process for the same rules.yaml and key set, so a 15 s heartbeat does not repeat it. */
const strayWarned = new Set<string>();

/**
 * The runtime keys an imported `agents` or `schedule` kind no longer owns. Empty when the kind is not imported,
 * or when rules.yaml holds none of them: a reader ignores those keys, and only `stripStrayRuntime` removes them.
 */
function strayRuntime(store: InboxStore): StrayRuntime | undefined {
	const file = store.file("rules.yaml");
	if (!existsSync(file)) return undefined;
	const data = parseYaml(readFileSync(file, "utf8")) ?? {};
	if (!isObj(data)) return undefined;
	const doc = YAML.parseDocument(readFileSync(file, "utf8"));
	const agents = isImported(store, "agents") && "agent_watch" in data;
	const schedule = isImported(store, "schedule");
	const keys: string[] = [];
	if (agents) keys.push(...(KINDS.find((k) => k.kind === "agents")?.rules?.(doc).lifted ?? []));
	if (schedule) keys.push(...(KINDS.find((k) => k.kind === "schedule")?.rules?.(doc).lifted ?? []));
	const unique = [...new Set(keys)];
	return unique.length > 0 ? { agents, schedule, keys: unique } : undefined;
}

/**
 * Once `agents` or `schedule` is imported, a rules.yaml that again holds that runtime state was written by an
 * older build that missed the fence. The reader ignores those keys (the database keeps agent watches and run
 * state) and prints one stderr warning naming the file, the keys, and `bin/bot db import`. It writes nothing:
 * a runtime read must not rewrite rules.yaml. The same file and key set warns once per process.
 */
export function assertNoStrayRuntime(store: InboxStore): void {
	const found = strayRuntime(store);
	if (!found) return;
	const file = store.file("rules.yaml");
	const mark = `${file}\0${found.keys.join(",")}`;
	if (strayWarned.has(mark)) return;
	strayWarned.add(mark);
	process.stderr.write(
		`warning: ${file} holds runtime state (${found.keys.join(", ")}) written by an older wayne-bot build; ignored, the database keeps that state; bin/bot db import ${store.slug} strips it once every session runs the new build\n`,
	);
}

/**
 * Strip stray `agent_watch` and schedule run fields an older build wrote back after the import. Copies the
 * current rules.yaml bytes to `rules.yaml.stray-<stamp>`, then strips those keys through `rewriteRules`
 * (keeping comments, other rules, and any existing `rules.yaml.migrated`) and prints one stderr warning naming
 * the file, the stripped keys, and the kept copy. A dry run reports the keys and writes nothing. Only
 * `importAll` calls this: a runtime read never does.
 */
function stripStrayRuntime(store: InboxStore, dryRun: boolean): string | undefined {
	const found = strayRuntime(store);
	if (!found) return undefined;
	const file = store.file("rules.yaml");
	const keys = found.keys.join(", ");
	if (dryRun) return `${store.slug}: would strip ${keys} from rules.yaml`;
	return withRulesLock(store, () => {
		const again = strayRuntime(store);
		if (!again) return undefined;
		const stray = strayPath(file);
		copyFileSync(file, stray);
		const edit = rewriteRules(store, (doc) => {
			const lifted: string[] = [];
			for (const kind of ["agents", "schedule"] as const) {
				if (!again[kind]) continue;
				const res = KINDS.find((k) => k.kind === kind)?.rules?.(doc);
				if (res) lifted.push(...res.lifted);
			}
			return { lifted };
		});
		const stripped = [...new Set(edit.lifted)];
		if (stripped.length === 0) {
			rmSync(stray, { force: true });
			return undefined;
		}
		process.stderr.write(
			`warning: ${file} held runtime state (${stripped.join(", ")}) written by an older wayne-bot build; kept as ${stray} and stripped; the database keeps the imported state\n`,
		);
		return `${store.slug}: stripped ${stripped.join(", ")} from rules.yaml`;
	});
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

function copySqliteForDryRead(file: string, tmpDir: string): string {
	const dst = join(tmpDir, basename(file));
	copyFileSync(file, dst);
	for (const ext of ["-wal", "-shm"]) if (existsSync(`${file}${ext}`)) copyFileSync(`${file}${ext}`, `${dst}${ext}`);
	return dst;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function scanPlaceUnlifted(items: unknown[], beforeLift: boolean): Array<{ number: number; reason: string }> {
	// Before the lift, the rules that stay are exactly what the lift scan leaves.
	if (beforeLift) return scanPlace(items).left;
	const numberAt = (item: unknown): number | undefined => {
		if (typeof item !== "object" || item === null || Array.isArray(item)) return undefined;
		const when = (item as Record<string, unknown>).when;
		if (typeof when !== "object" || when === null || Array.isArray(when)) return undefined;
		const n = (when as Record<string, unknown>).number;
		return n === undefined || n === null || n === "" ? undefined : Number(n);
	};
	let end = 0;
	while (end < items.length && numberAt(items[end]) !== undefined) end++;
	const left: Array<{ number: number; reason: string }> = [];
	for (let i = 0; i < end; i++) {
		const n = numberAt(items[i]) as number;
		if (!left.some((l) => l.number === n)) left.push({ number: n, reason: "not the canonical watch rules" });
	}
	for (let i = end; i < items.length; i++) {
		const n = numberAt(items[i]);
		if (n !== undefined && !left.some((l) => l.number === n)) left.push({ number: n, reason: "a rule without `number` sits above it" });
	}
	return left;
}

function unliftedPrRules(store: InboxStore, beforeLift: boolean): Array<{ place: string; number: number; reason: string }> {
	const file = store.file("rules.yaml");
	if (!existsSync(file)) return [];
	const data = parseYaml(readFileSync(file, "utf8")) ?? {};
	if (!isObj(data) || !isObj(data.github)) return [];
	const out: Array<{ place: string; number: number; reason: string }> = [];
	for (const [place, list] of Object.entries(data.github)) {
		if (!Array.isArray(list)) continue;
		for (const l of scanPlaceUnlifted(list, beforeLift)) out.push({ place, ...l });
	}
	return out;
}

function dryReadCounts(store: InboxStore, spec: KindSpec): Counts {
	let payload: unknown;
	if (spec.kind === "rows" && isSqliteFile(store.file("inbox.sqlite"))) {
		const tmpDir = mkdtempSync(join(tmpdir(), "wb-dry-rows-"));
		try {
			copySqliteForDryRead(store.file("inbox.sqlite"), tmpDir);
			payload = spec.read(openStore(tmpDir, store.slug, store.root));
		} finally {
			rmSync(tmpDir, { recursive: true, force: true });
		}
	} else {
		payload = spec.read(store);
	}
	if (spec.kind === "rows") {
		const p = payload as { live: unknown[]; archive: unknown[] };
		return { live: p.live.length, archive: p.archive.length };
	}
	return { [spec.kind]: Array.isArray(payload) ? payload.length : 0 };
}

function dryReadBoardCounts(legacy: string): { cards: number; comments: number; events: number; wakes: number } {
	const tmpDir = mkdtempSync(join(tmpdir(), "wb-dry-board-"));
	try {
		const tmpFile = copySqliteForDryRead(legacy, tmpDir);
		detachLegacySqlite(tmpFile);
		const db = openSqlite(tmpFile);
		try {
			const count = (t: string) => Number(db.prepare(`SELECT count(*) AS n FROM ${t}`).get()?.n ?? 0);
			return { cards: count("cards"), comments: count("comments"), events: count("board_events"), wakes: count("wakes") };
		} finally {
			db.close();
		}
	} finally {
		rmSync(tmpDir, { recursive: true, force: true });
	}
}

/** Unique owner stores for all (enabled or disabled) profiles under `root`, or the named `slugs`. */
export function resolveImportTargets(root = botsRoot(), slugs?: string[]): InboxStore[] {
	let profiles: BotProfile[];
	if (slugs && slugs.length > 0) {
		profiles = slugs.map((s) => findBot(s, root));
	} else {
		const listed = listBots(root);
		for (const entry of listed) if (entry instanceof BotConfigError) throw entry;
		profiles = listed as BotProfile[];
	}
	const seen = new Set<string>();
	const stores: InboxStore[] = [];
	for (const bot of profiles) {
		const store = storeForBot(bot);
		if (seen.has(store.slug)) continue;
		seen.add(store.slug);
		stores.push(store);
	}
	return stores;
}

/**
 * Import the board and every bot's legacy state under `root` (owner-deduped across enabled and disabled
 * profiles), in kind order. `--dry-run` reads sources and reports counts without writing anything.
 */
export function importAll(root = botsRoot(), opts: { dryRun?: boolean; slugs?: string[] } = {}): string {
	const stores = resolveImportTargets(root, opts.slugs);
	const ordered = KINDS;
	const lines: string[] = [];
	const unlifted: string[] = [];
	const legacyBoard = join(root, "board.sqlite");
	if (opts.dryRun) {
		if (!sourceMoved(legacyBoard)) {
			const rec = boardImportRecord(root);
			if (rec) lines.push(`board: already imported (${countsText(rec.counts)})`);
			else if (isSqliteFile(legacyBoard)) lines.push(`board: would import (${countsText(dryReadBoardCounts(legacyBoard))})`);
		}
	} else if (boardImportRecord(root) || (!sourceMoved(legacyBoard) && isSqliteFile(legacyBoard))) {
		const rep = importLegacyBoard(root);
		if (rep) lines.push(`board: ${rep.inserted ? "imported" : "already imported"} (${countsText(rep.counts)})`);
	}
	for (const store of stores) {
		if (opts.dryRun) {
			for (const spec of ordered) {
				const rec = fenced(store, spec);
				if (rec) {
					lines.push(`${store.slug} ${spec.kind}: already imported (${countsText(rec.counts ?? {})})`);
				} else {
					const counts = dryReadCounts(store, spec);
					lines.push(`${store.slug} ${spec.kind}: would import (${countsText(counts)})`);
				}
			}
			const stray = stripStrayRuntime(store, true);
			if (stray) lines.push(stray);
			for (const l of unliftedPrRules(store, !isImported(store, "prs")))
				unlifted.push(`unlifted ${store.slug} ${l.place}#${l.number}: ${l.reason}`);
		} else {
			assertFencedSources(store);
			for (const spec of ordered) {
				const rep = importKind(store, spec);
				lines.push(`${store.slug} ${spec.kind}: ${rep.inserted ? "imported" : "already imported"} (${countsText(rep.counts)})`);
			}
			const stray = stripStrayRuntime(store, false);
			if (stray) lines.push(stray);
			for (const l of unliftedPrRules(store, false))
				unlifted.push(`unlifted ${store.slug} ${l.place}#${l.number}: ${l.reason}`);
		}
	}
	lines.push(...unlifted);
	return lines.length > 0 ? lines.join("\n") : `no bots under ${root}`;
}

function rulesRuntimeFlags(store: InboxStore): string[] {
	const file = store.file("rules.yaml");
	if (!existsSync(file)) return [];
	const data = parseYaml(readFileSync(file, "utf8")) ?? {};
	if (!isObj(data)) return [];
	const out: string[] = [];
	// Before the kind is imported these keys are the legacy source, not a stray write-back.
	if (isImported(store, "agents") && Array.isArray(data.agent_watch) && data.agent_watch.length > 0) out.push("rules.yaml:agent_watch");
	if (isImported(store, "schedule") && Array.isArray(data.schedule)) {
		const hasRun = data.schedule.some((j) => isObj(j) && RUN_FIELDS.some((f) => f in j));
		if (hasRun) out.push("rules.yaml:schedule");
	}
	if (!isImported(store, "prs") && isObj(data.github)) {
		const hasTriples = Object.values(data.github).some((list) => {
			if (!Array.isArray(list)) return false;
			let end = 0;
			while (end < list.length && isObj(list[end]) && isObj((list[end] as Record<string, unknown>).when) && ((list[end] as Record<string, unknown>).when as Record<string, unknown>).number !== undefined) end++;
			if (end === 0) return false;
			const groups = new Map<number, unknown[]>();
			for (let i = 0; i < end; i++) {
				const n = Number(((list[i] as Record<string, unknown>).when as Record<string, unknown>).number);
				(groups.get(n) ?? groups.set(n, []).get(n)!).push(list[i]);
			}
			return [...groups.entries()].some(([n, g]) => isCanonicalTriple(g, n, isObj(g[0]) ? String(g[0].owner ?? "") : ""));
		});
		if (hasTriples) out.push("rules.yaml:prs");
	}
	return out;
}

/** Schema version, board import status, and per-bot imported kinds with counts and unfenced legacy files. */
export function status(root = botsRoot()): string {
	const version = withRead(root, undefined, (db) => Number(db.prepare("PRAGMA user_version").get()?.user_version));
	const expected = String(SCHEMA_VERSION);
	const lines = [
		version === undefined
			? `schema version: none (${stateDbPath(root)})`
			: `schema version: ${version} (${stateDbPath(root)}; expected ${expected})`,
	];
	const boardRec = boardImportRecord(root);
	const legacyBoard = join(root, "board.sqlite");
	const boardUnfenced = existsSync(legacyBoard) && !sourceMoved(legacyBoard);
	if (boardRec) lines.push(`board: imported (${countsText(boardRec.counts)})${boardUnfenced ? " [unfenced: board.sqlite]" : ""}`);
	else lines.push(`board: not imported${boardUnfenced ? " [unfenced: board.sqlite]" : ""}`);

	const ordered = KINDS;
	for (const entry of listBots(root)) {
		if (entry instanceof BotConfigError) {
			lines.push(`broken: ${entry.message}`);
			continue;
		}
		let owner: string;
		try {
			owner = inboxOwner(entry.inbox, root);
		} catch (e) {
			lines.push(`bot ${entry.slug}: ${e instanceof Error ? e.message : String(e)}`);
			continue;
		}
		if (owner !== entry.slug) {
			lines.push(`bot ${entry.slug} (${entry.enabled ? "enabled" : "disabled"}): shares ${owner}'s inbox (${entry.inbox})`);
			continue;
		}
		const store = openStore(entry.inbox, owner, root);
		lines.push(`bot ${entry.slug} (${entry.enabled ? "enabled" : "disabled"}, inbox ${entry.inbox}):`);
		const unfenced: string[] = [];
		for (const spec of ordered) {
			const row = importRow(store, spec.kind);
			if (row) {
				const rec = recordOf(row);
				lines.push(`  ${spec.kind}: imported (${countsText(rec.counts ?? {})})${row.fenced_at ? "" : " (unfenced)"}`);
			} else {
				lines.push(`  ${spec.kind}: not imported`);
			}
			for (const name of spec.sources) {
				if (rulesSource(name)) continue;
				const file = store.file(name);
				if (existsSync(file) && !sourceMoved(file)) unfenced.push(name);
			}
		}
		unfenced.push(...rulesRuntimeFlags(store));
		lines.push(`  unfenced: ${unfenced.length > 0 ? unfenced.join(", ") : "none"}`);
	}
	return lines.join("\n");
}

/**
 * Export one bot's current partition into an empty directory `dir` in the previous build's formats:
 * `ledger.tsv`, `archive.tsv`, `thens.json` (indent `null, 1`), `cursors/*`, and `rules.yaml` with
 * `agent_watch`, job run fields, and canonical triples for open PR watches merged back.
 */
export function exportBot(store: InboxStore, dir: string): string {
	if (existsSync(dir)) {
		if (!statSync(dir).isDirectory()) throw new InboxError(`${dir} is not a directory`);
		if (readdirSync(dir).length > 0) throw new InboxError(`${dir} exists and is not empty`);
	}
	const tsv = exportTsv(store, dir);
	const thens = listThens(store);
	writeFileSync(join(dir, "thens.json"), `${JSON.stringify(thens, null, 1)}\n`);

	const cursorsDir = join(dir, "cursors");
	mkdirSync(cursorsDir, { recursive: true });
	let cursorCount = 0;
	const writeCursor = (name: CursorName, text: string) => {
		writeFileSync(join(dir, LEGACY_CURSOR_FILES[name]), text);
		cursorCount++;
	};
	for (const name of JSON_CURSORS) {
		const val = getCursor(store, name);
		if (val !== undefined) writeCursor(name, `${JSON.stringify(val, null, 2)}\n`);
	}
	const seed = getCursor<string>(store, "github-prs-seed");
	if (seed !== undefined) writeCursor("github-prs-seed", `${seed}\n`);
	const push = getCursor<number>(store, "session-push");
	if (push !== undefined) writeCursor("session-push", `${push}\n`);

	const rulesFile = store.file("rules.yaml");
	const doc = existsSync(rulesFile) ? YAML.parseDocument(readFileSync(rulesFile, "utf8")) : new YAML.Document({});
	const openPrs = listPrWatches(store, false);
	if (openPrs.length > 0) {
		let gh = doc.get("github", true);
		if (!(gh instanceof YAMLMap)) {
			gh = new YAMLMap();
			doc.set("github", gh);
		}
		const byRepo = new Map<string, typeof openPrs>();
		for (const w of openPrs) (byRepo.get(w.repo) ?? byRepo.set(w.repo, []).get(w.repo)!).push(w);
		for (const [repo, watches] of byRepo) {
			const triples = watches.flatMap((w) => canonicalTriple(w.number, w.owner));
			let seq = gh.get(repo, true);
			if (!(seq instanceof YAMLSeq)) {
				seq = new YAMLSeq();
				gh.set(repo, seq);
			}
			seq.items = [...triples.map((t) => doc.createNode(t)), ...seq.items];
		}
	}
	const states = runStates(store);
	if (states.size > 0) {
		const sched = doc.get("schedule", true);
		if (isSeq(sched)) {
			for (const item of sched.items) {
				if (!isMap(item)) continue;
				const name = item.get("name");
				if (typeof name !== "string") continue;
				const st = states.get(name);
				if (!st) continue;
				for (const field of RUN_FIELDS) {
					const val = (st as Record<string, unknown>)[field];
					if (val !== undefined) item.set(field, doc.createNode(val));
				}
			}
		}
	}
	const agents = listAgentWatches(store);
	if (agents.length > 0) doc.set("agent_watch", doc.createNode(agents));
	writeFileSync(join(dir, "rules.yaml"), doc.toString());
	return `exported ${store.slug} to ${dir}: ${tsv.ledger} live, ${tsv.archive} archive, ${thens.length} thens, ${cursorCount} cursors, ${agents.length} agents, ${states.size} schedule, ${openPrs.length} prs`;
}

setBotImportHook(ensureBotImported);
setRekeyHook((root, from, to) => {
	memo?.delete(`${root}\0${from}`);
	memo?.delete(`${root}\0${to}`);
});
