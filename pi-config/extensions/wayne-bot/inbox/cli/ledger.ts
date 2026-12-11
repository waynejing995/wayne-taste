/**
 * The inbox's files: rules.yaml classifies an event, and the row store keeps the live rows and remembers finished
 * ones by key. Plain node only (no pi import), so the `inbox` launcher and the plugin share it.
 *
 * TSV text is written the way Python's csv module wrote it: a cell holding `"` is wrapped in quotes with the
 * quote doubled; cells never hold a tab or a newline (`clean`).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import { getCursor } from "../../state/cursors.ts";
import * as db from "../../state/rows.ts";
import type { AutoCardSpec } from "../../state/board.ts";
import { closePrWatch, openPrWatch, previewPrWatch, PR_RULES, type PrWatch } from "../../state/watches.ts";
import type { SearchState } from "../../state/rows.ts";
import type { InboxStore } from "./store.ts";

/** A usage or data error: the CLI prints `Error: <message>` and exits 1. */
export class InboxError extends Error {}

export const COLUMNS = ["id", "key", "subject", "first_seen", "source", "tag", "action", "state", "owner", "note", "link"];
export const ACTIONS = ["do", "ignore", "log", "notify"];
export const STATES = ["claimed", "open"];
/** Sections of rules.yaml that are lists kept by programs, not classification rules. */
const LISTS = new Set(["teams_watch", "agent_watch", "schedule"]);
const LOCK_STALE_MS = 10_000;
/** How long a ledger-lock writer waits: past the stale age, so a dead holder never blocks. INBOX_LOCK_WAIT_MS overrides it for tests. */
export const ledgerLockWaitMs = () => Number(process.env.INBOX_LOCK_WAIT_MS ?? LOCK_STALE_MS + 2000);

export type Row = Record<string, string>;
/** One classification result: what the matched rule does with the event. */
export type Rule = { action: string; tag?: string; owner?: string; when?: Record<string, unknown> };
type Rules = Record<string, Record<string, Rule[]>>;

const pad = (n: number) => String(n).padStart(2, "0");

/** Local time, `YYYY-MM-DD HH:MM` (with `:SS` when asked): the stamps the ledger and rules.yaml hold. */
export function stamp(at: Date = new Date(), seconds = false): string {
	const day = `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
	return `${day} ${pad(at.getHours())}:${pad(at.getMinutes())}${seconds ? `:${pad(at.getSeconds())}` : ""}`;
}

/** A TSV cell: no tabs or newlines. */
export function clean(text: string | undefined | null): string {
	return (text ?? "").replace(/[\t\r\n]+/g, " ").trim();
}

/** YAML as PyYAML's safe_load read it (1.1: bare yes/no are booleans), so a rule means what it always meant. */
export function parseYaml(text: string): unknown {
	return YAML.parse(text, { version: "1.1" });
}

/** The whole of rules.yaml; {} when it does not exist yet. */
export function readRulesFile(store: InboxStore): Record<string, unknown> {
	return readRulesPath(store.file("rules.yaml"));
}

/** The rules file at `file`, parsed as a mapping; {} when it does not exist. */
export function readRulesPath(file: string): Record<string, unknown> {
	if (!fs.existsSync(file)) return {};
	const data = parseYaml(fs.readFileSync(file, "utf8")) ?? {};
	if (typeof data !== "object" || Array.isArray(data)) throw new InboxError(`${file}: top level must be a mapping`);
	return data as Record<string, unknown>;
}

const isMap = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const pyList = (items: string[]) => `[${items.map((i) => `'${i}'`).join(", ")}]`;

/**
 * rules.yaml checked: source -> place -> ordered rules. A bad file stops the run, because classifying with half
 * a rule set silently drops events.
 */
export function loadRules(store: InboxStore): Rules {
	const file = store.file("rules.yaml");
	if (!fs.existsSync(file)) throw new InboxError(`no rules file at ${file}`);
	const data = parseYaml(fs.readFileSync(file, "utf8")) ?? {};
	if (!isMap(data) || Object.keys(data).length === 0) throw new InboxError(`${file}: top level must map source -> place -> rules`);
	const rules: Rules = {};
	for (const [source, places] of Object.entries(data)) {
		if (LISTS.has(source)) continue;
		if (!isMap(places)) throw new InboxError(`${file}: ${source}: must map place -> rules`);
		for (const [place, list] of Object.entries(places)) {
			const where = `${file}: ${source} / ${place}`;
			if (!Array.isArray(list) || list.length === 0) throw new InboxError(`${where}: must be a non-empty list of rules`);
			list.forEach((rule, i) => {
				if (!isMap(rule) || !ACTIONS.includes(rule.action as string))
					throw new InboxError(`${where}: rule ${i + 1}: \`action\` must be one of ${pyList(ACTIONS)}`);
				const when = rule.when ?? {};
				if (!isMap(when)) throw new InboxError(`${where}: rule ${i + 1}: \`when\` must map field -> value`);
				for (const [field, want] of Object.entries(when)) {
					// Events carry strings, so a value must be a plain scalar: a bare yes/no is a boolean, an empty value is
					// null, a nested value stringifies to brackets, and an empty list matches nothing; each would never match.
					const values = Array.isArray(want) ? want : [want];
					if (values.length === 0 || values.some((w) => typeof w !== "string" && typeof w !== "number"))
						throw new InboxError(
							`${where}: rule ${i + 1}: \`${field}\` must be a string or number, or a non-empty list of them (quote yes/no, fill empty values)`,
						);
				}
			});
		}
		rules[source] = places as Record<string, Rule[]>;
	}
	return rules;
}

