/**
 * Rewrite an old teams-digest prompt in an existing rules.yaml.
 *
 * A prompt is current once it matches the template, or once it carries the `{{receipt}}` placeholder the runner
 * fills in. Anything older is rewritten from the template. The watched-chats prompt never read unwatched chats,
 * so only that family gets backfill_since for its first all-chat scan; the job keeps the rest of the user's config.
 *
 * `inbox rules-migrate` is the way to run this; it honours WAYNE_BOT_INBOX (WAYNE_INBOX_DIR as fallback).
 */
import * as fs from "node:fs";
import { patchRunState } from "../../state/schedule.ts";
import { stamp, parseYaml, withRulesLock } from "./ledger.ts";
import { listText, SCHEDULE_LIST, type Item } from "./lists.ts";
import { TEMPLATE } from "./setup.ts";
import type { InboxStore } from "./store.ts";
import { jobDefinition, readJobs, writeJobs, type Job } from "./jobs.ts";

/** Seven days back, as the local `YYYY-MM-DD HH:MM` stamp rules.yaml holds. */
export function defaultBackfill(now = new Date()): string {
	return stamp(new Date(now.getTime() - 7 * 24 * 3600_000));
}

function templateDigest(): Job {
	const rules = parseYaml(fs.readFileSync(TEMPLATE, "utf8")) as { schedule?: Job[] };
	const job = rules.schedule?.find((item) => item.name === "teams-digest");
	if (!job?.action) throw new Error("template has no teams-digest action");
	return job;
}

/** The watched-chats family read `teams_watch.chats` and never the unwatched chats, so it needs the backfill. */
function watchedChats(text: string): boolean {
	return text.includes("teams_watch.chats") || text.includes("watched chats") || text.includes("watched Teams chats");
}

/**
 * The teams-digest job of `jobs` rewritten from the template, or undefined when it is current. `now` dates the
 * backfill of a watched-chats prompt that predates the receipt placeholder.
 */
function migratedJob(jobs: Job[], now: Date): (Job & { backfill_since?: string }) | undefined {
	const job = jobs.find((item) => item.name === "teams-digest");
	const fresh = templateDigest();
	const text = job?.action.kind === "prompt" || job?.action.kind === "digest" ? job.action.text : "";
	const freshText = fresh.action.kind === "digest" ? fresh.action.text : "";
	const sameTools = JSON.stringify(job?.tools ?? []) === JSON.stringify(fresh.tools ?? []);
	if (!job || freshText === "" || (job.action.kind === "digest" && text === freshText && sameTools)) return undefined;
	const stamped = { ...job, action: fresh.action, tools: fresh.tools } as Job & { backfill_since?: string };
	if (watchedChats(text) && !text.includes("{{receipt}}")) stamped.backfill_since ??= defaultBackfill(now);
	return stamped;
}

/** The schedule list with the teams-digest job replaced by its migrated form; undefined when that job is current. */
function migratedSchedule(jobs: Job[], now: Date): { items: Item[]; stamped: Job & { backfill_since?: string } } | undefined {
	const stamped = migratedJob(jobs, now);
	if (!stamped) return undefined;
	return { items: jobs.map((item) => (item.name === "teams-digest" ? (stamped as Item) : item)), stamped };
}

export function migrateRules(store: InboxStore, now = new Date()): string {
	return withRulesLock(store, () => {
		const file = store.file("rules.yaml");
		if (!fs.existsSync(file)) return "no rules.yaml";
		const jobs = readJobs(store);
		const next = migratedSchedule(jobs, now);
		if (!next) return "rules.yaml already current";
		writeJobs(store, next.items.map((item) => jobDefinition(item as unknown as Job)));
		if (next.stamped.backfill_since) {
			const backfill = next.stamped.backfill_since;
			patchRunState(store, "teams-digest", (s) => (s.backfill_since ? undefined : { ...s, backfill_since: backfill }));
		}
		return next.stamped.backfill_since ? `migrated teams-digest; backfill_since ${next.stamped.backfill_since}` : "migrated teams-digest";
	});
}

/** What `rules-migrate --dry-run` prints: the rules.yaml text as `migrateRules` would write it, without writing. */
export function migrateRulesText(text: string, now = new Date()): { text: string; changed: boolean } {
	const jobs = (parseYaml(text) as { schedule?: Job[] } | null)?.schedule ?? [];
	const next = migratedSchedule(jobs, now);
	if (!next) return { text, changed: false };
	return { text: listText(text, SCHEDULE_LIST, next.items), changed: true };
}
