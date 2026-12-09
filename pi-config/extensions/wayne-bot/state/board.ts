/**
 * The shared board on `wayne-bot.sqlite`: schema v1 for cards, append-only comments, change events,
 * and the wake outbox. Plain node only (no pi import), so `bin/board` on node and the plugin in omp
 * share it. All board SQL lives here; every mutation is one `BEGIN IMMEDIATE … COMMIT`, so a change
 * and the wakes it causes commit or roll back together, and concurrent writers queue on `busy_timeout`.
 */
import { existsSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { botsRoot, SLUG } from "../bots/registry.ts";
import { SCHEMA_V1, SCHEMA_VERSION, stateDbPath } from "./db.ts";
import { importLegacyBoard, isSqliteFile } from "./legacy-import.ts";

export type CardStatus = "open" | "working" | "waiting" | "done";
export const CARD_STATUSES: readonly CardStatus[] = ["open", "working", "waiting", "done"];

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
}

export interface Comment {
	id: number;
	cardId: number;
	author: string;
	body: string;
	mentions: string[];
	createdAt: string;
}

export type EventKind = "created" | "assigned" | "status" | "comment";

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

function userVersion(db: DatabaseSync): number {
	const row = db.prepare("PRAGMA user_version").get() as Row; // node:sqlite returns `{ user_version: n }`
	return Number(row.user_version);
}

