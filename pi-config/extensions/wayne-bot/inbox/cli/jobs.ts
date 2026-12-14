/**
 * Scheduled jobs: definitions in `schedule` of rules.yaml, run state in `schedule_state`, fire claims in
 * `schedule_claims`.
 *
 * A fire claims `(bot_slug, job, fire)` in `schedule_claims`, so two runners (two `wayne-botd` processes, or the
 * daemon and an `inbox schedule run --due` from cron) never run the same fire twice. The rules lock is held only for short
 * read-modify-write steps, never while a job runs: a prompt job can run for minutes, and `agent add` must not wait on it.
 *
 * Kinds: `prompt` runs its text through a headless omp or pi; `shell` runs a JSON argv (the plugin's bin directory
 * is on PATH, so `inbox …` works); `turn` is delivered as a turn to the bot's home session (the main session
 * working in the bot folder). `judge: on` has a headless `omp -p` (else `pi -p`) decide whether the output is worth a card.
 */
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { applyDigestRecords, checkDigest, receiptInstructions, type FailedChat } from "./digest.ts";
import { BOARD_CARD, scheduleBoard } from "../../state/auto-cards.ts";
import { assertNoStrayRuntime } from "../../state/legacy-import.ts";
import { readLive, withRows } from "../../state/rows.ts";
import { claimFire, patchRunState, pickRunState, releaseFire, RUN_FIELDS, runStates, type RunState } from "../../state/schedule.ts";
import { clean, InboxError, openIncident, recordDirect, setNote, stamp, withRulesLock } from "./ledger.ts";
import { readList, SCHEDULE_LIST, writeList } from "./lists.ts";
import type { InboxStore } from "./store.ts";

/**
 * `digest` is the teams-digest prompt run under the receipt contract. It is its own kind so a build from before that
 * contract, which knows only prompt/shell/tool, fails on it ("unknown action") and keeps last_ok, instead of running
 * the new prompt with only {{since}} filled and advancing the boundary unchecked.
 */
export type Action = { kind: "shell"; argv: string[] } | { kind: "prompt"; text: string } | { kind: "digest"; text: string } | { kind: "turn"; text: string };

export interface TurnFire {
	fire: string;
	state: "waiting" | "running";
	attempts: number;
	pid?: number;
	session?: string;
	since: string;
}

export interface Job {
	name: string;
	action: Action;
	enabled?: boolean;
	owner?: string;
	judge?: string;
	judge_prompt?: string;
	fires?: number;
	cron?: string;
	every?: number;
	/** Seconds a shell or prompt run may take; default 60 (shell) or 600 (prompt). */
	timeout?: number;
	/** A successful fire records no ledger row (only `last`); a failure still does. For watchers that add their own rows. */
	quiet?: boolean;
	/** Board card kind (`decision` or `routine`) for live schedule rows emitted by this job. */
	board?: string;
	/** prompt only: the tools the headless agent may use (`--tools`); default all. */
	tools?: string[];
	next_fire?: string;
	last?: { status: string; at: string; detail: string };
	/** When the last fire that did not fail started; a prompt's `{{since}}`. */
	last_ok?: string;
	backfill_since?: string;
	catch_up?: "one" | "skip";
	catch_up_window?: number;
	deliver_within?: number;
	streak?: number;
	backoff_until?: string;
	incident_row?: string;
	turn_fire?: TurnFire;
}

export type Verdict = { verdict: "INJECT" | "SKIP"; summary: string };

export interface RunOptions {
	/** True inside a live omp or pi session: judged jobs run too. */
	session: boolean;
	judge?: (prompt: string, output: string) => Promise<Verdict>;
	/** The headless agent prompt jobs run in: `omp` or `pi`. Default: $INBOX_AGENT, else the first of omp, pi on PATH. */
	agent?: string;
	signal?: AbortSignal;
	/** Milliseconds between SIGTERM and SIGKILL when aborting a job process group. */
	abortGraceMs?: number;
}

export class AbortedError extends Error {
	constructor(what: string) {
		super(`${what} aborted`);
		this.name = "AbortedError";
	}
}

const NAMES = /^[a-z][a-z0-9-]{0,40}$/;
export const KINDS = ["prompt", "shell", "turn"];
export const DEFAULT_DELIVER_WITHIN = 30;
const CLAIM_STALE_MS = 15 * 60_000;
const OUTPUT_CAP = 4000;
/** How much of a failed process's output an error keeps. The tail, because warnings come first. */
const ERROR_TAIL = 500;
/** MCP startup noise. Dropped from an error only when a real line remains. */
const MCP_WARNING = /^Warning: MCP server\b/;
/**
 * Provider failures worth one retry. A prompt job exits 1 with no output when its connection drops, so the match is
 * the text omp logged: connection lost, a reset or hung socket, an http/2 failure, or a 502/503/504 or overload.
 */
const TRANSIENT = /connection lost|ECONNRESET|ETIMEDOUT|http2|socket hang up|\b50[234]\b|overloaded/i;

/** Where the `inbox` launcher lives; shell jobs get it on PATH. */
export const BIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "bin");

export function jobDefinition(job: Job): Job {
	const def = { ...job } as Record<string, unknown>;
	for (const k of RUN_FIELDS) delete def[k];
	return def as unknown as Job;
}

export function readJobs(store: InboxStore): Job[] {
	assertNoStrayRuntime(store);
	const states = runStates(store);
	// A run field an older build wrote back into rules.yaml is not this job's state: schedule_state is, and a job
	// with no row has none. Spreading the YAML value would let a planted next_fire drive the scheduler.
	const defs = (readList(store, SCHEDULE_LIST) as unknown as Job[]).map(jobDefinition);
	return defs.map((def) => {
		const st = states.get(def.name);
		return st ? { ...def, ...st } : def;
	});
}

