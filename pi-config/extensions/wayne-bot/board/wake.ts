/**
 * The wake drain: one bot's pending board wakes become one `board-wake` message, sent once per binding,
 * and marked delivered once the session branch holds that message. The caller (HomeBinding) owns the
 * session and the send; this module owns the message and the two-phase ack, so a crash before
 * persistence re-sends on the next binding while an appended wake is never sent twice.
 */
import type { DatabaseSync } from "node:sqlite";
import type { BellReply } from "./bell.ts";
import { localStamp } from "./wake-time.ts";
import { markDelivered, pendingWakes, type PendingWake } from "../state/board.ts";

export type WakeSend = (
	message: { customType: "board-wake"; content: string; display: true; details: { wakeIds: number[]; eventIds: number[]; cardIds: number[] } },
	options: { triggerTurn: true },
) => void;

const COMMENT_LIMIT = 1500;

function clipText(body: string, cardId: number): string {
	if (body.length <= COMMENT_LIMIT) return body;
	return `${body.slice(0, COMMENT_LIMIT)}… (wb board show ${cardId} for the rest)`;
}

function commentText(row: PendingWake): string {
	const comment = row.comment;
	if (comment === null) throw new Error(`comment event ${row.eventId} has no comment row`);
	return clipText(comment.body, row.cardId);
}

function describe(row: PendingWake): string {
	const payload = row.payload;
	switch (row.kind) {
		case "created":
			return `${row.actor} created it`;
		case "assigned": {
			const [, owner] = payload.owner as [string | null, string | null];
			const status = payload.status as [string, string] | undefined;
			return `${row.actor} assigned ${owner ?? "nobody"}${status ? `, status ${status[1]}` : ""}`;
		}
		case "status": {
			const [, status] = payload.status as [string, string];
			return `${row.actor} set status ${status}`;
		}
		case "comment":
			return `${row.actor} commented: "${commentText(row)}"`;
		case "scheduled_wake": {
			const due = localStamp(payload.due as string);
			const today = localStamp(new Date().toISOString()).slice(0, 10);
			const when = due.slice(0, 10) === today ? due.slice(11) : due;
			const cron = payload.cron as string | null;
			const note = payload.note as string | null;
			return `scheduled wake (due ${when}${cron ? `, cron ${cron}` : ""})${note ? `: "${clipText(note, row.cardId)}"` : ""}`;
		}
		default:
			return `event ${row.kind} by ${row.actor}`;
	}
}

/** The message body for one bot's wakes: a header, one line per wake, and the commands that read and answer them. */
export function renderWake(rows: PendingWake[]): string {
	const slug = rows[0]!.targetBot;
	const lines = [`Board: ${rows.length} update${rows.length === 1 ? "" : "s"} for ${slug}`];
	for (const row of rows) {
		lines.push(`#${row.cardId} [${row.card.status}] "${row.card.title}" (owner ${row.card.owner ?? "none"}): ${describe(row)}`);
	}
	const cards = [...new Set(rows.map((row) => row.cardId))].join(", ");
	lines.push(`Read: wb board show ${cards} · Reply: wb board comment ${cards} · Change: wb board update ${cards}`);
	return lines.join("\n");
}

/** The wake ids a session branch already carries: `wakeIds` of every `board-wake` message, as stored or as a bare message. */
export function wakeIdsInBranch(entries: ReadonlyArray<unknown>): Set<number> {
	const ids = new Set<number>();
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const e = entry as { type?: unknown; customType?: unknown; details?: { wakeIds?: unknown } };
		if (e.type !== undefined && e.type !== "custom_message") continue;
		if (e.customType !== "board-wake" || !Array.isArray(e.details?.wakeIds)) continue;
		for (const id of e.details.wakeIds) if (Number.isInteger(id)) ids.add(id as number);
	}
	return ids;
}

/**
 * Deliver every pending wake of `slug` with two-phase acknowledgement. Rows already present in the
 * session branch are marked delivered without sending; rows this binding already sent stay in flight;
 * remaining rows go out in one `board-wake` message and enter `sent` without being marked yet.
 */
export function drainWakes(db: DatabaseSync, slug: string, send: WakeSend, sent: Set<number>, seenInSession: () => ReadonlySet<number>): BellReply {
	const rows = pendingWakes(db, slug);
	if (rows.length === 0) return { state: "idle-empty", delivered: [] };
	const seen = seenInSession();
	const ack = rows.filter((r) => seen.has(r.wakeId));
	if (ack.length > 0) {
		markDelivered(db, ack.map((r) => r.wakeId), new Date().toISOString());
	}
	const fresh = rows.filter((r) => !seen.has(r.wakeId) && !sent.has(r.wakeId));
	if (fresh.length === 0) return { state: "idle-empty", delivered: [] };
	send(
		{
			customType: "board-wake",
			content: renderWake(fresh),
			display: true,
			details: {
				wakeIds: fresh.map((r) => r.wakeId),
				eventIds: fresh.map((r) => r.eventId),
				cardIds: [...new Set(fresh.map((r) => r.cardId))],
			},
		},
		{ triggerTurn: true },
	);
	for (const r of fresh) sent.add(r.wakeId);
	return { state: "delivered", delivered: fresh.map((r) => r.eventId) };
}
