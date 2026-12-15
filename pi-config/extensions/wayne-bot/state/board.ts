/**
 * The shared board on `wayne-bot.sqlite`: schema v1 for cards, append-only comments, change events,
 * and the wake outbox. Plain node only (no pi import), so `wb board` on node and the plugin in omp
 * share it. All board SQL lives here; every mutation is one `BEGIN IMMEDIATE … COMMIT`, so a change
 * and the wakes it causes commit or roll back together, and concurrent writers queue on `busy_timeout`.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { botsRoot, SLUG } from "../bots/registry.ts";
import { openState, stateDbPath } from "./db.ts";
import { importLegacyBoard, isSqliteFile } from "./legacy-import.ts";

export type CardStatus = "open" | "working" | "waiting" | "needs_you" | "done" | "dismissed";
export const CARD_STATUSES: readonly CardStatus[] = ["open", "working", "waiting", "needs_you", "done", "dismissed"];

export type CardKind = "work" | "decision" | "alert" | "review" | "routine";
export const CARD_KINDS: readonly CardKind[] = ["work", "decision", "alert", "review", "routine"];

export interface Card {
	id: number;
	title: string;
	status: CardStatus;
	owner: string | null;
	watchers: string[];
	links: string[];
	summary: string;
	createdBy: string;
	createdAt: string;
	updatedAt: string;
	kind: CardKind;
	agentName: string | null;
	prRef: string | null;
	sourceKey: string | null;
	sourceEventKey: string | null;
	hold: string | null;
	wakeAt: string | null;
	wakeCron: string | null;
	wakeNote: string | null;
}

export interface TxDb {
	exec(sql: string): unknown;
	prepare(sql: string): {
		run(...p: Array<string | number | null>): unknown;
		get(...p: Array<string | number | null>): Record<string, unknown> | undefined | null;
		all(...p: Array<string | number | null>): Record<string, unknown>[];
	};
}

export interface AutoCardSpec {
	sourceKey: string;
	eventKey: string;
	title: string;
	kind: CardKind;
	status: "open" | "working" | "waiting" | "needs_you";
	owner: string;
	summary?: string;
	links?: string[];
	agentName?: string;
	prRef?: string;
	refresh?: boolean;
	liftOpen?: boolean;
	/**
	 * When set, a `dismissed` card whose stored key this covers stays dismissed (`ignored`, nothing written).
	 * A `done` card never consults it. PR specs set it so a subset of the dismissed blockers on the same head
	 * is not a new episode [D22].
	 */
	coveredBy?: (storedKey: string) => boolean;
}

export type AutoCardOutcome = "created" | "kept" | "refreshed" | "reopened" | "ignored";

export interface Comment {
	id: number;
	cardId: number;
	author: string;
	body: string;
	mentions: string[];
	createdAt: string;
}

export type EventKind = "created" | "assigned" | "status" | "comment" | "scheduled_wake";

/** A wake write: replace the whole wake, edit the note of an armed wake, or clear it. */
export type WakeChange =
	| { set: { wakeAt: string; wakeCron: string | null }; note?: string | null }
	| { note: string | null }
	| { clear: true };

/** One card `fireDueCardWakes` committed. `next` is the advanced instant for a cron, else null. */
export interface FiredWake {
	cardId: number;
	eventId: number;
	target: string;
	cron: string | null;
	next: string | null;
}

/** A pending wake for one target bot, joined to what happened. Kinds a newer schema adds pass through as strings. */
export interface PendingWake {
	wakeId: number;
	eventId: number;
	targetBot: string;
	cardId: number;
	kind: EventKind | (string & {});
	actor: string;
	card: Card;
	comment: Comment | null;
	payload: Record<string, unknown>;
	createdAt: string;
}

export interface Change<T> {
	result: T;
	eventId: number | null;
	targets: string[];
	ignoredMentions: string[];
}

/** A usage or data error: the CLI prints `Error: <message>` and exits 1. */
export class BoardError extends Error {}

/**
 * The board database (`stateDbPath(root)`). A writer (`create: true`) makes the directory and the file
 * and migrates it; a reader gets `undefined` when both `wayne-bot.sqlite` and a legacy `board.sqlite`
 * are absent, so a bot that never uses the board never creates it. If a legacy `board.sqlite` exists,
 * even a read opens with create so the one-time import runs before reading.
 *
 * The file's first open (WAL switch and schema migration) goes through `openState`, which takes the shared
 * init lock, so a board open racing another writer's first open on a fresh root cannot hit the journal-mode lock.
 */
export function openBoard(opts: { root?: string; busyTimeoutMs: number; create: boolean }): DatabaseSync | undefined {
	const root = opts.root ?? botsRoot();
	const file = stateDbPath(root);
	const hasLegacy = isSqliteFile(join(root, "board.sqlite"));
	if (!opts.create && !existsSync(file) && !hasLegacy) return undefined;
	if (opts.create || hasLegacy) mkdirSync(dirname(file), { recursive: true });
	if (hasLegacy || existsSync(file)) importLegacyBoard(root, { busyTimeoutMs: opts.busyTimeoutMs });
	openState(root, { write: true, busyTimeoutMs: opts.busyTimeoutMs })!.close();
	// Type-only import above: a value import evaluates node:sqlite at load, and Bun has no such built-in.
	// Resolve the constructor here, the same way inbox/cli/sqlite.ts does, so importing the ledger never loads it.
	const DatabaseSync = process.getBuiltinModule?.("node:sqlite")?.DatabaseSync;
	if (!DatabaseSync) throw new Error("opening the board needs node:sqlite (node >= 22.13)");
	const db = new DatabaseSync(file);
	db.exec(`PRAGMA busy_timeout=${opts.busyTimeoutMs}`);
	db.exec("PRAGMA synchronous=NORMAL");
	db.exec("PRAGMA foreign_keys=ON");
	return db;
}

/** The mention rule has one owner: `@slug` straight from the registry's `SLUG`, not preceded by a letter, digit, `_`, `@` or `.` (so `user@amd.com` is not a mention). Built lazily on first use: importing `registry.ts` at load time would close a cycle ledger.ts → rows.ts → board.ts → registry.ts → ledger.ts that leaves `SLUG` undefined here. */
let mention: RegExp | undefined;
function MENTION(): RegExp {
	return (mention ??= new RegExp(
		"(?<![A-Za-z0-9_@.])@(" + SLUG.source.replace(/^\^/, "").replace(/\$$/, "") + ")(?![a-z0-9-])",
		"g",
	));
}