export function writeJobs(store: InboxStore, jobs: Job[]): void {
	writeList(store, SCHEDULE_LIST, jobs as unknown as Record<string, unknown>[]);
}

export function findJob(jobs: Job[], name: string): Job {
	const job = jobs.find((j) => j.name === name);
	if (!job) throw new InboxError(`no scheduled job named ${name}`);
	return job;
}

export function checkName(name: string): string {
	if (!NAMES.test(name)) throw new InboxError(`job name must match ${NAMES.source}, got '${name}'`);
	return name;
}

function parseJson(text: string, what: string): unknown {
	try {
		return JSON.parse(text);
	} catch (e) {
		throw new InboxError(`${what}: ${(e as Error).message}`);
	}
}

export function parseAction(kind: string, text: string): Action {
	if (!KINDS.includes(kind)) throw new InboxError(`--kind must be one of ${KINDS.map((k) => `'${k}'`).join(", ")}`);
	if (!text.trim()) throw new InboxError("--action must not be empty");
	if (kind === "prompt" || kind === "turn") return { kind, text };
	const argv = parseJson(text, "--action for shell must be a JSON argv list");
	if (!Array.isArray(argv) || !argv.length || argv.some((a) => typeof a !== "string"))
		throw new InboxError("--action for shell must be a non-empty JSON list of strings");
	return { kind: "shell", argv };
}

export function actionLine(action: Action): string {
	if (action.kind === "shell") return `shell ${action.argv.join(" ")}`;
	if (action.kind === "prompt" || action.kind === "digest" || action.kind === "turn") return `${action.kind} ${action.text}`;
	return String((action as { kind: unknown }).kind);
}

/** A judged job needs a judge: wayne-botd supplies one; a bare `wb schedule run` does not. */
export function needsSession(job: Job): boolean {
	return job.judge === "on";
}

const isDigits = (s: string) => /^\d+$/.test(s);

function cronField(expr: string, value: number, lo: number, hi: number): boolean {
	if (expr === "*") return true;
	for (const part of expr.split(",")) {
		let [span, raw] = part.split("/", 2) as [string, string | undefined];
		let step = 1;
		if (raw !== undefined) {
			if (!isDigits(raw) || Number(raw) < 1) throw new InboxError(`bad cron step in '${expr}'`);
			step = Number(raw);
		}
		let start: number;
		let end: number;
		if (span === "*") [start, end] = [lo, hi];
		else if (span.includes("-")) {
			const [a, b] = span.split("-", 2);
			if (!isDigits(a) || !isDigits(b)) throw new InboxError(`bad cron range in '${expr}'`);
			[start, end] = [Number(a), Number(b)];
		} else {
			if (!isDigits(span)) throw new InboxError(`bad cron field '${expr}'`);
			start = end = Number(span);
		}
		if (!(lo <= start && start <= end && end <= hi)) throw new InboxError(`cron field '${expr}' is outside ${lo}-${hi}`);
		if (start <= value && value <= end && (value - start) % step === 0) return true;
	}
	return false;
}

/**
 * crontab(5) as cronie implements it: a field is a star when its first character is `*`, so `*\/1` is a star.
 * Day-of-month and day-of-week are OR only when neither is a star; otherwise they are AND. 0 or 7 is Sunday.
 */
export function cronMatches(expr: string, when: Date): boolean {
	const fields = expr.split(/\s+/).filter(Boolean);
	if (fields.length !== 5) throw new InboxError(`cron needs 5 fields, got '${expr}'`);
	const [, , day, , weekday] = fields;
	const values = [when.getMinutes(), when.getHours(), when.getDate(), when.getMonth() + 1, when.getDay()];
	const bounds = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];
	const matched = fields.map((f, i) => cronField(f, values[i], bounds[i][0], bounds[i][1]) || (i === 4 && values[i] === 0 && cronField(f, 7, 0, 7)));
	if (!day.startsWith("*") && !weekday.startsWith("*")) {
		matched[2] = matched[2] || matched[4];
		matched[4] = true;
	}
	return matched.every(Boolean);
}

export function validateWhen(cron: string | undefined, every: number | undefined): void {
	if ((cron === undefined) === (every === undefined)) throw new InboxError("give exactly one of --cron and --every");
	if (cron !== undefined) cronMatches(cron, new Date());
	else if (!Number.isInteger(every) || (every as number) < 1) throw new InboxError("--every must be at least 1 minute");
}

const minute = (at: Date) => new Date(at.getFullYear(), at.getMonth(), at.getDate(), at.getHours(), at.getMinutes());

export function parseStamp(text: string): Date {
	const m = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/.exec(text);
	if (!m) throw new InboxError(`bad time '${text}', expected YYYY-MM-DD HH:MM`);
	return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6] ?? 0));
}

/** The next minute this job is due, strictly after `after` (truncated to the minute). */
export function nextFire(job: Job, after: Date): Date {
	const start = minute(after);
	if (job.every) return new Date(start.getTime() + Number(job.every) * 60_000);
	const cron = String(job.cron ?? "");
	const cursor = new Date(start);
	for (let i = 0; i < 366 * 24 * 60; i++) {
		cursor.setMinutes(cursor.getMinutes() + 1);
		if (cronMatches(cron, cursor)) return cursor;
	}
	throw new InboxError(`cron '${cron}' never matches`);
}

export const DEFAULT_CATCH_UP_WINDOW = 120;
export const MAX_BACKOFF_MIN = 60;

export type DueChoice = { job: Job; fire: "run" | "missed" | "advance" };

