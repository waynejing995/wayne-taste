/**
 * Scheduled job run state and fire claims on the shared state database, partitioned by `bot_slug`.
 * This module owns all `schedule_state` and `schedule_claims` SQL and the one-time import of job run fields
 * from `rules.yaml` through `SCHEDULE_KIND`.
 */
import { existsSync } from "node:fs";
import { isMap, isSeq } from "yaml";
import type { Job } from "../inbox/cli/jobs.ts";
import { InboxError, readRulesFile } from "../inbox/cli/ledger.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import { inboxErrors, withBotWrite } from "./db.ts";
import { readKind, registerKind, type KindSpec } from "./legacy-import.ts";

export const RUN_FIELDS = [
	"next_fire",
	"last",
	"last_ok",
	"fires",
	"streak",
	"backoff_until",
	"incident_row",
	"turn_fire",
	"backfill_since",
] as const;

export type RunState = Pick<Job, (typeof RUN_FIELDS)[number]>;

/** The run fields set on one job. */
export function pickRunState(job: { [k in (typeof RUN_FIELDS)[number]]?: unknown }): RunState {
	const state: Record<string, unknown> = {};
	for (const field of RUN_FIELDS) if (job[field] !== undefined) state[field] = job[field];
	return state as RunState;
}

function readLegacyScheduleState(store: InboxStore): Array<[string, RunState]> {
	const file = store.file("rules.yaml");
	if (!existsSync(file)) return [];
	const items = readRulesFile(store).schedule ?? [];
	if (!Array.isArray(items)) throw new InboxError(`${file}: \`schedule\` must be a list`);
	const out: Array<[string, RunState]> = [];
	for (const raw of items) {
		if (typeof raw !== "object" || raw === null) continue;
		const job = raw as Record<string, unknown>;
		if (typeof job.name !== "string") continue;
		const state = pickRunState(job);
		if (Object.keys(state).length > 0) out.push([job.name, state]);
	}
	return out;
}

/** The one-time import of runtime fields from `rules.yaml` `schedule` entries into `schedule_state`. */
export const SCHEDULE_KIND: KindSpec<Array<[string, RunState]>> = {
	kind: "schedule",
	locks: ["rules.yaml.lock"],
	sources: ["rules.yaml"],
	read: readLegacyScheduleState,
	insert: (db, store, payload) => {
		const st = db.prepare("INSERT INTO schedule_state (bot_slug, job, body) VALUES (?, ?, ?)");
		for (const [name, state] of payload) st.run(store.slug, name, JSON.stringify(state));
		return { schedule: payload.length };
	},
	rules: (doc) => {
		const lifted: string[] = [];
		const list = doc.get("schedule", true);
		if (isSeq(list)) {
			for (const item of list.items) {
				if (!isMap(item)) continue;
				for (const field of RUN_FIELDS) {
					if (item.delete(field)) lifted.push(`schedule.${field}`);
				}
			}
		}
		return { lifted };
	},
};

registerKind(SCHEDULE_KIND);

/** All run-state objects of this bot keyed by job name. */
export function runStates(store: InboxStore): Map<string, RunState> {
	return readKind(store, SCHEDULE_KIND, new Map(), (db) => {
		const rows = db.prepare("SELECT job, body FROM schedule_state WHERE bot_slug = ?").all(store.slug);
		return new Map(rows.map((r) => [String(r.job), JSON.parse(String(r.body)) as RunState]));
	});
}

/**
 * Atomically reads the current run state of `job` and passes a copy to `change`.
 * If `change` returns `undefined`, nothing is written and `undefined` is returned.
 */
export function patchRunState(store: InboxStore, job: string, change: (s: RunState) => RunState | undefined): RunState | undefined {
	return inboxErrors(() =>
		withBotWrite(store, (db) => {
			const row = db.prepare("SELECT body FROM schedule_state WHERE bot_slug = ? AND job = ?").get(store.slug, job);
			const current = row ? (JSON.parse(String(row.body)) as RunState) : {};
			const next = change(structuredClone(current));
			if (next === undefined) return undefined;
			const json = JSON.stringify(next);
			db.prepare(
				"INSERT INTO schedule_state (bot_slug, job, body) VALUES (?, ?, ?) ON CONFLICT(bot_slug, job) DO UPDATE SET body = excluded.body",
			).run(store.slug, job, json);
			return JSON.parse(json) as RunState;
		}),
	);
}

/** Deletes a job's `schedule_state` and `schedule_claims` rows in one transaction. */
export function deleteScheduleState(store: InboxStore, job: string): void {
	inboxErrors(() =>
		withBotWrite(store, (db) => {
			db.prepare("DELETE FROM schedule_state WHERE bot_slug = ? AND job = ?").run(store.slug, job);
			db.prepare("DELETE FROM schedule_claims WHERE bot_slug = ? AND job = ?").run(store.slug, job);
		}),
	);
}

function pidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return (e as NodeJS.ErrnoException).code !== "ESRCH";
	}
}

/**
 * Claims `(job, fire)` for this process. Inserts and returns true; on primary-key conflict, takes over a dead
 * holder or one older than `staleMs` via a conditional `UPDATE … WHERE claimed_at_ms = old`.
 */
export function claimFire(store: InboxStore, job: string, fire: string, staleMs: number): boolean {
	const now = Date.now();
	return inboxErrors(() =>
		withBotWrite(store, (db) => {
			const ins = db
				.prepare("INSERT OR IGNORE INTO schedule_claims (bot_slug, job, fire, pid, claimed_at_ms) VALUES (?, ?, ?, ?, ?)")
				.run(store.slug, job, fire, process.pid, now);
			if (ins.changes === 1) return true;
			const row = db
				.prepare("SELECT pid, claimed_at_ms FROM schedule_claims WHERE bot_slug = ? AND job = ? AND fire = ?")
				.get(store.slug, job, fire);
			if (!row) return false;
			const old = Number(row.claimed_at_ms);
			const pid = Number(row.pid);
			if (now - old <= staleMs && (pid === process.pid || pidAlive(pid))) return false;
			const upd = db
				.prepare("UPDATE schedule_claims SET pid = ?, claimed_at_ms = ? WHERE bot_slug = ? AND job = ? AND fire = ? AND claimed_at_ms = ?")
				.run(process.pid, now, store.slug, job, fire, old);
			return upd.changes === 1;
		}),
	);
}

/** Releases the claim on `(job, fire)` for this bot. */
export function releaseFire(store: InboxStore, job: string, fire: string): void {
	inboxErrors(() =>
		withBotWrite(store, (db) => {
			db.prepare("DELETE FROM schedule_claims WHERE bot_slug = ? AND job = ? AND fire = ?").run(store.slug, job, fire);
		}),
	);
}