/** Exact match. A list means any of them; a value starting with `!` means anything but it. */
export function matches(expected: unknown, value: string | undefined): boolean {
	if (value === undefined) return false;
	for (const raw of Array.isArray(expected) ? expected : [expected]) {
		const want = String(raw);
		if ((want.startsWith("!") && value !== want.slice(1)) || value === want) return true;
	}
	return false;
}

/**
 * The first rule under source/place whose every `when` field matches. A place with no rules of its own falls
 * back to the source's `"*"` rules (places named at run time, such as agent sessions).
 */
export function firstMatch(rules: Rules, source: string, place: string, fields: Record<string, string>): Rule | undefined {
	const places = rules[source] ?? {};
	const list = places[place] ?? places["*"] ?? [];
	return list.find((rule) => Object.entries(rule.when ?? {}).every(([field, want]) => matches(want, fields[field])));
}

/** ledger.tsv / archive.tsv text to rows; the header must be COLUMNS. */
export function parseTsv(text: string, where: string): Row[] {
	const [header, ...lines] = text.split("\n").filter(Boolean);
	if (header !== COLUMNS.join("\t")) throw new InboxError(`${where}: header is ${JSON.stringify(header?.split("\t") ?? null)}, expected ${JSON.stringify(COLUMNS)}`);
	return lines.map((line) => {
		const cells = line.split("\t").map((c) => (c.length >= 2 && c.startsWith('"') && c.endsWith('"') ? c.slice(1, -1).replaceAll('""', '"') : c));
		return Object.fromEntries(COLUMNS.map((c, i) => [c, cells[i] ?? ""]));
	});
}