function cronDateMatches(fields: string[], when: Date): boolean {
	const [, , day, , weekday] = fields;
	const values = [when.getDate(), when.getMonth() + 1, when.getDay()];
	const bounds = [[1, 31], [1, 12], [0, 7]];
	const matched = [2, 3, 4].map(
		(fi, idx) =>
			cronField(fields[fi], values[idx], bounds[idx][0], bounds[idx][1]) ||
			(fi === 4 && values[idx] === 0 && cronField(fields[fi], 7, 0, 7)),
	);
	if (!day.startsWith("*") && !weekday.startsWith("*")) {
		matched[0] = matched[0] || matched[2];
		matched[2] = true;
	}
	return matched.every(Boolean);
}

/** The last minute matching `cron` at or before `at`. */
export function latestCronMatch(cron: string, at: Date): Date {
	const fields = cron.split(/\s+/).filter(Boolean);
	if (fields.length !== 5) throw new InboxError(`cron needs 5 fields, got '${cron}'`);
	const cursor = minute(at);
	const limit = cursor.getTime() - 366 * 24 * 60 * 60_000;
	while (cursor.getTime() >= limit) {
		if (!cronDateMatches(fields, cursor)) {
			cursor.setHours(0, -1, 0, 0);
			continue;
		}
		if (cronMatches(cron, cursor)) return cursor;
		cursor.setMinutes(cursor.getMinutes() - 1);
	}
	throw new InboxError(`cron '${cron}' never matches`);
}

export function dueJobs(jobs: Job[], at: Date): DueChoice[] {
	const now = minute(at);
	const nowMs = now.getTime();
	const out: DueChoice[] = [];
	for (const job of jobs) {
		if (job.enabled === false || !job.next_fire || job.turn_fire) continue;
		// A settled turn stays settled until its next slot: the same minute must not open another fire.
		if (job.action?.kind === "turn" && job.last && parseStamp(job.last.at).getTime() === nowMs) continue;
		const nextMs = parseStamp(String(job.next_fire)).getTime();
		if (nextMs > nowMs) continue;
		if (job.backoff_until && parseStamp(String(job.backoff_until)).getTime() > at.getTime()) continue;
		if (nextMs >= nowMs - 60_000) {
			out.push({ job, fire: "run" });
			continue;
		}
		if (job.every !== undefined) {
			out.push({ job, fire: "run" });
			continue;
		}
		if (job.catch_up === "skip") {
			out.push({ job, fire: "advance" });
			continue;
		}
		const slot = latestCronMatch(String(job.cron ?? ""), now);
		const windowMin = Number(job.catch_up_window ?? DEFAULT_CATCH_UP_WINDOW);
		const ageMin = (nowMs - slot.getTime()) / 60_000;
		out.push({ job, fire: ageMin <= windowMin ? "run" : "missed" });
	}
	return out;
}

/**
 * Prepare a due job under the rules lock if its `next_fire` still equals `expected`:
 * - `"run"` on time returns `fireId(job)` unchanged
 * - `"run"` overdue writes `next_fire` to the chosen catch-up slot (`latestMissedSlot` or `minute(at)`) and returns its fire id
 * - `"missed"` advances `next_fire` past `at`, sets `last` to `missed <slot>`, and writes one row for the slot: `notify`
 *   for a job that is not quiet (as its ok run would), `log` for a quiet one
 * - `"advance"` advances `next_fire` past `at` with no row
 */
export function prepareFire(store: InboxStore, name: string, expected: string | undefined, choice: "run" | "missed" | "advance", at: Date): string | undefined {
	const now = minute(at);
	return withRulesLock(store, () => {
		const job = readJobs(store).find((j) => j.name === name);
		if (!job || job.enabled === false || job.next_fire !== expected) return undefined;
		const nextMs = job.next_fire ? parseStamp(String(job.next_fire)).getTime() : NaN;
		if (choice === "run") {
			if (nextMs >= now.getTime() - 60_000) return fireId(job);
			const next = stamp(job.every !== undefined ? now : latestCronMatch(String(job.cron ?? ""), now));
			const updated = patchRunState(store, name, (s) => (s.next_fire === expected ? { ...s, next_fire: next } : undefined));
			return updated ? fireId({ ...job, ...updated }) : undefined;
		}
		if (choice === "missed") {
			const slot = stamp(job.cron ? latestCronMatch(String(job.cron), now) : parseStamp(String(job.next_fire)));
			recordDirect(store, "schedule", job.quiet ? "log" : "notify", `${name}:missed:${slot}`, `${name} missed ${slot}`, "schedule", "", "", job.owner || "wayne");
			const next = stamp(nextFire(job, now));
			const last = { status: "missed", at: stamp(now), detail: `missed ${slot}` };
			patchRunState(store, name, (s) => (s.next_fire === expected ? { ...s, next_fire: next, last } : undefined));
			return undefined;
		}
		const next = stamp(nextFire(job, now));
		patchRunState(store, name, (s) => (s.next_fire === expected ? { ...s, next_fire: next } : undefined));
		return undefined;
	});
}

export function period(job: Job, fireAt: Date): number {
	if (job.every !== undefined) return Number(job.every);
	const start = minute(fireAt);
	const next = nextFire(job, start);
	return Math.max(1, Math.round((next.getTime() - start.getTime()) / 60_000));
}

export function backoffUntil(job: Job, fireAt: Date): Date | undefined {
	const streak = Number(job.streak ?? 0);
	if (streak < 3) return undefined;
	const mins = Math.min(period(job, fireAt) * 2 ** (streak - 3), MAX_BACKOFF_MIN);
	return new Date(fireAt.getTime() + mins * 60_000);
}

export function fireId(job: Job): string {
	return String(job.next_fire ?? "").replace(" ", "T").replaceAll(":", "");
}