/** Mentioned slugs of existing bots and the `@`-shaped tokens that are not bots, each deduped in first-seen order. */
export function extractMentions(body: string, bots: ReadonlySet<string>): { mentions: string[]; ignored: string[] } {
	const mentions: string[] = [];
	const ignored: string[] = [];
	const seen = new Set<string>();
	for (const match of body.matchAll(MENTION())) {
		const slug = match[1]!;
		if (seen.has(slug)) continue;
		seen.add(slug);
		if (bots.has(slug)) mentions.push(slug);
		else ignored.push(slug);
	}
	return { mentions, ignored };
}

type Row = Record<string, any>;

const CARD_COLUMNS_V3 =
	"id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key";
const NO_WAKE = "NULL AS wake_at, NULL AS wake_cron, NULL AS wake_note";
const cardColumnsCache = new WeakMap<TxDb, string>();

/** The card column list for this connection's file: a read must not migrate, so columns an older file lacks read as NULL. */
export function cardColumns(db: TxDb): string {
	const cached = cardColumnsCache.get(db);
	if (cached !== undefined) return cached;
	const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
	const columns =
		version < 4
			? `${CARD_COLUMNS_V3}, NULL AS hold, ${NO_WAKE}`
			: version < 5
				? `${CARD_COLUMNS_V3}, hold, ${NO_WAKE}`
				: `${CARD_COLUMNS_V3}, hold, wake_at, wake_cron, wake_note`;
	cardColumnsCache.set(db, columns);
	return columns;
}

function rowToCard(row: Row): Card {
	return {
		id: Number(row.id),
		title: row.title,
		status: row.status,
		owner: row.owner,
		watchers: JSON.parse(row.watchers),
		links: JSON.parse(row.links),
		summary: row.summary,
		createdBy: row.created_by,
		createdAt: row.created_at,
		updatedAt: row.updated_at,
		kind: row.kind,
		agentName: row.agent_name,
		prRef: row.pr_ref,
		sourceKey: row.source_key ?? null,
		sourceEventKey: row.source_event_key ?? null,
		hold: row.hold ?? null,
		wakeAt: row.wake_at ?? null,
		wakeCron: row.wake_cron ?? null,
		wakeNote: row.wake_note ?? null,
	};
}

function rowToComment(row: Row): Comment {
	return {
		id: Number(row.id),
		cardId: Number(row.card_id),
		author: row.author,
		body: row.body,
		mentions: JSON.parse(row.mentions),
		createdAt: row.created_at,
	};
}

function readCard(db: TxDb, id: number): Card {
	const row = db.prepare(`SELECT ${cardColumns(db)} FROM board_cards WHERE id = ?`).get(id) as Row | undefined | null;
	if (!row) throw new BoardError(`no card #${id}`);
	return rowToCard(row);
}

/** The wake targets for a change: everyone it concerns, minus the author, deduped, sorted. */
function wakeTargets(author: string, people: Array<string | null>): string[] {
	const set = new Set<string>();
	for (const p of people) if (p !== null && p !== author) set.add(p);
	return [...set].sort();
}

function requireBot(bots: ReadonlySet<string>, slug: string, what: string): string {
	if (!bots.has(slug)) throw new BoardError(`${what} ${slug} is not a bot`);
	return slug;
}

function requireStatus(status: string): CardStatus {
	if (!(CARD_STATUSES as readonly string[]).includes(status)) throw new BoardError(`unknown status ${status}`);
	return status as CardStatus;
}

function requireKind(kind: string): CardKind {
	if (!(CARD_KINDS as readonly string[]).includes(kind)) throw new BoardError(`unknown kind ${kind}`);
	return kind as CardKind;
}

const PR_REF = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#[1-9][0-9]*$/;

function requirePrRef(prRef: string): string {
	if (!PR_REF.test(prRef)) throw new BoardError("pr must look like owner/repo#N");
	return prRef;
}

/** A blank optional string is NULL; a given string is trimmed, then validated when it is a PR ref. */
function optionalText(value: string | null | undefined, check?: (value: string) => string): string | null {
	if (value === undefined || value === null) return null;
	const trimmed = value.trim();
	if (trimmed === "") return null;
	return check ? check(trimmed) : trimmed;
}

function requireWatchers(bots: ReadonlySet<string>, watchers: string[]): string[] {
	return watchers.map((w) => requireBot(bots, w, "watcher"));
}