/** Bring the file to the newest version this build knows. Re-reads inside the write lock: another process may have migrated first. */
function migrate(db: DatabaseSync): void {
	if (userVersion(db) >= SCHEMA_VERSION) return;
	db.exec("BEGIN IMMEDIATE");
	try {
		if (userVersion(db) < SCHEMA_VERSION) {
			db.exec(SCHEMA_V1);
			db.exec(`PRAGMA user_version = ${SCHEMA_VERSION}`);
		}
		db.exec("COMMIT");
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
}

/**
 * The board database (`stateDbPath(root)`). A writer (`create: true`) makes the directory and the file
 * and migrates it; a reader gets `undefined` when both `wayne-bot.sqlite` and a legacy `board.sqlite`
 * are absent, so a bot that never uses the board never creates it. If a legacy `board.sqlite` exists,
 * even a read opens with create so the one-time import runs before reading.
 */
export function openBoard(opts: { root?: string; busyTimeoutMs: number; create: boolean }): DatabaseSync | undefined {
	const root = opts.root ?? botsRoot();
	const file = stateDbPath(root);
	const hasLegacy = isSqliteFile(join(root, "board.sqlite"));
	if (!opts.create && !existsSync(file) && !hasLegacy) return undefined;
	if (opts.create || hasLegacy) mkdirSync(dirname(file), { recursive: true });
	if (hasLegacy || existsSync(file)) importLegacyBoard(root, { busyTimeoutMs: opts.busyTimeoutMs });
	const db = new DatabaseSync(file);
	db.exec(`PRAGMA busy_timeout=${opts.busyTimeoutMs}`);
	if (opts.create || hasLegacy) db.exec("PRAGMA journal_mode=WAL");
	db.exec("PRAGMA synchronous=NORMAL");
	db.exec("PRAGMA foreign_keys=ON");
	migrate(db);
	return db;
}

/** The mention rule has one owner: `@slug` straight from the registry's `SLUG`, not preceded by a letter, digit, `_`, `@` or `.` (so `user@amd.com` is not a mention). */
const MENTION = new RegExp(
	"(?<![A-Za-z0-9_@.])@(" + SLUG.source.replace(/^\^/, "").replace(/\$$/, "") + ")(?![a-z0-9-])",
	"g",
);

/** Mentioned slugs of existing bots and the `@`-shaped tokens that are not bots, each deduped in first-seen order. */
export function extractMentions(body: string, bots: ReadonlySet<string>): { mentions: string[]; ignored: string[] } {
	const mentions: string[] = [];
	const ignored: string[] = [];
	const seen = new Set<string>();
	for (const match of body.matchAll(MENTION)) {
		const slug = match[1]!;
		if (seen.has(slug)) continue;
		seen.add(slug);
		if (bots.has(slug)) mentions.push(slug);
		else ignored.push(slug);
	}
	return { mentions, ignored };
}

type Row = Record<string, any>;

const CARD_COLUMNS = "id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at";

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

function readCard(db: DatabaseSync, id: number): Card {
	const row = db.prepare(`SELECT ${CARD_COLUMNS} FROM board_cards WHERE id = ?`).get(id);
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

function requireWatchers(bots: ReadonlySet<string>, watchers: string[]): string[] {
	return watchers.map((w) => requireBot(bots, w, "watcher"));
}

/** One `board_events` row plus one pending `board_wakes` row per target, inside the caller's transaction. */
function insertEvent(
	db: DatabaseSync,
	event: { cardId: number; kind: EventKind; actor: string; commentId: number | null; payload: Record<string, unknown> },
	targets: string[],
	at: string,
): number | null {
	if (targets.length === 0) return null;
	const res = db
		.prepare("INSERT INTO board_events (card_id, kind, actor, comment_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?)")
		.run(event.cardId, event.kind, event.actor, event.commentId, JSON.stringify(event.payload), at);
	const eventId = Number(res.lastInsertRowid);
	const wake = db.prepare("INSERT INTO board_wakes (event_id, target_bot, card_id, created_at) VALUES (?, ?, ?, ?)");
	for (const target of targets) wake.run(eventId, target, event.cardId, at);
	return eventId;
}

export function createCard(
	db: DatabaseSync,
	bots: ReadonlySet<string>,
	author: string,
	input: { title: string; owner?: string; watchers?: string[]; links?: string[]; summary?: string; status?: CardStatus },
): Change<Card> {
	if (!input.title.trim()) throw new BoardError("title is empty");
	const status = input.status === undefined ? "open" : requireStatus(input.status);
	const owner = input.owner ? requireBot(bots, input.owner, "owner") : null;
	const watchers = requireWatchers(bots, input.watchers ?? []);
	const targets = wakeTargets(author, [owner, ...watchers]);
	const now = new Date().toISOString();
	db.exec("BEGIN IMMEDIATE");
	try {
		const res = db
			.prepare("INSERT INTO board_cards (title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
			.run(input.title, status, owner, JSON.stringify(watchers), JSON.stringify(input.links ?? []), input.summary ?? "", author, now, now);
		const id = Number(res.lastInsertRowid);
		const eventId = insertEvent(db, { cardId: id, kind: "created", actor: author, commentId: null, payload: { owner, status } }, targets, now);
		db.exec("COMMIT");
		return { result: readCard(db, id), eventId, targets, ignoredMentions: [] };
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
}

export function updateCard(
	db: DatabaseSync,
	bots: ReadonlySet<string>,
	author: string,
	id: number,
	input: { title?: string; status?: CardStatus; owner?: string | null; watchers?: string[]; links?: string[]; summary?: string },
): Change<Card> {
	if (input.title !== undefined && !input.title.trim()) throw new BoardError("title is empty");
	const statusInput = input.status === undefined ? undefined : requireStatus(input.status);
	const ownerInput =
		input.owner === undefined || input.owner === null || input.owner === "" ? (input.owner === undefined ? undefined : null) : requireBot(bots, input.owner, "owner");
	const watchersInput = input.watchers === undefined ? undefined : requireWatchers(bots, input.watchers);
	const now = new Date().toISOString();
	/* Everything below reads and computes inside the write lock: a writer queued on busy_timeout
	 * must diff against the state it locks, or it silently undoes the writer that committed before it. */
	db.exec("BEGIN IMMEDIATE");
	try {
		const current = readCard(db, id);
		const title = input.title ?? current.title;
		const status = statusInput ?? current.status;
		const owner = ownerInput === undefined ? current.owner : ownerInput;
		const watchers = watchersInput === undefined ? current.watchers : watchersInput;
		const links = input.links ?? current.links;
		const summary = input.summary ?? current.summary;

		const ownerChanged = owner !== current.owner;
		const statusChanged = status !== current.status;
		const quietChanged =
			title !== current.title ||
			JSON.stringify(links) !== JSON.stringify(current.links) ||
			summary !== current.summary ||
			JSON.stringify(watchers) !== JSON.stringify(current.watchers);
		if (!ownerChanged && !statusChanged && !quietChanged) {
			db.exec("COMMIT");
			return { result: current, eventId: null, targets: [], ignoredMentions: [] };
		}

		let kind: EventKind | null = null;
		let payload: Record<string, unknown> = {};
		if (ownerChanged) {
			kind = "assigned";
			payload = { owner: [current.owner, owner], ...(statusChanged ? { status: [current.status, status] } : {}) };
		} else if (statusChanged) {
			kind = "status";
			payload = { status: [current.status, status] };
		}
		const targets = wakeTargets(author, [owner, ...watchers]);
		db.prepare("UPDATE board_cards SET title = ?, status = ?, owner = ?, watchers = ?, links = ?, summary = ?, updated_at = ? WHERE id = ?")
			.run(title, status, owner, JSON.stringify(watchers), JSON.stringify(links), summary, now, id);
		const eventId = kind === null ? null : insertEvent(db, { cardId: id, kind, actor: author, commentId: null, payload }, targets, now);
		db.exec("COMMIT");
		return { result: readCard(db, id), eventId, targets, ignoredMentions: [] };
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
}

export function addComment(db: DatabaseSync, bots: ReadonlySet<string>, author: string, cardId: number, body: string): Change<Comment> {
	if (!body.trim()) throw new BoardError("comment body is empty");
	const { mentions, ignored } = extractMentions(body, bots);
	const now = new Date().toISOString();
	db.exec("BEGIN IMMEDIATE");
	try {
		const card = readCard(db, cardId);
		const targets = wakeTargets(author, [card.owner, ...card.watchers, ...mentions]);
		const res = db
			.prepare("INSERT INTO board_comments (card_id, author, body, mentions, created_at) VALUES (?, ?, ?, ?, ?)")
			.run(cardId, author, body, JSON.stringify(mentions), now);
		const commentId = Number(res.lastInsertRowid);
		const eventId = insertEvent(db, { cardId, kind: "comment", actor: author, commentId, payload: {} }, targets, now);
		db.exec("COMMIT");
		const comment: Comment = { id: commentId, cardId, author, body, mentions, createdAt: now };
		return { result: comment, eventId, targets, ignoredMentions: ignored };
	} catch (e) {
		db.exec("ROLLBACK");
		throw e;
	}
}

export function listCards(db: DatabaseSync, filter: { status?: CardStatus; owner?: string; all?: boolean }): Card[] {
	const where: string[] = [];
	const params: unknown[] = [];
	if (!filter.all) where.push("status != 'done'");
	if (filter.status !== undefined) {
		where.push("status = ?");
		params.push(filter.status);
	}
	if (filter.owner !== undefined) {
		where.push("owner = ?");
		params.push(filter.owner);
	}
	const sql = `SELECT ${CARD_COLUMNS} FROM board_cards${where.length ? " WHERE " + where.join(" AND ") : ""} ORDER BY updated_at DESC, id DESC`;
	return (db.prepare(sql).all(...params) as Row[]).map(rowToCard);
}

export function showCard(db: DatabaseSync, id: number): { card: Card; comments: Comment[]; pending: Array<{ targetBot: string; eventId: number }> } {
	const card = readCard(db, id);
	const comments = (db.prepare("SELECT id, card_id, author, body, mentions, created_at FROM board_comments WHERE card_id = ? ORDER BY id").all(id) as Row[]).map(rowToComment);
	const pending = (
		db.prepare("SELECT target_bot, event_id FROM board_wakes WHERE card_id = ? AND delivered_at IS NULL ORDER BY id").all(id) as Row[]
	).map((row) => ({ targetBot: row.target_bot, eventId: Number(row.event_id) }));
	return { card, comments, pending };
}

export function pendingWakes(db: DatabaseSync, targetBot: string): PendingWake[] {
	const rows = db
		.prepare(
			`
			SELECT
				w.id AS wake_id, w.event_id, w.target_bot, w.card_id,
				e.kind, e.actor, e.payload, e.created_at AS event_at,
				c.title, c.status, c.owner, c.watchers, c.links, c.summary, c.created_by, c.created_at AS card_created_at, c.updated_at,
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