/** The minute a fire id names, or a stamp. A fire id is `YYYY-MM-DDTHHMM`. */
export function fireTime(text: string): Date {
	const id = /^(\d{4}-\d{2}-\d{2})T(\d{2})(\d{2})$/.exec(text);
	return parseStamp(id ? `${id[1]} ${id[2]}:${id[3]}` : text);
}

function timeoutSec(job: Job): number {
	return Number(job.timeout) || (job.action?.kind === "prompt" || job.action?.kind === "digest" ? 600 : 60);
}

/** True when this process owns the fire. A claim older than its job could run belonged to a runner that died. */
function claim(store: InboxStore, job: Job, fire: string): boolean {
	const staleMs = Math.max(CLAIM_STALE_MS, (timeoutSec(job) + 60) * 1000);
	return claimFire(store, job.name, fire, staleMs);
}

/** Run argv with the launcher on PATH; the trimmed stdout, or an error naming the exit and stderr. */
export function runProcess(store: InboxStore, argv: string[], timeoutS: number, what: string, cwd?: string, signal?: AbortSignal, graceMs = 500): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const env = { ...process.env, ...store.env(), PATH: `${BIN_DIR}${path.delimiter}${process.env.PATH ?? ""}` };
	const child = spawn(argv[0], argv.slice(1), { env, cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	let timedOut = false;
	let aborted = false;
	let closed = false;
	let abortTimer: NodeJS.Timeout | undefined;
	const killGroup = (killSignal: NodeJS.Signals) => {
		if (child.pid === undefined) return;
		try {
			process.kill(-child.pid, killSignal);
		} catch (e) {
			if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw e;
		}
	};
	const abort = () => {
		if (aborted || closed) return;
		aborted = true;
		killGroup("SIGTERM");
		abortTimer = setTimeout(() => {
			if (!closed) killGroup("SIGKILL");
		}, graceMs);
	};
	child.stdout.on("data", (d) => (stdout += d));
	child.stderr.on("data", (d) => (stderr += d));
	const timer = setTimeout(() => {
		timedOut = true;
		killGroup("SIGKILL");
	}, timeoutS * 1000);
	child.on("error", (e) => {
		clearTimeout(timer);
		clearTimeout(abortTimer);
		signal?.removeEventListener("abort", abort);
		reject(new InboxError(`${what} failed to start: ${e.message}`));
	});
	child.on("close", (code, closeSignal) => {
		closed = true;
		clearTimeout(timer);
		clearTimeout(abortTimer);
		signal?.removeEventListener("abort", abort);
		// Once abort() ran for this child, its close is the abort's doing however it exited: a child that traps SIGTERM and
		// exits non-zero closes with no signal, and must not settle a FAIL row or an incident.
		if (aborted) reject(new AbortedError(what));
		else if (timedOut) reject(new InboxError(`${what} timed out after ${timeoutS}s`));
		else if (code !== 0) reject(new InboxError(`${what} exited ${code}: ${errorDetail(stderr, stdout)}`));
		else resolve(stdout.trim());
	});
	signal?.addEventListener("abort", abort, { once: true });
	if (signal?.aborted) abort();
	return promise;
}

/** The failed process's own last lines: MCP startup warnings go, then the last 500 characters stay. */
function errorDetail(stderr: string, stdout: string): string {
	const kept = (text: string) => text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !MCP_WARNING.test(line));
	const lines = kept(stderr);
	if (!lines.length) lines.push(...kept(stdout));
	if (!lines.length) lines.push(...stderr.trim().split(/\r?\n/).filter(Boolean));
	return lines.join("\n").slice(-ERROR_TAIL);
}

/** One retry for a dropped provider connection; any other failure stands. */
function transient(e: unknown): boolean {
	return e instanceof Error && TRANSIENT.test(e.message);
}


/** The first of the names that is an executable on PATH, or undefined. */
export function onPath(...names: string[]): string | undefined {
	for (const name of names)
		for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
			const file = path.join(dir, name);
			try {
				fs.accessSync(file, fs.constants.X_OK);
				if (fs.statSync(file).isFile()) return file;
			} catch {}
		}
	return undefined;
}

/**
 * A job's tool list as the headless agent gets it. Inbox and board tools (`inbox_*`, `board_*`) are gone from the
 * agent's tool set; they are dropped here and `bash` is never added. The stored `rules.yaml` is never rewritten, so
 * this runs at read time.
 */
export function jobTools(tools?: string[]): { tools?: string[]; legacy: string[] } {
	if (!tools) return { tools, legacy: [] };
	const legacy = tools.filter((t) => /^(inbox|board)_/.test(t));
	if (!legacy.length) return { tools, legacy };
	return { tools: tools.filter((t) => !/^(inbox|board)_/.test(t)), legacy };
}

/** The headless agent command for a prompt: omp or pi in print mode, no session file, optionally only `tools`. */
export function agentArgv(agent: string | undefined, prompt: string, tools?: string[]): string[] {
	const name = agent ?? process.env.INBOX_AGENT ?? (onPath("omp") ? "omp" : onPath("pi") ? "pi" : undefined);
	if (!name) throw new InboxError("a prompt job needs omp or pi on PATH");
	const flags = path.basename(name) === "omp" ? ["-p", "--no-session", "--no-title"] : ["-p", "--no-session"];
	if (tools?.length) flags.push("--tools", tools.join(","));
	return [name, ...flags, prompt];
}

/**
 * `verified`: a digest run whose event stream showed every chat read from `since` to `until` (digest.ts); only that
 * moves its boundary.
 */
export type Outcome = { action: string; status: string; detail: string; text: string; error?: string; gaps?: FailedChat[]; since?: string; until?: string; verified?: boolean };

/** The job whose prompt carries the `{{receipt}}` contract (digest.ts) and whose run the runner checks. */
const DIGEST = "teams-digest";