/** One `board_events` row plus one pending `board_wakes` row per target, inside the caller's transaction. */
function insertEvent(
	db: TxDb,
	event: { cardId: number; kind: EventKind; actor: string; commentId: number | null; payload: Record<string, unknown> },
	targets: string[],
	at: string,
): number | null {
	if (targets.length === 0) return null;
	const res = db
		.prepare("INSERT INTO board_events (card_id, kind, actor, comment_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(event.cardId, event.kind, event.actor, event.commentId, JSON.stringify(event.payload), at) as { lastInsertRowid: number | bigint };
	const eventId = Number(res.lastInsertRowid);
	const wake = db.prepare("INSERT INTO board_wakes (event_id, target_bot, card_id, created_at) VALUES (?, ?, ?, ?)");
	for (const target of targets) wake.run(eventId, target, event.cardId, at);
	return eventId;
}

export const LIVE_STATUSES: Record<CardStatus, boolean> = {
	open: true,
	working: true,
	waiting: true,
	needs_you: true,
	done: false,
	dismissed: false,
};

export const LIVE_STATUS_SQL = "('open','working','waiting','needs_you')";

function cardBySource(db: TxDb, sourceKey: string): Card | undefined {
	const row = db.prepare(`SELECT ${cardColumns(db)} FROM board_cards WHERE source_key = ?`).get(sourceKey) as Row | undefined | null;
	return row ? rowToCard(row) : undefined;
}

/** Creates, keeps, refreshes, or reopens an automatic card inside the caller's transaction. */
export function upsertAutoCard(
	db: TxDb,
	author: string,
	spec: AutoCardSpec,
	at = new Date().toISOString(),
): { id: number; outcome: AutoCardOutcome } {
	if (!spec.sourceKey.trim()) throw new BoardError("sourceKey is empty");
	if (!spec.eventKey.trim()) throw new BoardError("eventKey is empty");
	if (!spec.title.trim()) throw new BoardError("title is empty");
	const kind = requireKind(spec.kind);
	if (spec.status !== "open" && spec.status !== "working" && spec.status !== "waiting" && spec.status !== "needs_you") {
		throw new BoardError(`auto card status must be open, working, waiting, or needs_you, got ${spec.status}`);
	}
	const agentName = optionalText(spec.agentName);
	const prRef = optionalText(spec.prRef, requirePrRef);
	const summary = spec.summary ?? "";
	const links = JSON.stringify(spec.links ?? []);

	const current = cardBySource(db, spec.sourceKey);
	if (!current) {
		const res = db
			.prepare(
				"INSERT INTO board_cards (title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key, hold) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(spec.title, spec.status, spec.owner, "[]", links, summary, author, at, at, kind, agentName, prRef, spec.sourceKey, spec.eventKey, spec.status === "needs_you" ? "rule" : null) as {
			lastInsertRowid: number | bigint;
		};
		const id = Number(res.lastInsertRowid);
		insertEvent(
			db,
			{ cardId: id, kind: "created", actor: author, commentId: null, payload: { owner: spec.owner, status: spec.status, kind } },
			wakeTargets(author, [spec.owner]),
			at,
		);
		return { id, outcome: "created" };
	}

	if (LIVE_STATUSES[current.status]) {
		if (spec.liftOpen && current.status === "open" && spec.status === "working") {
			if (spec.refresh) {
				db.prepare("UPDATE board_cards SET status = ?, hold = ?, kind = ?, summary = ?, source_event_key = ?, updated_at = ? WHERE id = ?").run(
					spec.status,
					spec.status === "needs_you" ? "rule" : null,
					kind,
					summary,
					spec.eventKey,
					at,
					current.id,
				);
			} else {
				db.prepare("UPDATE board_cards SET status = ?, hold = ?, source_event_key = ?, updated_at = ? WHERE id = ?").run(
					spec.status,
					spec.status === "needs_you" ? "rule" : null,
					spec.eventKey,
					at,
					current.id,
				);
			}
			insertEvent(
				db,
				{ cardId: current.id, kind: "status", actor: author, commentId: null, payload: { status: [current.status, spec.status] } },
				wakeTargets(author, [current.owner, ...current.watchers]),
				at,
			);
			return { id: current.id, outcome: "reopened" };
		}
		if (spec.refresh && (kind !== current.kind || summary !== current.summary)) {
			db.prepare("UPDATE board_cards SET kind = ?, summary = ?, source_event_key = ?, updated_at = ? WHERE id = ?").run(
				kind,
				summary,
				spec.eventKey,
				at,
				current.id,
			);
			return { id: current.id, outcome: "refreshed" };
		}
		if (spec.eventKey !== current.sourceEventKey) {
			db.prepare("UPDATE board_cards SET source_event_key = ? WHERE id = ?").run(spec.eventKey, current.id);
		}
		return { id: current.id, outcome: "kept" };
	}

	if (spec.eventKey === current.sourceEventKey) return { id: current.id, outcome: "ignored" };
	// A dismissed card can name a blocker set. A subset of that set on the same head is the same episode [D22].
	if (current.status === "dismissed" && current.sourceEventKey !== null && spec.coveredBy?.(current.sourceEventKey)) {
		return { id: current.id, outcome: "ignored" };
	}

	if (spec.refresh) {
		db.prepare("UPDATE board_cards SET status = ?, hold = ?, kind = ?, summary = ?, source_event_key = ?, updated_at = ? WHERE id = ?").run(
			spec.status,
			spec.status === "needs_you" ? "rule" : null,
			kind,
			summary,
			spec.eventKey,
			at,
			current.id,
		);
	} else {
		db.prepare("UPDATE board_cards SET status = ?, hold = ?, source_event_key = ?, updated_at = ? WHERE id = ?").run(
			spec.status,
			spec.status === "needs_you" ? "rule" : null,
			spec.eventKey,
			at,
			current.id,
		);
	}
	insertEvent(
		db,
		{ cardId: current.id, kind: "status", actor: author, commentId: null, payload: { status: [current.status, spec.status] } },
		wakeTargets(author, [current.owner, ...current.watchers]),
		at,
	);
	return { id: current.id, outcome: "reopened" };
}

/** Moves a live automatic card to done inside the caller's transaction. On a non-live card, only a `done` card records the close key; a `dismissed` card keeps its event key, so benign same-head progress cannot set up a reopen. */
export function closeAutoCard(
	db: TxDb,
	author: string,
	sourceKey: string,
	at = new Date().toISOString(),
	eventKey?: string,
): boolean {
	const current = cardBySource(db, sourceKey);
	if (!current) return false;
	if (LIVE_STATUSES[current.status]) {
		if (eventKey !== undefined) {
			db.prepare("UPDATE board_cards SET status = 'done', hold = NULL, source_event_key = ?, updated_at = ? WHERE id = ?").run(eventKey, at, current.id);
		} else {
			db.prepare("UPDATE board_cards SET status = 'done', hold = NULL, updated_at = ? WHERE id = ?").run(at, current.id);
		}
		insertEvent(
			db,
			{ cardId: current.id, kind: "status", actor: author, commentId: null, payload: { status: [current.status, "done"] } },
			wakeTargets(author, [current.owner, ...current.watchers]),
			at,
		);
		return true;
	}
	if (eventKey !== undefined && current.status === "done" && eventKey !== current.sourceEventKey) {
		db.prepare("UPDATE board_cards SET source_event_key = ? WHERE id = ?").run(eventKey, current.id);
	}
	return false;
}

/** Runs an auto-card write inside a savepoint so a card failure rolls back alone without aborting the source write. */
export function withCardSavepoint<T>(db: TxDb, label: string, fn: () => T): T | undefined {
	db.exec("SAVEPOINT auto_card");
	try {
		const out = fn();
		db.exec("RELEASE auto_card");
		return out;
	} catch (e) {
		db.exec("ROLLBACK TO auto_card");
		db.exec("RELEASE auto_card");
		const message = e instanceof Error ? e.message : String(e);
		console.error(`wayne-bot: auto card ${label} failed: ${message}`);
		return undefined;
	}
}

/** Runs `fn` in one `BEGIN IMMEDIATE … COMMIT` on `db`, for callers of the caller-transaction functions above; a throw rolls back and rethrows. */
export function inImmediate<T>(db: DatabaseSync, fn: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const out = fn();
		db.exec("COMMIT");
		return out;
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
}

function cardById(db: TxDb, id: number): Card {
	const row = db.prepare(`SELECT ${cardColumns(db)} FROM board_cards WHERE id = ?`).get(id) as Row | undefined | null;
	if (!row) throw new BoardError(`no card #${id}`);
	return rowToCard(row);
}

/** A `pr:` alert carries the PR owner's name; it is not the card that tracks the agent. */
const NOT_PR_ALERT = "(source_key IS NULL OR source_key NOT LIKE 'pr:%')";

/** The card tracking `(bot, name)`: `source_key = agent:<bot>:<name>`, else the newest non-dismissed card with `owner = bot AND agent_name = name`, never a `pr:` alert. */
export function agentCardFor(db: TxDb, bot: string, name: string): Card | undefined {
	const byKey = cardBySource(db, `agent:${bot}:${name}`);
	if (byKey) return byKey;
	const row = db
		.prepare(
			`SELECT ${cardColumns(db)} FROM board_cards WHERE owner = ? AND agent_name = ? AND status != 'dismissed' AND ${NOT_PR_ALERT} ORDER BY updated_at DESC, id DESC LIMIT 1`,
		)
		.get(bot, name) as Row | undefined | null;
	return row ? rowToCard(row) : undefined;
}

function requireBindableCard(db: TxDb, cardId: number, bot: string, name: string): Card {
	const card = cardById(db, cardId);
	if (card.status === "dismissed") throw new BoardError(`card #${cardId} is dismissed`);
	if (card.sourceKey !== null && card.sourceKey.startsWith("pr:")) {
		throw new BoardError(`card #${cardId} is a PR alert (${card.sourceKey})`);
	}
	const key = `agent:${bot}:${name}`;
	if (card.sourceKey !== null && card.sourceKey.startsWith("agent:") && card.sourceKey !== key) {
		throw new BoardError(`card #${cardId} already tracks ${card.sourceKey}`);
	}
	if (card.owner !== null && card.agentName !== null && (card.owner !== bot || card.agentName !== name)) {
		const watch = db.prepare("SELECT body FROM agent_watches WHERE bot_slug = ? AND name = ?").get(card.owner, card.agentName) as Row | undefined | null;
		if (watch) {
			const entry = JSON.parse(String(watch.body)) as { closing?: unknown; gone?: unknown };
			if (!entry.closing && !entry.gone) {
				throw new BoardError(`card #${cardId} is bound to live agent ${card.owner}:${card.agentName}`);
			}
		}
	}
	return card;
}

/** Read-only bindability check: applies the same refusals as `bindAgentCard` and returns the card's current status. */
export function checkBindable(db: TxDb, cardId: number, bot: string, name: string): CardStatus {
	return requireBindableCard(db, cardId, bot, name).status;
}

/** Binds an existing card to `(bot, name)` inside the caller's transaction, superseding any earlier card and optionally activating to `working`. */
export function bindAgentCard(
	db: TxDb,
	author: string,
	cardId: number,
	bot: string,
	name: string,
	opts: { activate: boolean },
	at = new Date().toISOString(),
): { id: number; outcome: "bound" | "already"; status: CardStatus; superseded?: number } {
	const card = requireBindableCard(db, cardId, bot, name);
	const key = `agent:${bot}:${name}`;
	const prev = agentCardFor(db, bot, name);
	let superseded: number | undefined;
	if (prev && prev.id !== card.id) {
		if (LIVE_STATUSES[prev.status]) {
			const prevTargets = wakeTargets(author, [prev.owner, ...prev.watchers]);
			if (prev.hold !== null) {
				if (prev.sourceKey === key) {
					db.prepare("UPDATE board_cards SET source_key = NULL, agent_name = NULL, updated_at = ? WHERE id = ?").run(at, prev.id);
				} else {
					db.prepare("UPDATE board_cards SET agent_name = NULL, updated_at = ? WHERE id = ?").run(at, prev.id);
				}
			} else {
				if (prev.sourceKey === key) {
					db.prepare("UPDATE board_cards SET status = 'dismissed', hold = NULL, source_key = NULL, updated_at = ? WHERE id = ?").run(at, prev.id);
				} else {
					db.prepare("UPDATE board_cards SET status = 'dismissed', hold = NULL, updated_at = ? WHERE id = ?").run(at, prev.id);
				}
				insertEvent(db, { cardId: prev.id, kind: "status", actor: author, commentId: null, payload: { status: [prev.status, "dismissed"] } }, prevTargets, at);
			}
			const cm = db
				.prepare("INSERT INTO board_comments (card_id, author, body, mentions, created_at) VALUES (?, ?, ?, '[]', ?)")
				.run(prev.id, author, `superseded by #${card.id}`, at) as { lastInsertRowid: number | bigint };
			insertEvent(db, { cardId: prev.id, kind: "comment", actor: author, commentId: Number(cm.lastInsertRowid), payload: {} }, prevTargets, at);
			superseded = prev.id;
		} else if (prev.sourceKey === key) {
			db.prepare("UPDATE board_cards SET source_key = NULL WHERE id = ?").run(prev.id);
		}
	}

	const already = card.owner === bot && card.agentName === name && card.sourceKey !== null && !(prev && prev.id !== card.id);
	if (!already) {
		const nextSourceKey = card.sourceKey === null ? key : card.sourceKey;
		db.prepare("UPDATE board_cards SET source_key = ?, agent_name = ?, owner = ?, updated_at = ? WHERE id = ?").run(nextSourceKey, name, bot, at, card.id);
	}

	let status: CardStatus = card.status;
	if (opts.activate && card.hold === null && (card.status === "open" || card.status === "waiting" || card.status === "done")) {
		status = "working";
		db.prepare("UPDATE board_cards SET status = 'working', hold = NULL, updated_at = ? WHERE id = ?").run(at, card.id);
		insertEvent(
			db,
			{ cardId: card.id, kind: "status", actor: author, commentId: null, payload: { status: [card.status, "working"] } },
			wakeTargets(author, [bot, ...card.watchers]),
			at,
		);
	}

	return { id: card.id, outcome: already ? "already" : "bound", status, ...(superseded !== undefined ? { superseded } : {}) };
}

/** Updates an agent card's status by id inside the caller's transaction with one `status` event; returns false when unchanged or held. */
export function setAgentCardStatus(
	db: TxDb,
	author: string,
	cardId: number,
	status: "open" | "working" | "waiting" | "needs_you" | "done",
	at = new Date().toISOString(),
	opts?: { quiet?: boolean },
): boolean {
	if (status !== "open" && status !== "working" && status !== "waiting" && status !== "needs_you" && status !== "done") {
		throw new BoardError(`invalid agent card status ${status}`);
	}
	const current = cardById(db, cardId);
	if (current.hold !== null || current.status === status) return false;
	// Agent phase projection never holds: a projected needs_you stays unheld so the next phase can move it.
	db.prepare("UPDATE board_cards SET status = ?, hold = NULL, updated_at = ? WHERE id = ?").run(status, at, current.id);
	if (!opts?.quiet) {
		insertEvent(
			db,
			{ cardId: current.id, kind: "status", actor: author, commentId: null, payload: { status: [current.status, status] } },
			wakeTargets(author, [current.owner, ...current.watchers]),
			at,
		);
	}
	return true;
}

/** Sets or releases a hold. A hold always forces the card into needs_you. */
export function setCardHold(db: TxDb, cardId: number, hold: string | null): void {
	if (hold !== null) {
		db.prepare("UPDATE board_cards SET status = 'needs_you', hold = ? WHERE id = ?").run(hold, cardId);
	} else {
		db.prepare("UPDATE board_cards SET hold = NULL WHERE id = ?").run(cardId);
	}
}

function appendSystemComment(
	db: TxDb,
	card: Card,
	author: string,
	body: string,
	opts?: { dedup?: boolean },
	at = new Date().toISOString(),
): number | undefined {
	if (!body.trim()) throw new BoardError("comment body is empty");
	if (opts?.dedup && db.prepare("SELECT 1 FROM board_comments WHERE card_id = ? AND body = ? LIMIT 1").get(card.id, body) !== undefined) {
		return undefined;
	}
	const res = db
		.prepare("INSERT INTO board_comments (card_id, author, body, mentions, created_at) VALUES (?, ?, ?, '[]', ?)")
		.run(card.id, author, body, at) as { lastInsertRowid: number | bigint };
	const commentId = Number(res.lastInsertRowid);
	insertEvent(
		db,
		{ cardId: card.id, kind: "comment", actor: author, commentId, payload: {} },
		wakeTargets(author, [card.owner, ...card.watchers]),
		at,
	);
	return commentId;
}

/** Appends a system comment + wake event on the card holding `sourceKey`; returns undefined when missing or deduplicated. */
export function addSystemComment(
	db: TxDb,
	author: string,
	sourceKey: string,
	body: string,
	opts?: { dedup?: boolean },
	at = new Date().toISOString(),
): number | undefined {
	const card = cardBySource(db, sourceKey);
	return card ? appendSystemComment(db, card, author, body, opts, at) : undefined;
}

/** Appends a system comment + wake event on `cardId`; returns undefined when deduplicated. */
export function addSystemCommentById(
	db: TxDb,
	author: string,
	cardId: number,
	body: string,
	opts?: { dedup?: boolean },
	at = new Date().toISOString(),
): number | undefined {
	return appendSystemComment(db, cardById(db, cardId), author, body, opts, at);
}

export interface OpenCardSummary {
	id: number;
	status: CardStatus;
	kind: CardKind;
	title: string;
	updatedAt: string;
}

/** Lists live human-action cards owned by `bot` or unowned, newest first. Read-only safe on v3 DBs. */
export function openCardsFor(db: TxDb, bot: string): OpenCardSummary[] {
	const rows = db
		.prepare(
			`SELECT id, status, kind, title, updated_at FROM board_cards WHERE status IN ('open', 'waiting', 'needs_you') AND (owner = ? OR owner IS NULL) ORDER BY updated_at DESC, id DESC`,
		)
		.all(bot) as Row[];
	return rows.map((row) => ({
		id: Number(row.id),
		status: row.status as CardStatus,
		kind: row.kind as CardKind,
		title: row.title,
		updatedAt: row.updated_at,
	}));
}

/** The statuses that hold no wake; the same set the fire scan, the disarm and the settle triggers use. */
const CLOSED: Record<string, true> = { done: true, dismissed: true };

/** The wake columns a create stores. Only `set` is accepted; `{ clear: true }` stores nothing. */
function wakeForCreate(wake: WakeChange | undefined, status: CardStatus): { wakeAt: string | null; wakeCron: string | null; wakeNote: string | null } {
	if (wake === undefined || "clear" in wake) return { wakeAt: null, wakeCron: null, wakeNote: null };
	if (!("set" in wake)) throw new BoardError("--wake-note needs --wake-at or --wake-cron");
	if (CLOSED[status]) throw new BoardError(`a new card is ${status}; reopen it before setting a wake`);
	return { wakeAt: wake.set.wakeAt, wakeCron: wake.set.wakeCron, wakeNote: optionalText(wake.note) };
}

export function createCard(
	db: DatabaseSync,
	bots: ReadonlySet<string>,
	author: string,
	input: { title: string; owner?: string; watchers?: string[]; links?: string[]; summary?: string; status?: CardStatus; kind?: CardKind; agentName?: string; prRef?: string; wake?: WakeChange },
): Change<Card> {
	if (!input.title.trim()) throw new BoardError("title is empty");
	const status = input.status === undefined ? "open" : requireStatus(input.status);
	const kind = input.kind === undefined ? "work" : requireKind(input.kind);
	const agentName = optionalText(input.agentName);
	const prRef = optionalText(input.prRef, requirePrRef);
	const owner = input.owner ? requireBot(bots, input.owner, "owner") : null;
	const watchers = requireWatchers(bots, input.watchers ?? []);
	const wake = wakeForCreate(input.wake, status);
	const targets = wakeTargets(author, [owner, ...watchers]);
	const now = new Date().toISOString();
	db.exec("BEGIN IMMEDIATE");
	try {
		const res = db
			.prepare(
				"INSERT INTO board_cards (title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, hold, wake_at, wake_cron, wake_note) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			)
			.run(input.title, status, owner, JSON.stringify(watchers), JSON.stringify(input.links ?? []), input.summary ?? "", author, now, now, kind, agentName, prRef, status === "needs_you" ? author : null, wake.wakeAt, wake.wakeCron, wake.wakeNote);
		const id = Number(res.lastInsertRowid);
		const eventId = insertEvent(db, { cardId: id, kind: "created", actor: author, commentId: null, payload: { owner, status, kind } }, targets, now);
		db.exec("COMMIT");
		return { result: readCard(db, id), eventId, targets, ignoredMentions: [] };
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
}

/** The wake columns an update stores. Undefined means the card's current wake is kept. */
function wakeForUpdate(wake: WakeChange | undefined, current: Card, status: CardStatus): { wakeAt: string | null; wakeCron: string | null; wakeNote: string | null } | undefined {
	if (wake === undefined) return undefined;
	if ("clear" in wake) return { wakeAt: null, wakeCron: null, wakeNote: null };
	if (CLOSED[status]) throw new BoardError(`card #${current.id} is ${status}; reopen it before setting a wake`);
	if (!("set" in wake)) {
		if (current.wakeAt === null && current.wakeCron === null) throw new BoardError(`card #${current.id} has no wake; give --wake-at or --wake-cron`);
		return { wakeAt: current.wakeAt, wakeCron: current.wakeCron, wakeNote: optionalText(wake.note) };
	}
	return { wakeAt: wake.set.wakeAt, wakeCron: wake.set.wakeCron, wakeNote: optionalText(wake.note) };
}

/** Runs `updateCard` inside the caller's transaction. */
export function updateCardTx(
	db: TxDb,
	bots: ReadonlySet<string>,
	author: string,
	id: number,
	input: {
		title?: string;
		status?: CardStatus;
		owner?: string | null;
		watchers?: string[];
		links?: string[];
		summary?: string;
		kind?: CardKind;
		agentName?: string | null;
		prRef?: string | null;
		wake?: WakeChange;
	},
): Change<Card> {
	if (input.title !== undefined && !input.title.trim()) throw new BoardError("title is empty");
	const statusInput = input.status === undefined ? undefined : requireStatus(input.status);
	const kindInput = input.kind === undefined ? undefined : requireKind(input.kind);
	const agentInput = input.agentName === undefined ? undefined : optionalText(input.agentName);
	const prInput = input.prRef === undefined ? undefined : optionalText(input.prRef, requirePrRef);
	const ownerInput =
		input.owner === undefined || input.owner === null || input.owner === "" ? (input.owner === undefined ? undefined : null) : requireBot(bots, input.owner, "owner");
	const watchersInput = input.watchers === undefined ? undefined : requireWatchers(bots, input.watchers);
	const now = new Date().toISOString();
	const current = readCard(db, id);
	const title = input.title ?? current.title;
	const status = statusInput ?? current.status;
	const owner = ownerInput === undefined ? current.owner : ownerInput;
	const watchers = watchersInput === undefined ? current.watchers : watchersInput;
	const links = input.links ?? current.links;
	const summary = input.summary ?? current.summary;
	const kind = kindInput ?? current.kind;
	const agentName = agentInput === undefined ? current.agentName : agentInput;
	const prRef = prInput === undefined ? current.prRef : prInput;
	const hold = statusInput === undefined ? current.hold : status === "needs_you" ? author : null;
	const wake = wakeForUpdate(input.wake, current, status);

	const ownerChanged = owner !== current.owner;
	const statusChanged = status !== current.status;
	const holdChanged = hold !== current.hold;
	const wakeChanged =
		wake !== undefined && (wake.wakeAt !== current.wakeAt || wake.wakeCron !== current.wakeCron || wake.wakeNote !== current.wakeNote);
	const quietChanged =
		title !== current.title ||
		JSON.stringify(links) !== JSON.stringify(current.links) ||
		summary !== current.summary ||
		JSON.stringify(watchers) !== JSON.stringify(current.watchers) ||
		kind !== current.kind ||
		agentName !== current.agentName ||
		prRef !== current.prRef ||
		wakeChanged;
	if (!ownerChanged && !statusChanged && !holdChanged && !quietChanged) {
		return { result: current, eventId: null, targets: [], ignoredMentions: [] };
	}

	let eventKind: EventKind | null = null;
	let payload: Record<string, unknown> = {};
	if (ownerChanged) {
		eventKind = "assigned";
		payload = { owner: [current.owner, owner], ...(statusChanged ? { status: [current.status, status] } : {}) };
	} else if (statusChanged) {
		eventKind = "status";
		payload = { status: [current.status, status] };
	}
	const targets = wakeTargets(author, [owner, ...watchers]);
	const wakeAt = wake === undefined ? current.wakeAt : wake.wakeAt;
	const wakeCron = wake === undefined ? current.wakeCron : wake.wakeCron;
	const wakeNote = wake === undefined ? current.wakeNote : wake.wakeNote;
	db.prepare(
		"UPDATE board_cards SET title = ?, status = ?, owner = ?, watchers = ?, links = ?, summary = ?, updated_at = ?, kind = ?, agent_name = ?, pr_ref = ?, hold = ?, wake_at = ?, wake_cron = ?, wake_note = ? WHERE id = ?",
	).run(title, status, owner, JSON.stringify(watchers), JSON.stringify(links), summary, now, kind, agentName, prRef, hold, wakeAt, wakeCron, wakeNote, id);
	const eventId = eventKind === null ? null : insertEvent(db, { cardId: id, kind: eventKind, actor: author, commentId: null, payload }, targets, now);
	return { result: readCard(db, id), eventId, targets, ignoredMentions: [] };
}

export function updateCard(
	db: DatabaseSync,
	bots: ReadonlySet<string>,
	author: string,
	id: number,
	input: {
		title?: string;
		status?: CardStatus;
		owner?: string | null;
		watchers?: string[];
		links?: string[];
		summary?: string;
		kind?: CardKind;
		agentName?: string | null;
		prRef?: string | null;
		wake?: WakeChange;
	},
): Change<Card> {
	return inImmediate(db, () => updateCardTx(db, bots, author, id, input));
}

/** Runs `addComment` inside the caller's transaction. */
export function addCommentTx(db: TxDb, bots: ReadonlySet<string>, author: string, cardId: number, body: string): Change<Comment> {
	if (!body.trim()) throw new BoardError("comment body is empty");
	const { mentions, ignored } = extractMentions(body, bots);
	const now = new Date().toISOString();
	const card = readCard(db, cardId);
	const targets = wakeTargets(author, [card.owner, ...card.watchers, ...mentions]);
	const res = db
		.prepare("INSERT INTO board_comments (card_id, author, body, mentions, created_at) VALUES (?, ?, ?, ?, ?)")
		.run(cardId, author, body, JSON.stringify(mentions), now);
	const commentId = Number(res.lastInsertRowid);
	const eventId = insertEvent(db, { cardId, kind: "comment", actor: author, commentId, payload: {} }, targets, now);
	const comment: Comment = { id: commentId, cardId, author, body, mentions, createdAt: now };
	return { result: comment, eventId, targets, ignoredMentions: ignored };
}

export function addComment(db: DatabaseSync, bots: ReadonlySet<string>, author: string, cardId: number, body: string): Change<Comment> {
	return inImmediate(db, () => addCommentTx(db, bots, author, cardId, body));
}

export function listCards(db: DatabaseSync, filter: { status?: CardStatus; owner?: string; kind?: CardKind; all?: boolean }): Card[] {
	const where: string[] = [];
	const params: unknown[] = [];
	if (!filter.all && filter.status === undefined) where.push("status NOT IN ('done', 'dismissed')");
	if (filter.status !== undefined) {
		where.push("status = ?");
		params.push(filter.status);
	}
	if (filter.owner !== undefined) {
		where.push("owner = ?");
		params.push(filter.owner);
	}
	if (filter.kind !== undefined) {
		where.push("kind = ?");
		params.push(filter.kind);
	}
	const sql = `SELECT ${cardColumns(db)} FROM board_cards${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC, id DESC`;
	return (db.prepare(sql).all(...params) as Row[]).map(rowToCard);
}

export interface ShownAgent {
	botSlug: string;
	body: Record<string, unknown>;
}

export interface ShownPr {
	state: string | null;
	ci: string | null;
	review: string | null;
	headSha: string | null;
	syncedAt: string | null;
}

function shownAgent(db: DatabaseSync, name: string | null): ShownAgent | null {
	if (name === null) return null;
	const row = db.prepare("SELECT bot_slug, body FROM agent_watches WHERE name = ? ORDER BY bot_slug, ord LIMIT 1").get(name) as Row | undefined;
	if (!row) return null;
	return { botSlug: row.bot_slug, body: JSON.parse(row.body) };
}

/** One PR's shown snapshot: the row `prSnapshotFor` selects. `owner` is the winning watch's owner, `botSlug` its bot. */
export interface PrShownSnapshot {
	prState: string | null;
	ciState: string | null;
	reviewVerdict: string | null;
	headSha: string | null;
	owner: string;
	botSlug: string;
	syncedAt: string | null;
}

/**
 * The one `pr_watches` row shown for `(repo, number)`, across all bots. Lifecycle is the `pr_state` of the newest
 * synced row with a non-null `pr_state` (on a `synced_at` tie, MERGED or CLOSED wins: a PR never reopens from merged):
 * MERGED or CLOSED selects that row, so a sparse merged poll closes the card
 * a rich open row holds open. Otherwise the richest row whose `pr_state` is NULL or not MERGED/CLOSED is shown — a
 * terminal row never overrides a newer OPEN row. With no non-null `pr_state`, the richest row is shown. The card
 * `pr:<repo>#<n>` is global, so every reader and writer of its state goes through this one selection.
 */
export function prSnapshotFor(db: TxDb, repo: string, number: number): PrShownSnapshot | undefined {
	const cols = "pr_state, ci_state, review_verdict, head_sha, owner, bot_slug, synced_at";
	const lifecycle = db
		.prepare(
			`SELECT ${cols} FROM pr_watches WHERE repo = ? AND number = ? AND pr_state IS NOT NULL AND synced_at IS NOT NULL ORDER BY synced_at DESC, pr_state IN ('MERGED', 'CLOSED') DESC, bot_slug LIMIT 1`,
		)
		.get(repo, number) as Row | undefined;
	const terminal = lifecycle?.pr_state === "MERGED" || lifecycle?.pr_state === "CLOSED";
	const row = terminal
		? lifecycle
		: (db
				.prepare(
					lifecycle
						? `SELECT ${cols} FROM pr_watches WHERE repo = ? AND number = ? AND (pr_state IS NULL OR pr_state NOT IN ('MERGED', 'CLOSED')) ORDER BY synced_at IS NULL, (ci_state IS NULL AND review_verdict IS NULL), synced_at DESC, closed_at IS NOT NULL LIMIT 1`
						: `SELECT ${cols} FROM pr_watches WHERE repo = ? AND number = ? ORDER BY synced_at IS NULL, (ci_state IS NULL AND review_verdict IS NULL), synced_at DESC, closed_at IS NOT NULL LIMIT 1`,
				)
				.get(repo, number) as Row | undefined);
	if (!row) return undefined;
	return {
		prState: row.pr_state,
		ciState: row.ci_state,
		reviewVerdict: row.review_verdict,
		headSha: row.head_sha,
		owner: String(row.owner),
		botSlug: String(row.bot_slug),
		syncedAt: row.synced_at,
	};
}

/** The card's PR snapshot: the row `prSnapshotFor` selects, so a sparse terminal poll closes what it must and a newer open row keeps the PR open. */
function shownPr(db: DatabaseSync, prRef: string | null): ShownPr | null {
	if (prRef === null) return null;
	const hash = prRef.indexOf("#");
	const snap = prSnapshotFor(db, prRef.slice(0, hash), Number(prRef.slice(hash + 1)));
	return snap ? { state: snap.prState, ci: snap.ciState, review: snap.reviewVerdict, headSha: snap.headSha, syncedAt: snap.syncedAt } : null;
}

export function showCard(
	db: DatabaseSync,
	id: number,
): { card: Card; comments: Comment[]; pending: Array<{ targetBot: string; eventId: number }>; agent: ShownAgent | null; pr: ShownPr | null } {
	const card = readCard(db, id);
	const comments = (db.prepare("SELECT id, card_id, author, body, mentions, created_at FROM board_comments WHERE card_id = ? ORDER BY id").all(id) as Row[]).map(rowToComment);
	const pending = (
		db.prepare("SELECT target_bot, event_id FROM board_wakes WHERE card_id = ? AND delivered_at IS NULL ORDER BY id").all(id) as Row[]
	).map((row) => ({ targetBot: row.target_bot, eventId: Number(row.event_id) }));
	return { card, comments, pending, agent: shownAgent(db, card.agentName), pr: shownPr(db, card.prRef) };
}

/**
 * Fires every open card whose `wake_at` is due at `now`, one transaction per card. A card that a concurrent
 * writer disarmed or closed between the scan and its transaction is skipped. A throw rolls that card back
 * and is reported; the other cards still fire. `updated_at` is not touched.
 */
export function fireDueCardWakes(
	db: DatabaseSync,
	now: Date,
	nextSlot: (cron: string, after: Date) => Date,
	fallback: string | null,
): { fired: FiredWake[]; failed: Array<{ cardId: number; message: string }> } {
	const due = now.toISOString();
	const ids = (
		db.prepare("SELECT id FROM board_cards WHERE wake_at IS NOT NULL AND wake_at <= ? AND status NOT IN ('done', 'dismissed') ORDER BY wake_at, id").all(due) as Row[]
	).map((row) => Number(row.id));
	const fired: FiredWake[] = [];
	const failed: Array<{ cardId: number; message: string }> = [];
	for (const cardId of ids) {
		try {
			const one = inImmediate(db, () => {
				const card = readCard(db, cardId);
				if (card.wakeAt === null || card.wakeAt > due || CLOSED[card.status]) return undefined;
				const target = card.owner ?? fallback;
				if (target === null) throw new BoardError("no enabled bot to wake");
				const eventId = insertEvent(
					db,
					{ cardId, kind: "scheduled_wake", actor: "wayne-botd", commentId: null, payload: { due: card.wakeAt, cron: card.wakeCron, note: card.wakeNote } },
					[target],
					due,
				);
				if (eventId === null) throw new BoardError("no enabled bot to wake");
				let next: string | null = null;
				if (card.wakeCron === null) {
					db.prepare("UPDATE board_cards SET wake_at = NULL, wake_cron = NULL, wake_note = NULL WHERE id = ?").run(cardId);
				} else {
					next = nextSlot(card.wakeCron, now).toISOString();
					db.prepare("UPDATE board_cards SET wake_at = ? WHERE id = ?").run(next, cardId);
				}
				return { cardId, eventId, target, cron: card.wakeCron, next };
			});
			if (one) fired.push(one);
		} catch (e) {
			failed.push({ cardId, message: e instanceof Error ? e.message : String(e) });
		}
	}
	return { fired, failed };
}

export function pendingWakes(db: DatabaseSync, targetBot: string): PendingWake[] {
	const version = Number(db.prepare("PRAGMA user_version").get()?.user_version);
	const hold = version < 4 ? "NULL AS hold" : "c.hold";
	const wake = version < 5 ? NO_WAKE : "c.wake_at, c.wake_cron, c.wake_note";
	const rows = db
		.prepare(
			`
			SELECT
				w.id AS wake_id, w.event_id, w.target_bot, w.card_id,
				e.kind, e.actor, e.payload, e.created_at AS event_at,
				c.title, c.status, c.owner, c.watchers, c.links, c.summary, c.created_by, c.created_at AS card_created_at, c.updated_at, c.kind AS card_kind, c.agent_name, c.pr_ref, c.source_key, c.source_event_key, ${hold}, ${wake},
				cm.id AS comment_id, cm.card_id AS comment_card_id, cm.author AS comment_author, cm.body AS comment_body, cm.mentions AS comment_mentions, cm.created_at AS comment_created_at
			FROM board_wakes w
			JOIN board_events e ON e.id = w.event_id
			JOIN board_cards c ON c.id = w.card_id
			LEFT JOIN board_comments cm ON cm.id = e.comment_id
			WHERE w.target_bot = ? AND w.delivered_at IS NULL
			ORDER BY w.id
			`,
		)
		.all(targetBot) as Row[];
	return rows.map((row) => ({
		wakeId: Number(row.wake_id),
		eventId: Number(row.event_id),
		targetBot: row.target_bot,
		cardId: Number(row.card_id),
		kind: row.kind,
		actor: row.actor,
		card: rowToCard({
			id: row.card_id,
			title: row.title,
			status: row.status,
			owner: row.owner,
			watchers: row.watchers,
			links: row.links,
			summary: row.summary,
			created_by: row.created_by,
			created_at: row.card_created_at,
			updated_at: row.updated_at,
			kind: row.card_kind,
			agent_name: row.agent_name,
			pr_ref: row.pr_ref,
			source_key: row.source_key,
			source_event_key: row.source_event_key,
			hold: row.hold,
			wake_at: row.wake_at,
			wake_cron: row.wake_cron,
			wake_note: row.wake_note,
		}),
		comment: row.comment_id === null ? null : rowToComment({
			id: row.comment_id,
			card_id: row.comment_card_id,
			author: row.comment_author,
			body: row.comment_body,
			mentions: row.comment_mentions,
			created_at: row.comment_created_at,
		}),
		payload: JSON.parse(row.payload),
		createdAt: row.event_at,
	}));
}

export function markDelivered(db: DatabaseSync, wakeIds: number[], at: string): number {
	if (wakeIds.length === 0) return 0;
	db.exec("BEGIN IMMEDIATE");
	try {
		const placeholders = wakeIds.map(() => "?").join(", ");
		const res = db.prepare(`UPDATE board_wakes SET delivered_at = ? WHERE id IN (${placeholders}) AND delivered_at IS NULL`).run(at, ...wakeIds);
		db.exec("COMMIT");
		return Number(res.changes);
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
}

/** Whether the wake for `(event, target)` has been delivered — the CLI's wake line after ringing. */
export function wakeDelivered(db: DatabaseSync, eventId: number, target: string): boolean {
	return db.prepare("SELECT id FROM board_wakes WHERE event_id = ? AND target_bot = ? AND delivered_at IS NOT NULL").get(eventId, target) !== undefined;
}
