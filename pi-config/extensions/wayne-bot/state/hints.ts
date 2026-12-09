/**
 * Scheduled hints on the shared state database, partitioned by `bot_slug`. This module owns all `hints` SQL;
 * `inbox hint add|ls|done` and `inbox/context-inject.ts` read and acknowledge through it.
 */
import { parseStamp } from "../inbox/cli/jobs.ts";
import { clean, InboxError, stamp } from "../inbox/cli/ledger.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import { withBotRead, withBotWrite } from "./db.ts";

/** One scheduled hint of a bot. */
export interface Hint {
	key: string;
	text: string;
	dueAt: string;
	everyMinutes?: number;
	createdAt: string;
	injectedAt?: string;
	doneAt?: string;
}

/** Maps a driver failure on the state database (a StateError with the driver's message) to an InboxError. */
function mapped<T>(f: () => T): T {
	try {
		return f();
	} catch (e) {
		if (e instanceof InboxError) throw e;
		throw new InboxError(e instanceof Error ? e.message : String(e));
	}
}

function checkDueAt(text: string): string {
	const trimmed = clean(text);
	const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(trimmed);
	if (!m) throw new InboxError(`bad time '${text}', expected YYYY-MM-DD HH:MM`);
	const d = parseStamp(trimmed);
	const [, y, mo, day, h, min, s] = m;
	if (
		d.getFullYear() !== Number(y) ||
		d.getMonth() !== Number(mo) - 1 ||
		d.getDate() !== Number(day) ||
		d.getHours() !== Number(h) ||
		d.getMinutes() !== Number(min) ||
		d.getSeconds() !== Number(s ?? 0)
	) {
		throw new InboxError(`invalid calendar time '${text}'`);
	}
	return trimmed;
}

function advanceDue(dueAt: string, everyMinutes: number, now: Date): string {
	const due = parseStamp(dueAt);
	const stepMs = everyMinutes * 60_000;
	const elapsed = now.getTime() - due.getTime();
	const periods = elapsed >= 0 ? Math.floor(elapsed / stepMs) + 1 : 1;
	const next = new Date(due.getTime() + periods * stepMs);
	return stamp(next, next.getSeconds() !== 0);
}

const COLS = "id, key, text, due_at, every_minutes, created_at, injected_at, done_at";

function toHint(r: Record<string, unknown>): Hint {
	return {
		key: String(r.key),
		text: String(r.text),
		dueAt: String(r.due_at),
		...(r.every_minutes !== null && r.every_minutes !== undefined ? { everyMinutes: Number(r.every_minutes) } : {}),
		createdAt: String(r.created_at),
		...(r.injected_at !== null && r.injected_at !== undefined ? { injectedAt: String(r.injected_at) } : {}),
		...(r.done_at !== null && r.done_at !== undefined ? { doneAt: String(r.done_at) } : {}),
	};
}

/** Upserts one scheduled hint by `(bot_slug, key)`; clears `injected_at` and `done_at` so a re-added key is active again. */
export function putHint(store: InboxStore, h: { key: string; text: string; dueAt: string; everyMinutes?: number }): Hint {
	const key = clean(h.key);
	if (!key) throw new InboxError("hint key must not be empty");
	const text = clean(h.text);
	if (!text) throw new InboxError("hint text must not be empty");
	const dueAt = checkDueAt(h.dueAt);
	if (h.everyMinutes !== undefined && (!Number.isInteger(h.everyMinutes) || h.everyMinutes < 1)) {
		throw new InboxError("--every must be a positive whole number of minutes");
	}
	const everyMinutes = h.everyMinutes ?? null;
	const createdAt = stamp(new Date(), true);
	return mapped(() =>
		withBotWrite(store, (db) => {
			db.prepare(
				`INSERT INTO hints (bot_slug, key, text, due_at, every_minutes, created_at)
				 VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(bot_slug, key) DO UPDATE SET
				   text = excluded.text,
				   due_at = excluded.due_at,
				   every_minutes = excluded.every_minutes,
				   injected_at = NULL,
				   done_at = NULL`,
			).run(store.slug, key, text, dueAt, everyMinutes, createdAt);
			const row = db.prepare(`SELECT ${COLS} FROM hints WHERE bot_slug = ? AND key = ?`).get(store.slug, key);
			return toHint(row!);
		}),
	);
}

/** Lists hints of this bot ordered by `due_at, id`; closed ones only with `all`. */
export function listHints(store: InboxStore, opts?: { all?: boolean }): Hint[] {
	return mapped(() =>
		withBotRead(store, [], (db) =>
			db
				.prepare(`SELECT ${COLS} FROM hints WHERE bot_slug = ?${opts?.all ? "" : " AND done_at IS NULL"} ORDER BY due_at ASC, id ASC`)
				.all(store.slug)
				.map(toHint),
		),
	);
}

/** Open hints due at or before `now`, oldest first, carrying their row `id` for branch acknowledgement. */
export function dueHints(store: InboxStore, now: Date): Array<Hint & { id: number }> {
	const cutoff = stamp(now, true);
	return mapped(() =>
		withBotRead(store, [], (db) =>
			db
				.prepare(`SELECT ${COLS} FROM hints WHERE bot_slug = ? AND done_at IS NULL AND due_at <= ? ORDER BY due_at ASC, id ASC`)
				.all(store.slug, cutoff)
				.map((r) => ({ id: Number(r.id), ...toHint(r) })),
		),
	);
}

/**
 * Acknowledges `(id, dueAt)` pairs found in the session branch. Each pair updates only while its row is open and
 * `due_at` still equals `dueAt`: one-off hints get `done_at`, repeating hints advance `due_at` by whole `every_minutes`
 * periods past `now`. Returns total rows changed.
 */
export function ackHints(store: InboxStore, sent: Array<{ id: number; dueAt: string }>, now: Date): number {
	if (sent.length === 0) return 0;
	const nowStamp = stamp(now, true);
	return mapped(() =>
		withBotWrite(store, (db) => {
			const select = db.prepare("SELECT every_minutes FROM hints WHERE id = ? AND bot_slug = ? AND due_at = ? AND done_at IS NULL");
			const markDone = db.prepare("UPDATE hints SET done_at = ?, injected_at = ? WHERE id = ? AND bot_slug = ? AND due_at = ? AND done_at IS NULL");
			const advance = db.prepare("UPDATE hints SET due_at = ?, injected_at = ? WHERE id = ? AND bot_slug = ? AND due_at = ? AND done_at IS NULL");
			let changes = 0;
			for (const item of sent) {
				const row = select.get(item.id, store.slug, item.dueAt);
				if (!row) continue;
				if (row.every_minutes === null || row.every_minutes === undefined) {
					changes += markDone.run(nowStamp, nowStamp, item.id, store.slug, item.dueAt).changes;
				} else {
					const nextDue = advanceDue(item.dueAt, Number(row.every_minutes), now);
					changes += advance.run(nextDue, nowStamp, item.id, store.slug, item.dueAt).changes;
				}
			}
			return changes;
		}),
	);
}

/** Marks an open hint with `key` done; returns whether an open row changed. */
export function doneHint(store: InboxStore, key: string): boolean {
	const k = clean(key);
	if (!k) throw new InboxError("hint key must not be empty");
	return mapped(() =>
		withBotWrite(store, (db) =>
			db.prepare("UPDATE hints SET done_at = ? WHERE bot_slug = ? AND key = ? AND done_at IS NULL").run(stamp(new Date(), true), store.slug, k).changes > 0,
		),
	);
}