/** A digest run that did not read every chat since `since`; each gap becomes a named `do` row. */
function digestFailure(message: string, since: string, gaps: FailedChat[]): InboxError {
	return Object.assign(new InboxError(message), { since, gaps });
}

/** `{{since}}`: a pending backfill, else the last verified run. pinBoundary() sets one before a digest's first run; other jobs read a day back. */
function boundary(job: Job): string {
	const since = (job.backfill_since as string | undefined) ?? job.last_ok;
	if (since) return since;
	if (job.name === DIGEST) throw new InboxError(`${job.name} has no boundary; pinBoundary() sets one before its first run`);
	return stamp(new Date(Date.now() - 24 * 3600_000));
}

/** A digest that never ran reads from a day before its first fire. */
function firstBoundary(job: Job, at: Date): Job {
	if (job.name !== DIGEST || job.backfill_since || job.last_ok) return job;
	return { ...job, backfill_since: stamp(new Date(minute(at).getTime() - 24 * 3600_000)) };
}

/**
 * Write a first run's start to rules.yaml under the rules lock before running, as a pending backfill_since, so a
 * failed or skipped first run retries from the same start instead of a day before the retry. Only a verified run
 * moves it, as with any backfill.
 */
function pinBoundary(store: InboxStore, name: string, at: Date): Job {
	return withRulesLock(store, () => {
		const def = findJob(readJobs(store), name);
		const pinned = firstBoundary(def, at);
		if (pinned === def) return def;
		const next = patchRunState(store, name, (s) => (s.backfill_since || s.last_ok ? undefined : { ...s, backfill_since: pinned.backfill_since }));
		return next ? { ...def, ...next } : findJob(readJobs(store), name);
	});
}

/** The longest window one digest run reads. A longer gap is read one window per run, so no single read outgrows the agent. */
const DIGEST_WINDOW_MS = 24 * 3600_000;

/** The window this fire reads: from the boundary to a day later, or to the fire if that is sooner. */
function digestWindow(job: Job, at: Date): { since: string; until: string } {
	const since = boundary(job);
	return { since, until: stamp(new Date(Math.min(parseStamp(since).getTime() + DIGEST_WINDOW_MS, minute(at).getTime()))) };
}

/** Check a digest run's `--mode json` stream, validate and write receipt records in-process; return verified outcome or throw naming every failed chat. */
function digestOutcome(store: InboxStore, stdout: string, since: string, until: string): Outcome {
	let check;
	try {
		check = checkDigest(stdout, since, until);
	} catch (e) {
		const reason = e instanceof Error ? e.message : String(e);
		throw digestFailure(`teams digest failed: ${reason}`, since, [{ chat: "all chats", reason }]);
	}
	const failed = applyDigestRecords(store, check);
	if (failed.length) throw digestFailure(`teams digest incomplete: ${failed.map((f) => f.chat).join(", ")}`, since, failed);
	return { action: "notify", status: "ok", detail: check.summary.slice(0, 200), text: check.summary, since, until, verified: true };
}

/** Run the digest agent in JSON mode (without bash) and check what it did, not what it says. */
async function runDigest(store: InboxStore, job: Job, text: string, at: Date, o: RunOptions): Promise<Outcome> {
	const { since, until } = digestWindow(job, at);
	if (job.action.kind !== "digest" || !text.includes("{{receipt}}")) throw digestFailure(`the ${DIGEST} job is not a receipt-checked digest: run \`wb inbox rules-migrate\``, since, [{ chat: "all chats", reason: "the prompt asks for no receipt; run inbox rules-migrate" }]);
	if (jobTools(job.tools).legacy.length) throw digestFailure(`the ${DIGEST} job still lists inbox_*/board_* tools: drop them and return findings in the receipt's records (see inbox/templates/rules.yaml); run \`wb inbox rules-migrate\``, since, [{ chat: "all chats", reason: "the job still lists inbox_*/board_* tools; drop them; run inbox rules-migrate" }]);
	const prompt = text.replaceAll("{{since}}", since).replaceAll("{{until}}", until).replaceAll("{{receipt}}", receiptInstructions());
	const stripped = job.tools?.filter((t) => t !== "bash");
	const digestTools = stripped?.length ? stripped : ["read", "teams_read", "teams_chats"];
	const argv = agentArgv(o.agent, prompt, digestTools);
	argv.splice(1, 0, "--mode", "json");
	try {
		return digestOutcome(store, await runPromptProcess(store, job, argv, timeoutSec(job), store.dir, o.signal, o.abortGraceMs), since, until);
	} catch (e) {
		if (e instanceof AbortedError || (e instanceof InboxError && "gaps" in e)) throw e;
		const reason = e instanceof Error ? e.message : String(e);
		throw digestFailure(`teams digest failed: ${reason}`, since, [{ chat: "all chats", reason }]);
	}
}

/** Run one prompt process, retrying once only when that process dies on a transient provider failure. */
async function runPromptProcess(store: InboxStore, job: Job, argv: string[], timeoutS: number, cwd?: string, signal?: AbortSignal, graceMs = 500): Promise<string> {
	try {
		return await runProcess(store, argv, timeoutS, "prompt", cwd, signal, graceMs);
	} catch (e) {
		if (e instanceof AbortedError || !transient(e)) throw e;
		console.warn(`[inbox schedule] ${job.name}: transient provider failure, retrying once: ${e instanceof Error ? e.message : String(e)}`);
		return runProcess(store, argv, timeoutS, "prompt", cwd, signal, graceMs);
	}
}

