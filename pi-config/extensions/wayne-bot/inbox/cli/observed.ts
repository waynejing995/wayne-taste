/**
 * What is known about each watched agent session: one record per watch in cursor `observed` on the state database,
 * written by both sensors (the probe, and the event tailer of the m365 inbox extension). Rows are made on a change
 * of the record, by whichever sensor sees it first, so one turn end seen by both is one row.
 *
 * Every access reads the cursor, and every change is a read-modify-write under `cursors/agents.json.lock`: the probe
 * is a child process and the tailer lives in the coordinator, so no process may keep a copy in memory.
 */
import * as fs from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import { projectAgentCard } from "../../state/auto-cards.ts";
import { withCardSavepoint } from "../../state/board.ts";
import { getCursor } from "../../state/cursors.ts";
import { inboxErrors, signalChange, withBotWrite } from "../../state/db.ts";
import { ensureBotImported } from "../../state/legacy-import.ts";
import { markGoneTx } from "../../state/watches.ts";
import type { SqliteDb } from "./sqlite.ts";
import { InboxError, stamp } from "./ledger.ts";
import type { InboxStore } from "./store.ts";

export type Phase = "working" | "asking" | "idle" | "gone";

export interface Observed {
	phase: Phase;
	/** ms, the pane host's clock. Only moves forward: an observation older than it is dropped. */
	at: number;
	by: "event" | "probe";
	/** Turn-end error text of an `idle` phase (present only while phase is `idle`). */
	error?: string;
	/** The agent process last seen in the pane. Kept after `gone`: it is what a resume needs. */
	agent?: { pid: number; session: string; sessionFile: string; cwd: string };
	/** Probe: an ask seen but not yet recorded. It becomes a row on its second sighting. */
	ask?: { id: string; sightings: number };
	/** Epoch seconds of the last output (stall and idle minutes). */
	active?: number;
	/** Pane text hash, for a mux with no session file. */
	text?: string;
	/** The digest entry last sent for this session. */
	digested?: string;
}

export interface ObservedFile {
	watches: Record<string, Observed>;
	digest?: { at: number };
}

/** A holder writes the rows its change owes before it lets go, and a row can wait 12 s on the ledger lock. */
const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 40_000;

/** The records as they are now. Absent cursor is no observation yet. */
export function readObserved(store: InboxStore): ObservedFile {
	const saved = getCursor<Partial<ObservedFile>>(store, "observed");
	if (!saved) return { watches: {} };
	return { ...saved, watches: saved.watches ?? {} };
}

/** What a change owes the commit: a gone mark of a watch, applied in the commit's transaction. */
export interface ObservedTx {
	markGone(name: string, since: string | undefined, resultStatus: string | undefined): void;
}

/** The fields of a record the card reads, as they were before a change. */
type Seen = Pick<Observed, "phase" | "error" | "at">;

/**
 * Whether a watch's record changed in the way its card reads: its phase or error changed, or it just became current for
 * its dispatch (before absent or older than `since`, after at or after it: the freshness rule `projectAgentCard` applies).
 */
function recordChanged(prev: Seen | undefined, next: Observed, since: string | undefined): boolean {
	if (prev === undefined || prev.phase !== next.phase || prev.error !== next.error) return true;
	const sinceMs = since === undefined ? NaN : Date.parse(since);
	return Number.isFinite(sinceMs) && next.at >= sinceMs && prev.at < sinceMs;
}

/** The `since` of a watch's entry, read inside the caller's transaction. */
function sinceOf(db: SqliteDb, bot: string, name: string): string | undefined {
	const row = db.prepare("SELECT body FROM agent_watches WHERE bot_slug = ? AND name = ?").get(bot, name);
	return row === undefined ? undefined : (JSON.parse(String(row.body)) as { since?: string }).since;
}

/**
 * The one commit of a record change, in one `BEGIN IMMEDIATE`: the cursor, the queued gone marks, and the projection of
 * every watch whose record changed or was gone-marked. Each projection runs in its own savepoint, so a failed card write
 * is logged and rolled back alone while the cursor and the gone marks still commit.
 */
function commitObserved(store: InboxStore, state: ObservedFile, before: Map<string, Seen>, gone: Array<{ name: string; since: string | undefined; resultStatus: string | undefined }>): void {
	const bot = store.slug;
	inboxErrors(() =>
		withBotWrite(store, (db) => {
			db.prepare(
				"INSERT INTO cursors (bot_slug, name, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(bot_slug, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			).run(bot, "observed", JSON.stringify(state), stamp(new Date(), true));
			const goneNames = new Set<string>();
			for (const g of gone) {
				markGoneTx(db, bot, g.name, g.since, g.resultStatus);
				goneNames.add(g.name);
			}
			for (const [name, watch] of Object.entries(state.watches)) {
				if (!goneNames.has(name) && !recordChanged(before.get(name), watch, sinceOf(db, bot, name))) continue;
				withCardSavepoint(db, `agent-phase ${name}`, () => projectAgentCard(db, bot, name, watch));
			}
		}),
	);
	if (gone.length > 0) signalChange(store);
}

/**
 * One read-modify-write of the records under their lock. `change` edits the state object in place and queues the gone
 * marks it owes through `tx`; it may await, but no SQLite transaction is held across it. When it throws, nothing is
 * saved, so the same change is seen (and owed) again. A record keeps `error` only while its phase is `idle`.
 */
export async function updateObserved<T>(store: InboxStore, change: (state: ObservedFile, tx: ObservedTx) => T | Promise<T>): Promise<T> {
	ensureBotImported(store);
	const lock = store.file("cursors", "agents.json.lock");
	fs.mkdirSync(store.file("cursors"), { recursive: true });
	const deadline = Date.now() + LOCK_WAIT_MS;
	for (;;) {
		try {
			fs.closeSync(fs.openSync(lock, "wx"));
			break;
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
			// Released between the create and the stat: age 0, try again.
			const age = Date.now() - (fs.statSync(lock, { throwIfNoEntry: false })?.mtimeMs ?? Date.now());
			if (age > LOCK_STALE_MS) fs.rmSync(lock, { force: true });
			else if (Date.now() > deadline) throw new InboxError(`${lock} is held by another writer`);
			else await sleep(20);
		}
	}
	try {
		const state = readObserved(store);
		const before = new Map(Object.entries(state.watches).map(([name, w]) => [name, { phase: w.phase, error: w.error, at: w.at }]));
		const gone: Array<{ name: string; since: string | undefined; resultStatus: string | undefined }> = [];
		const out = await change(state, { markGone: (name, since, resultStatus) => void gone.push({ name, since, resultStatus }) });
		for (const watch of Object.values(state.watches)) if (watch.phase !== "idle") delete watch.error;
		commitObserved(store, state, before, gone);
		return out;
	} finally {
		fs.rmSync(lock, { force: true });
	}
}