export function formatTsv(rows: Row[], columns: string[] = COLUMNS): string {
	const cell = (c: string) => (/["\t\r\n]/.test(c) ? `"${c.replaceAll('"', '""')}"` : c);
	return [columns.join("\t"), ...rows.map((r) => columns.map((c) => cell(r[c] ?? "")).join("\t"))].join("\n") + "\n";
}

const sleeper = new Int32Array(new SharedArrayBuffer(4));
/** Lock paths this process holds: a nested `withLock` on one of them runs its callback under the lock already held. */
const heldLocks = new Set<string>();

/**
 * Hold `lock` (created exclusively) for one read-modify-write. A lock older than 10 s belonged to a process
 * that died. Every section edit is milliseconds of sync file work, so blocking the caller this long is fine.
 */
export function withLock<T>(lock: string, waitMs: number, fn: () => T): T {
	if (heldLocks.has(lock)) return fn();
	fs.mkdirSync(path.dirname(lock), { recursive: true });
	const deadline = Date.now() + waitMs;
	for (;;) {
		try {
			fs.closeSync(fs.openSync(lock, "wx"));
			break;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			let age: number;
			try {
				age = Date.now() - fs.statSync(lock).mtimeMs;
			} catch {
				continue; // released between the create and the stat: try again
			}
			if (age > LOCK_STALE_MS) fs.rmSync(lock, { force: true, recursive: true });
			else if (Date.now() > deadline) throw new InboxError(`${lock} is held by another writer`);
			else Atomics.wait(sleeper, 0, 0, 20);
		}
	}
	heldLocks.add(lock);
	try {
		return fn();
	} finally {
		heldLocks.delete(lock);
		fs.rmSync(lock, { force: true, recursive: true });
	}
}


/** The rules.yaml lock: the same file the Teams watch list takes, so one writer edits rules.yaml at a time. */
export function withRulesLock<T>(store: InboxStore, fn: () => T): T {
	return withLock(store.file("rules.yaml.lock"), 2000, fn);
}

/**
 * Archive the other live rows of one session. A claimed row and an ask-wayne row stay. `keep` is the new row's id; `skip` are rows of a
 * fired, open then, which stay until that then is closed. A result row past the delivery cursor (`session-push` in wayne-bot.sqlite) stays too:
 * no session has been shown it yet (delivery stopped, or it was made in the same probe pass as the next row), and a later no-result
 * or ended row must not take its card away. With no cursor, nothing delivers, and nothing is kept for it. The archived note keeps
 * what it said plus who replaced it.
 */
export function supersedeSession(store: InboxStore, place: string, keep: string, skip: string[]): string[] {
	const prefix = `agents:${place}:`;
	const delivered = getCursor<number>(store, "session-push") ?? Infinity;
	return db.withRows(store, (tx) => {
		// An ask-wayne row is Wayne's question about the session (`done --verdict waiting-user`): it stays until answered.
		const gone = tx.live().filter((row) => row.source === "agents" && row.tag !== "ask-wayne" && row.key.startsWith(prefix) && row.state === "open" && row.id !== keep && !skip.includes(row.id)
			&& !(row.key.startsWith(`${prefix}result:`) && Number(row.id) > delivered));
		if (gone.length) tx.archive(gone.map((row) => row.id), (row) => clean(`${row.note} [superseded by #${keep}]`));
		return gone.map((row) => row.id);
	});
}
/** Adds one row unless its key is already live or archived. Returns `seen <id>` or the new id. A merged PR
 * watch also closes the watch inside the same transaction. A `card` (the tagged-schedule case) wins over the
 * row's tag when the row transaction opens its card. */
function insert(store: InboxStore, row: Omit<Row, "id">, closeWatch?: { repo: string; number: number }, card?: Pick<AutoCardSpec, "kind" | "status">): { id: string; seen: boolean; tag: string } {
	return db.withRows(store, (tx, conn) => {
		// A finished row stays remembered in the archive, or the next scan would record it again.
		if (closeWatch) closePrWatch(conn, store, closeWatch.repo, closeWatch.number, "merged");
		const old = tx.byKey(row.key);
		if (old) return { id: old.id, seen: true, tag: old.tag };
		const id = tx.insert(row, row.action === "log", card ? { card } : undefined);
		return { id, seen: false, tag: row.tag };
	});
}

/** Preview or archive legacy live log rows under one write transaction. */
export function compact(store: InboxStore, apply: boolean): string {
	return db.withRows(store, (tx) => {
		const rows = tx.live();
		const logs = rows.filter((row) => row.action === "log");
		const counts = new Map<string, number>();
		for (const row of logs) counts.set(row.tag, (counts.get(row.tag) ?? 0) + 1);
		const lines = [`ledger: ${rows.length} live rows -> ${rows.length - logs.length}`, ...Array.from(counts, ([tag, count]) => `${tag}: ${count}`)];
		if (apply && logs.length) tx.archive(logs.map((row) => row.id));
		return lines.join("\n");
	});
}

export interface AddEvent {
	source: string;
	place: string;
	key: string;
	subject: string;
	fields?: string[];
	note?: string;
	link?: string;
}

/** The PR-watch step of classification: the first fixed rule whose `when` matches, owned by the watch's owner. */
export function prWatchRule(watch: PrWatch, fields: Record<string, string>): Rule | undefined {
	for (const rule of PR_RULES) {
		if (!Object.entries(rule.when ?? {}).every(([field, want]) => matches(want, fields[field]))) continue;
		return rule.action === "do" ? { ...rule, owner: watch.owner } : rule;
	}
	return undefined;
}

/**
 * Classify one event: an open PR watch applies its fixed rule set first [D6], then the place rules of
 * rules.yaml. An event of a watched PR that matches no fixed rule falls through to the place rules. `preview`
 * (a dry run) reads the watches without importing, so it writes nothing.
 */
export function classifyEvent(store: InboxStore, source: string, place: string, fields: Record<string, string>, opts?: { preview?: boolean }): Rule | undefined {
	if (source === "github" && /^\d+$/.test(fields.number ?? "")) {
		const number = Number(fields.number);
		const watch = opts?.preview ? previewPrWatch(store, place, number) : openPrWatch(store, place, number);
		if (watch) {
			const rule = prWatchRule(watch, fields);
			if (rule) return rule;
		}
	}
	return firstMatch(loadRules(store), source, place, fields);
}

/** Classify one event. `<action> <id> <tag>` when recorded, `seen <id> <tag>` when its key is known, `skip <reason>` when not recorded. */
export function addEvent(store: InboxStore, ev: AddEvent): string {
	const fields: Record<string, string> = {};
	for (const item of ev.fields ?? []) {
		const at = item.indexOf("=");
		if (at < 0) throw new InboxError(`--field needs k=v, got '${item}'`);
		fields[item.slice(0, at)] = item.slice(at + 1);
	}
	const rule = classifyEvent(store, ev.source, ev.place, fields);
	if (!rule) return "skip unmatched";
	if (rule.action === "ignore") return "skip ignore";
	// A watched PR's merge closes the watch; the row and the close are one transaction.
	const closeWatch =
		ev.source === "github" && rule.tag === "pr-merged" && rule.action === "log" && /^\d+$/.test(fields.number ?? "")
			? { repo: ev.place, number: Number(fields.number) }
			: undefined;
	const got = insert(store, {
		key: clean(ev.key),
		subject: clean(ev.subject),
		first_seen: stamp(),
		source: ev.source,
		tag: clean(rule.tag),
		action: rule.action,
		state: "open",
		owner: clean(rule.owner),
		note: clean(ev.note),
		link: clean(ev.link),
	}, closeWatch);
	return got.seen ? `seen ${got.id} ${got.tag}` : `${rule.action} ${got.id} ${got.tag ?? ""}`;
}

/** One row without rules: the caller already knows what it is. Same key dedup as `addEvent`; the key gets a `<tag>:` prefix. A trailing `card` (the tagged-schedule case) wins over the row's tag. */
export function recordDirect(store: InboxStore, tag: string, action: string, key: string, subject: string, source: string, note = "", link = "", owner = "wayne", card?: Pick<AutoCardSpec, "kind" | "status">): string {
	const got = insert(store, {
		key: `${tag}:${clean(key)}`,
		subject: clean(subject),
		first_seen: stamp(),
		source: clean(source),
		tag,
		action,
		state: "open",
		owner: clean(owner) || "wayne",
		note: clean(note),
		link: clean(link),
	}, undefined, card);
	return got.seen ? `seen ${got.id} ${tag}` : `${action} ${got.id} ${tag}`;
}

/**
 * Open or reuse the single live incident row for a failing job. Dedup is against live rows only (never archive),
 * so a new failure streak after recovery opens a new row with exact key `incident:<job>`.
 */
export function openIncident(store: InboxStore, job: string, subject: string, note: string, owner = "wayne", firstSeen: string = stamp()): string {
	const key = `incident:${clean(job)}`;
	return db.withRows(store, (tx) => {
		const open = tx.live().find((r) => r.key === key);
		if (open) return open.id;
		return tx.insert(
			{
				key,
				subject: clean(subject),
				first_seen: firstSeen,
				source: "schedule",
				tag: "incident",
				action: "notify",
				state: "open",
				owner: clean(owner) || "wayne",
				note: clean(note),
				link: "",
			},
			false,
		);
	});
}

/** Rewrite one live row's note in place. */
export function setNote(store: InboxStore, id: string, note: string): void {
	db.withRows(store, (tx) => {
		if (!tx.live().some((r) => r.id === id)) throw new InboxError(`no such live id: ${id}`);
		tx.update(id, { note: clean(note) });
	});
}

/** Edit live rows in place. */
export function setRows(store: InboxStore, ids: string[], change: { state?: string; owner?: string; note?: string }): string {
	if (change.state === undefined && change.owner === undefined && change.note === undefined)
		throw new InboxError("nothing to set: give --state, --owner or --note");
	db.withRows(store, (tx) => {
		const live = tx.live();
		const missing = ids.filter((id) => !live.some((r) => r.id === id));
		if (missing.length) throw new InboxError(`no such id: ${missing.join(", ")}`);
		const next: { state?: string; owner?: string; note?: string } = {};
		if (change.state !== undefined) next.state = change.state;
		if (change.owner !== undefined) next.owner = clean(change.owner);
		if (change.note !== undefined) next.note = clean(change.note);
		for (const id of ids) tx.update(id, next);
	});
	return `updated ${ids.join(" ")}`;
}

export const VERDICTS = ["advanced", "waiting-user", "nothing-pending"];

/**
 * True for a row of a session that stopped without a new RESULT (idle, ask, blocked). The tag covers the rows of
 * every build; the key segment covers the probe's rows under a tag the user chose. An ask-wayne row is already
 * Wayne's question, so it needs none.
 */
export function needsVerdict(row: Row): boolean {
	if (row.source !== "agents" || row.tag === "ask-wayne") return false;
	if (row.tag === "agent-no-result" || row.tag === "agent-ask") return true;
	// agents:<name>:…:<idle|blocked|ask>:<n>
	return (row.key ?? "").split(":").slice(2, -1).some((part) => part === "idle" || part === "blocked" || part === "ask");
}

/** The ids among `ids` that need a verdict. Throws when one does and `verdict` or its note is missing. */
function verdictIds(rows: Row[], ids: string[], verdict: string | undefined, note: string | undefined): string[] {
	const need = rows.filter((row) => ids.includes(row.id) && needsVerdict(row)).map((row) => row.id);
	if (need.length && !verdict)
		throw new InboxError(
			`${need.map((id) => `#${id}`).join(" ")} stopped without a new RESULT. Read what the session last said (the row note), record what it waits on, then: wb inbox done <id> --verdict advanced --note "<what you sent into the session>" | --verdict waiting-user --note "<the question for Wayne>" | --verdict nothing-pending --note "<why nothing is owed>"`,
		);
	if (verdict && !clean(note)) throw new InboxError("--verdict needs --note saying what the session waits on");
	return need;
}

/**
 * Called by `done` before anything changes (`--force` closes thens first): refuse a stopped session's row without
 * a verdict. Returns the ids `waiting-user` keeps live, which `done` therefore does not finish.
 */
export function guardVerdict(store: InboxStore, ids: string[], verdict: string | undefined, note: string | undefined): string[] {
	const need = verdictIds(db.readLive(store), ids, verdict, note);
	return verdict === "waiting-user" ? need : [];
}

/**
 * Move finished rows out of the live ledger into the archive. A row that needs a verdict is archived with the verdict
 * in its note, or, for `waiting-user`, stays live as Wayne's question.
 */
export function doneRows(store: InboxStore, ids: string[], note?: string, verdict?: string): string {
	return db.withRows(store, (tx) => {
		const rows = tx.live();
		const missing = ids.filter((id) => !rows.some((r) => r.id === id));
		if (missing.length) throw new InboxError(`no such live id: ${missing.join(", ")}`);
		const need = verdictIds(rows, ids, verdict, note);
		const kept = verdict === "waiting-user" ? need : [];
		const finished = rows.filter((r) => ids.includes(r.id) && !kept.includes(r.id));
		for (const row of rows.filter((r) => kept.includes(r.id)))
			tx.update(row.id, { tag: "ask-wayne", action: "notify", owner: "wayne", state: "open", note: clean(`[waiting-user] ${clean(note)} | was: ${row.note}`) });
		if (finished.length)
			tx.archive(
				finished.map((r) => r.id),
				(row) => (need.includes(row.id) ? clean(`[${verdict}] ${clean(note)}`) : note === undefined ? undefined : clean(note)),
			);
		return [
			...(finished.length ? [`done ${finished.map((r) => r.id).join(" ")}`] : []),
			...(kept.length ? [`waiting-user ${kept.join(" ")} (now ask-wayne, still live)`] : []),
		].join("\n");
	});
}

/** Live rows as TSV with the header. `states` defaults to open and claimed; owner and subject are substrings. */
export function listRows(store: InboxStore, filter: { states?: string[]; owner?: string; subject?: string } = {}): string {
	const states = filter.states?.length ? filter.states : STATES;
	const rows = db.readLive(store).filter(
		(r) =>
			states.includes(r.state) &&
			(filter.owner === undefined || r.owner.includes(filter.owner)) &&
			(filter.subject === undefined || r.subject.includes(filter.subject)),
	);
	return formatTsv(rows);
}

/** `inbox search` output: COLUMNS + archived as TSV, then `# <n> more` when cut. */
export function searchRows(store: InboxStore, q: { terms: string[]; month?: string; state?: SearchState; limit?: number }): string {
	const result = db.search(store, { terms: q.terms, month: q.month, state: q.state ?? "all", limit: q.limit ?? 50 });
	const table = formatTsv(result.rows, [...COLUMNS, "archived"]);
	return result.more > 0 ? `${table}# ${result.more} more\n` : table;
}

/** `inbox export-tsv` output: the counts line naming both files. */
export function exportTsvLine(store: InboxStore, dir: string): string {
	const n = db.exportTsv(store, dir);
	return `exported ${n.ledger} live rows to ${dir}/ledger.tsv and ${n.archive} archived rows to ${dir}/archive.tsv`;
}

/** The places rules.yaml lists under `source`, one per line. None is an error. */
export function places(store: InboxStore, source: string): string {
	const found = Object.keys(loadRules(store)[source] ?? {}).filter((p) => p !== "*");
	if (!found.length) throw new InboxError(`${store.file("rules.yaml")}: no places under \`${source}\``);
	return found.join("\n");
}