async function execute(store: InboxStore, job: Job, o: RunOptions, at: Date): Promise<Outcome> {
	const a = job.action;
	let output: string;
	const { tools, legacy } = jobTools(job.tools);
	const legacyLine = legacy.length ? `legacy tools in job ${job.name}: ${legacy.join(", ")} (dropped)` : undefined;
	if (a.kind === "shell") output = await runProcess(store, a.argv, timeoutSec(job), "shell", undefined, o.signal, o.abortGraceMs);
	else if (a.kind === "digest" || (a.kind === "prompt" && job.name === DIGEST)) return runDigest(store, job, a.text, at, o);
	else if (a.kind === "prompt") {
		// An explicit list with nothing left would run the agent with no --tools: every tool, bash included.
		if (job.tools && !tools?.length) throw new InboxError(`prompt job ${job.name} would run with every tool: its tools list ${legacy.length ? `has only inbox/board tools (${legacy.join(", ")}), which are dropped` : "is empty"}; name the tools it may use`);
		output = await runPromptProcess(store, job, agentArgv(o.agent, a.text.replaceAll("{{since}}", boundary(job)), tools), timeoutSec(job), store.dir, o.signal, o.abortGraceMs);
	} else throw new InboxError(`unknown action ${JSON.stringify(a)}`);
	if (legacyLine) output = `${legacyLine}\n${output}`;
	if (job.judge !== "on") return { action: "notify", status: "ok", detail: output.slice(0, 200), text: output };
	if (!o.judge) throw new InboxError("judge needs the live session");
	const { verdict, summary } = await o.judge(String(job.judge_prompt ?? ""), output);
	if (verdict === "SKIP") return { action: "log", status: "skip", detail: summary || "judge skipped", text: output };
	return summary ? { action: "notify", status: "ok", detail: summary.slice(0, 200), text: `${summary}\n${output}` } : { action: "notify", status: "ok", detail: output.slice(0, 200), text: output };
}

function recordGaps(store: InboxStore, out: Outcome): void {
	for (const gap of out.gaps ?? [])
		recordDirect(store, "ask-wayne", "do", `digest-gap:${out.since}:${gap.chatId ?? gap.chat}`, `Teams digest could not fully read ${gap.chat} since ${out.since}`, DIGEST, `${gap.reason}; the next run keeps the old boundary`, "", "coordinator");
}

/** One ledger row for this fire; recordDirect dedups by key, so the same fire writes one row. A quiet job's success writes none. */
function record(store: InboxStore, job: Job, fire: string, out: Outcome, board?: "decision" | "routine"): string {
	const fail = out.status === "fail";
	if (job.quiet && !fail) return `quiet ${job.name}:${fire}`;
	const subject = (fail ? `${job.name} ${fire} FAILED` : `${job.name} ${fire}`).slice(0, 200);
	recordGaps(store, out);
	const card = board === undefined ? undefined : BOARD_CARD[board];
	recordDirect(store, "schedule", out.action, `${job.name}:${fire}`, subject, "schedule", (out.error ?? out.text).slice(0, 4000), "", job.owner || "wayne", card);
	return `${out.action} ${job.name}:${fire}`;
}

function advance(job: Job, at: Date, out: Outcome, base: Date = at): void {
	job.next_fire = stamp(nextFire(job, base));
	job.last = { status: out.status, at: stamp(at), detail: (out.detail ?? out.text ?? out.status).slice(0, 200) };
	if (job.name !== DIGEST) {
		if (out.status !== "fail") job.last_ok = stamp(at);
	} else if (out.verified && out.until && out.until < stamp(at)) {
		// One window of a longer gap: the next window starts where this one ended, at the next tick.
		job.backfill_since = out.until;
		job.next_fire = stamp(new Date(minute(at).getTime() + 60_000));
	} else if (out.verified) {
		// Read up to the fire: the backfill is done. A dispatch, skip or failure keeps both. settle() writes under the rules lock.
		job.last_ok = out.until ?? stamp(at);
		delete job.backfill_since;
	}
	job.fires = Number(job.fires ?? 0) + 1;
}

/** Record the outcome and advance `job`. The caller holds the rules lock and has checked the fire. */
function settleLocked(store: InboxStore, job: Job, fire: string, at: Date, out: Outcome, base: Date = at): string {
	let board: "decision" | "routine" | undefined;
	try {
		board = scheduleBoard(job);
	} catch (e) {
		out = failed(e);
	}
	const expectedNext = job.next_fire;
	const next: Job = structuredClone(job);
	let line: string;
	if (out.status === "fail") {
		recordGaps(store, out);
		const streak = Number(next.streak ?? 0) + 1;
		next.streak = streak;
		const tail = clean(out.error ?? out.detail ?? out.text).slice(-ERROR_TAIL) || "failed";
		if (streak === 1 || !next.incident_row) {
			next.incident_row = openIncident(store, next.name, `${next.name} failing`, tail, next.owner || "wayne", stamp(at));
		} else {
			const open = readLive(store).find((r) => r.id === next.incident_row);
			if (open) setNote(store, open.id, `failing ×${streak} since ${open.first_seen}: ${tail}`);
			else next.incident_row = openIncident(store, next.name, `${next.name} failing`, `failing ×${streak} since ${stamp(at)}: ${tail}`, next.owner || "wayne", stamp(at));
		}
		const until = backoffUntil(next, minute(at));
		if (until) next.backoff_until = stamp(until);
		else delete next.backoff_until;
		line = `incident ${next.name} (×${streak})`;
	} else if ((out.status === "ok" || out.status === "skip") && (next.incident_row || Number(next.streak ?? 0) > 0)) {
		// Only a confirmed completed run recovers: `ok`, or `skip` from the judge after the job ran. `dispatched` (a
		// prompt card was sent, nothing ran yet) and every other non-fail outcome record below and leave streak,
		// backoff_until and incident_row as they are.
		const prevStreak = Number(next.streak ?? 0);
		if (next.incident_row) {
			const rowId = next.incident_row;
			withRows(store, (tx) => tx.archive([rowId], () => `recovered after ${prevStreak} failures`));
		}
		delete next.streak;
		delete next.backoff_until;
		delete next.incident_row;
		line = recordDirect(store, "recovered", "notify", `${next.name}:${fire}`, `${next.name} recovered`, "schedule", "", "", next.owner || "wayne");
	} else {
		line = record(store, next, fire, out, board);
	}
	advance(next, at, out, base);
	const state = pickRunState(next);
	patchRunState(store, next.name, (s) => (s.next_fire === expectedNext ? state : undefined));
	return line;
}

/** Record the outcome and advance the job, if it is still at this fire. */
export function settle(store: InboxStore, name: string, fire: string, at: Date, out: Outcome): string {
	return withRulesLock(store, () => {
		const job = readJobs(store).find((j) => j.name === name);
		if (!job || fireId(job) !== fire) return "skipped: fire moved";
		return settleLocked(store, job, fire, at, out);
	});
}

function sameFire(job: Job | undefined, fire: string, state: TurnFire["state"], attempts: number): job is Job & { turn_fire: TurnFire } {
	const tf = job?.turn_fire;
	return !!tf && tf.fire === fire && tf.state === state && tf.attempts === attempts;
}

/** Replace `turn_fire` with `update(job)` under the rules lock; `undefined` leaves the job alone. Returns whether it applied. */
function updateTurnFire(store: InboxStore, name: string, update: (job: Job) => TurnFire | undefined): boolean {
	return withRulesLock(store, () => {
		const job = readJobs(store).find((j) => j.name === name);
		const next = job && update(job);
		if (!next) return false;
		const applied = patchRunState(store, name, (s) => (update({ ...job, ...s }) ? { ...s, turn_fire: next } : undefined));
		return applied !== undefined;
	});
}

/**
 * Write `turn_fire` for a due turn, only when none exists. `next_fire` stays at this fire: the fire id is the claim.
 * Returns whether this call wrote it.
 */
export function beginTurnFire(store: InboxStore, name: string, fire: string, at: Date = new Date()): boolean {
	return updateTurnFire(store, name, (job) => (job.turn_fire || fireId(job) !== fire ? undefined : { fire, state: "waiting", attempts: 0, since: stamp(at, true) }));
}

/** `waiting`/`attempts` → `running`/`attempts+1`, only when that is still the fire. Returns whether it applied. */
export function markTurnRunning(store: InboxStore, name: string, fire: string, attempts: number, owner: { pid: number; session: string }, at: Date = new Date()): boolean {
	return updateTurnFire(store, name, (job) =>
		sameFire(job, fire, "waiting", attempts) ? { fire, state: "running", attempts: attempts + 1, pid: owner.pid, session: owner.session, since: stamp(at, true) } : undefined,
	);
}

/** `running` → `waiting` at the same attempt count, only when that is still the fire. Returns whether it applied. */
export function requeueTurnFire(store: InboxStore, name: string, fire: string, attempts: number, at: Date = new Date()): boolean {
	return updateTurnFire(store, name, (job) => (sameFire(job, fire, "running", attempts) ? { fire, state: "waiting", attempts, since: stamp(at, true) } : undefined));
}

export type TurnOutcome = { status: "ok" } | { status: "fail"; detail: string } | { status: "skipped"; detail: string };

/**
 * Clear `turn_fire` and advance `next_fire` from the fire time, only when the fire still has `state` and `attempts`.
 * `fail` takes the incident path; `ok` recovers one; `skipped` writes `last` and no row. Returns whether it applied.
 */
export function settleTurnFire(store: InboxStore, name: string, fire: string, state: TurnFire["state"], attempts: number, outcome: TurnOutcome, at: Date = new Date()): boolean {
	return withRulesLock(store, () => {
		const job = readJobs(store).find((j) => j.name === name);
		if (!sameFire(job, fire, state, attempts)) return false;
		const out: Outcome =
			outcome.status === "fail"
				? { action: "notify", status: "fail", detail: outcome.detail, text: outcome.detail, error: outcome.detail }
				: outcome.status === "ok"
					? { action: "notify", status: "ok", detail: "ok", text: "" }
					: { action: "log", status: "skipped", detail: outcome.detail, text: "" };
		delete job.turn_fire;
		// The slot grid is anchored on the fire time (I8). A slot already past at `at` stays due: dueJobs applies D11 on the next tick.
		const base = fireTime(fire);
		if (out.status === "fail" || out.status === "ok") {
			settleLocked(store, job, fire, at, out, base);
			return true;
		}
		const next = stamp(nextFire(job, base));
		const last = { status: "skipped", at: stamp(at), detail: outcome.detail.slice(0, 200) };
		const fires = Number(job.fires ?? 0) + 1;
		const applied = patchRunState(store, name, (s) => {
			if (!sameFire({ ...job, ...s }, fire, state, attempts)) return undefined;
			const updated: RunState = { ...s, next_fire: next, last, fires };
			delete updated.turn_fire;
			return updated;
		});
		return applied !== undefined;
	});
}

function failed(e: unknown): Outcome {
	const message = e instanceof Error ? e.message : String(e);
	const { gaps, since } = (e && typeof e === "object" ? e : {}) as { gaps?: FailedChat[]; since?: string };
	const text = (gaps ?? []).map((g) => `unread ${g.chat}: ${g.reason}`).join("\n");
	return { action: "notify", status: "fail", detail: message, text, error: [message, text].filter(Boolean).join("\n"), gaps, since };
}

/** Run one due job if this caller can. Returns one line; leaves the job due when it cannot run it. */
async function one(store: InboxStore, choice: DueChoice, at: Date, o: RunOptions): Promise<string> {
	const { job } = choice;
	if (choice.fire !== "run") {
		prepareFire(store, job.name, job.next_fire, choice.fire, at);
		return `${choice.fire} ${job.name}`;
	}
	if (job.action?.kind === "turn") {
		const fire = prepareFire(store, job.name, job.next_fire, "run", at);
		if (!fire) return `skip ${job.name}: fire moved`;
		beginTurnFire(store, job.name, fire, at);
		return `waiting ${job.name} ${fire}`;
	}
	if (needsSession(job) && !o.session) return `skip ${job.name}: needs a live omp or pi session`;
	const fire = prepareFire(store, job.name, job.next_fire, "run", at);
	if (!fire) return `skip ${job.name}: fire moved`;
	if (!claim(store, job, fire)) return `skip ${job.name}: another runner holds ${fire}`;
	try {
		// Another runner may have finished this fire between our read and our claim.
		const current = readJobs(store).find((j) => j.name === job.name);
		if (!current || fireId(current) !== fire) return `skip ${job.name}: ${fire} already ran`;
		const pinned = pinBoundary(store, job.name, at);
		let out: Outcome;
		try {
			out = await execute(store, pinned, o, at);
		} catch (e) {
			if (e instanceof AbortedError) return `abort ${job.name} ${fire}`;
			out = failed(e);
		}
		const line = settle(store, job.name, fire, at, out);
		return `${out.status} ${job.name} ${fire}: ${line}${out.error ? ` (${out.error})` : ""}`;
	} finally {
		releaseFire(store, job.name, fire);
	}
}

/** Jobs this process is running now. A later tick starts the other due jobs, not these again. */
const running = new Set<string>();

/**
 * Claim and run every due job this caller can run, side by side. One line per job. A job this process is still
 * running (a 15-minute prompt job) is left out, so a caller that does not wait for the last call (the plugin's
 * minute tick) keeps starting the short jobs; the fire claim stops another process from running it twice.
 */
export async function runDue(store: InboxStore, o: RunOptions, at: Date = new Date()): Promise<string[]> {
	if (o.signal?.aborted) return [];
	const now = minute(at);
	const keyFor = (name: string) => `${store.dir}\0${name}`;
	const due = dueJobs(readJobs(store), at).filter((d) => !running.has(keyFor(d.job.name)));
	return Promise.all(
		due.map(async (d) => {
			const key = keyFor(d.job.name);
			running.add(key);
			try {
				return await one(store, d, now, o);
			} finally {
				running.delete(key);
			}
		}),
	);
}

/** `inbox schedule run --job NAME`: make it due now, then run what is due. */
export function makeDue(store: InboxStore, name: string): void {
	withRulesLock(store, () => {
		findJob(readJobs(store), name);
		const next = stamp(minute(new Date()));
		patchRunState(store, name, (s) => {
			const updated = { ...s, next_fire: next };
			delete updated.backoff_until;
			return updated;
		});
	});
}

/** `inbox schedule finish`: record one fire a session ran outside runDue, then advance the job. */
export function finishFire(store: InboxStore, name: string, f: { output: string; verdict?: string; summary?: string; error?: string }): string {
	const at = minute(new Date());
	const job = pinBoundary(store, name, at);
	const due = dueJobs([job], at);
	if (!due.length || due[0].fire !== "run") throw new InboxError(`${name} is not due`);
	const fire = prepareFire(store, name, job.next_fire, "run", at) ?? fireId(job);
	releaseFire(store, name, fire); // a runner's claim, if one noticed this job first
	const summary = f.summary ?? "";
	let out: Outcome;
	if (f.error) out = failed(name === DIGEST ? digestFailure(f.error, boundary(job), [{ chat: "all chats", reason: f.error }]) : new Error(f.error));
	else if (f.verdict === "FAIL") out = { action: "notify", status: "fail", detail: summary || f.output, text: f.output };
	else if (f.verdict === "DISPATCHED") out = { action: "do", status: "dispatched", detail: summary || "prompt card sent", text: f.output };
	else if (f.verdict === "SKIP") out = { action: "log", status: "skip", detail: summary || "judge skipped", text: f.output };
	else if (name === DIGEST) {
		// The output must be the run's `--mode json` stream for this fire's window, checked like the runner's own run.
		const { since, until } = digestWindow(job, at);
		try {
			out = digestOutcome(store, f.output, since, until);
		} catch (e) {
			out = failed(e);
		}
	} else if (summary) out = { action: "notify", status: "ok", detail: summary, text: `${summary}\n${f.output}` };
	else out = { action: "notify", status: "ok", detail: f.output, text: f.output };
	const line = settle(store, name, fire, at, out);
	return `${out.status} ${name} ${fire}: ${line}`;
}

/** `inbox schedule exec`: run a shell or prompt action and return its output. Records nothing. */
export async function execAction(store: InboxStore, name: string, agent?: string): Promise<string> {
	const at = new Date();
	const job = firstBoundary(findJob(readJobs(store), name), at);
	const out = await execute(store, { ...job, judge: "off" }, { session: false, agent }, at);
	return out.text;
}

export function widgetLines(store: InboxStore, jobs: Job[] = readJobs(store)): string[] {
	return jobs.map((j) => {
		const inc = j.streak ? ` streak ${j.streak}${j.backoff_until ? ` backoff ${j.backoff_until}` : ""}` : j.backoff_until ? ` backoff ${j.backoff_until}` : "";
		return `${j.name} ${j.enabled === false ? "disabled" : `next ${j.next_fire || "-"}`} last ${j.last?.status || "never"}${inc}`;
	});
}
