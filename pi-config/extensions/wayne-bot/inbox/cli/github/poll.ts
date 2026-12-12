/**
 * GitHub poller: PR feed, notifications feed, and repository events feed.
 *
 * Each scope polls independently and writes its cursor position only after all
 * of its gh calls and ledger writes succeed.
 */
import { getCursor } from "../../../state/cursors.ts";
import { syncPrSnapshots, type PrSnapshot } from "../../../state/watches.ts";
import { addEvent, classifyEvent, InboxError, loadRules } from "../ledger.ts";
import type { InboxStore } from "../store.ts";
import { isAutoReview, isCorrection, latestAutoReview, parseAutoReview } from "./auto-review.ts";
import { readCursor, writeCursor, type GithubCursor } from "./cursor.ts";
import { GH_TIMEOUT_MS, ghJson, realGh, type GhExec } from "./gh.ts";
import { redact } from "./redact.ts";

export interface GhEvent {
	key: string;
	place: string;
	subject: string;
	note: string;
	link: string;
	fields: string[];
}

export const REPO_EVENT_KINDS: readonly string[] = [
	"pr_opened",
	"pr_merged",
	"pr_closed",
	"issue_opened",
	"issue_closed",
	"labeled",
	"issue_comment",
	"pr_review",
	"pr_review_comment",
];

export interface PollOptions {
	repos?: string[];
	dryRun?: boolean;
	exec?: GhExec;
	now?: () => Date;
}

/** A `github:` place key that names one repository: owner/name. */
export const REPO_KEY_RE = /^[\w.-]+\/[\w.-]+$/;
const REPO_EVENT_KIND_SET = new Set(REPO_EVENT_KINDS);
const REPO_CURSOR_PREFIX = "ts:";
/** How far before its position the events feed re-reads, so a late event is still caught (keys dedup the re-read). */
const REPO_EVENT_LOOKBACK_MS = 10 * 60_000;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

const NOTIF_REASON_EVENT: Record<string, string> = {
	mention: "mention",
	team_mention: "mention",
	review_requested: "review_requested",
	assign: "assigned",
	comment: "comment",
	ci_activity: "ci_activity",
	state_change: "state_change",
};

const ISSUE_EVENT_ACTIONS: Record<string, string> = {
	opened: "issue_opened",
	closed: "issue_closed",
	labeled: "labeled",
};

// Events API PullRequestEvent actions: opened, closed, merged, reopened, assigned, unassigned, labeled,
// unlabeled. A sample of 100 real repo events showed only opened, closed and merged; merges arrive with
// action `merged` (the `closed` + `pull_request.merged: true` form is also accepted). `ready_for_review`
// and `synchronize` are not mapped: they would need push/ready feeds this poller does not read.
const PR_EVENT_ACTIONS: Record<string, string> = {
	opened: "pr_opened",
	merged: "pr_merged",
};

interface PrReview {
	id: string | number;
	body?: string | null;
	state: string;
	submittedAt?: string | null;
	author?: { login?: string } | null;
}

interface PrComment {
	id: string | number;
	body?: string | null;
	url?: string | null;
	createdAt?: string | null;
}

interface CheckRun {
	__typename?: string;
	name?: string;
	status?: string;
	conclusion?: string | null;
	state?: string;
	completedAt?: string | null;
	detailsUrl?: string | null;
}

interface PrListItem {
	number: number;
	title: string;
	url: string;
	state: string;
	mergedAt?: string | null;
	reviews?: PrReview[];
	comments?: PrComment[];
	statusCheckRollup?: CheckRun[];
}

interface PrOpenItem {
	number: number;
	title: string;
	url: string;
	mergeable?: string;
	headRefOid?: string;
}

interface NotificationItem {
	id: string | number;
	reason: string;
	updated_at: string;
	subject: { title: string; url?: string | null; type: string };
	repository: { full_name: string };
}

interface RepoEventItemNode {
	number?: number;
	title?: string;
	html_url?: string;
	pull_request?: unknown;
	merged?: boolean;
}

interface RepoEventItem {
	id: string | number;
	type: string;
	created_at: string;
	actor?: { login?: string };
	payload?: {
		action?: string;
		number?: number;
		issue?: RepoEventItemNode;
		pull_request?: RepoEventItemNode;
		comment?: { html_url?: string };
		review?: { html_url?: string };
	};
}

function toIsoSeconds(d: Date): string {
	return d.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function tsGte(a: string, b: string): boolean {
	const ma = Date.parse(a);
	const mb = Date.parse(b);
	if (!Number.isNaN(ma) && !Number.isNaN(mb)) return ma >= mb;
	return a >= b;
}

function parseTimestampMs(s: string): number | null {
	if (!ISO_TS_RE.test(s)) return null;
	const ms = Date.parse(s);
	return Number.isNaN(ms) ? null : ms;
}

function decodeRepoCursor(cursor: string | undefined): number | null {
	if (cursor === undefined) return null;
	const raw = cursor.startsWith(REPO_CURSOR_PREFIX) ? cursor.slice(REPO_CURSOR_PREFIX.length) : cursor;
	return parseTimestampMs(raw);
}

function newestIso(candidates: string[]): string | undefined {
	let best: string | undefined;
	let bestMs = -Infinity;
	for (const c of candidates) {
		const ms = Date.parse(c);
		if (!Number.isNaN(ms)) {
			if (best === undefined || ms > bestMs) {
				best = c;
				bestMs = ms;
			}
		} else if (best === undefined || c > best) {
			best = c;
		}
	}
	return best;
}

function readLegacySince(store: InboxStore): string | undefined {
	return getCursor<string>(store, "github-prs-seed");
}

function hasRepoEventRule(rules: { when?: Record<string, unknown> }[]): boolean {
	return rules.some((rule) => {
		const ev = rule.when?.event;
		if (ev === undefined) return false;
		const vals = Array.isArray(ev) ? ev : [ev];
		return vals.some((v) => {
			const s = String(v);
			return !s.startsWith("!") && REPO_EVENT_KIND_SET.has(s);
		});
	});
}

function repoShort(repo: string): string {
	return repo.slice(repo.lastIndexOf("/") + 1);
}

function autoReviewEvent(
	repo: string,
	n: number,
	subj: string,
	title: string,
	key: string,
	kind: "review" | "comment",
	link: string,
	state: string,
	body: string,
): GhEvent {
	const ar = parseAutoReview(body);
	const arFields = [`verdict=${ar.verdict}`];
	if (ar.commit !== undefined) arFields.push(`commit=${ar.commit}`);
	return {
		key,
		place: repo,
		subject: subj,
		note: `auto-review ${kind} ${arFields.join(" ")}: ${title}`,
		link,
		fields: [`number=${n}`, "event=review", `state=${state}`, "actor=auto-review", ...arFields],
	};
}

function prAllEvents(repo: string, since: string, prs: PrListItem[]): GhEvent[] {
	const short = repoShort(repo);
	const out: GhEvent[] = [];
	for (const pr of prs) {
		const n = pr.number;
		const title = redact(pr.title ?? "");
		const url = pr.url ?? "";
		const subj = `${short}#${n}`;

		for (const r of pr.reviews ?? []) {
			if (!r.submittedAt || !tsGte(r.submittedAt, since)) continue;
			const key = `github:${repo}#${n}:review:${r.id}`;
			const body = r.body ?? "";
			const state = r.state ?? "";
			if (isAutoReview(body) || isCorrection(body)) {
				out.push(autoReviewEvent(repo, n, subj, title, key, "review", url, state, body));
			} else {
				const actor = r.author?.login ?? "";
				out.push({
					key,
					place: repo,
					subject: subj,
					note: `${actor} ${state}: ${title}`,
					link: url,
					fields: [`number=${n}`, "event=review", `state=${state}`, `actor=${actor}`],
				});
			}
		}

		for (const c of pr.comments ?? []) {
			if (!c.createdAt || !tsGte(c.createdAt, since)) continue;
			const body = c.body ?? "";
			if (!isAutoReview(body) && !isCorrection(body)) continue;
			out.push(
				autoReviewEvent(repo, n, subj, title, `github:${repo}#${n}:comment:${c.id}`, "comment", c.url ?? "", "COMMENTED", body),
			);
		}

		for (const c of pr.statusCheckRollup ?? []) {
			if (c.__typename !== "CheckRun" || c.status !== "COMPLETED") continue;
			if (c.completedAt && !tsGte(c.completedAt, since)) continue;
			const jobMatch = /\/job\/([0-9]+)/.exec(c.detailsUrl ?? "");
			const checkId = jobMatch ? jobMatch[1] : (c.name ?? "");
			const conclusion = c.conclusion ?? "";
			out.push({
				key: `github:${repo}#${n}:check:${checkId}`,
				place: repo,
				subject: subj,
				note: `${c.name ?? ""} ${conclusion}: ${title}`,
				link: c.detailsUrl ?? "",
				fields: [`number=${n}`, "event=check", `state=${conclusion}`],
			});
		}

		if (pr.mergedAt && tsGte(pr.mergedAt, since)) out.push(mergedEvent(repo, n, pr.title ?? "", url));
	}
	return out;
}

/** The merged event of PR `n`: the one row the poller and `wb pr merge` both record, so one key dedups both. */
export function mergedEvent(repo: string, n: number, title: string, url: string): GhEvent {
	return {
		key: `github:${repo}#${n}:merged`,
		place: repo,
		subject: `${repoShort(repo)}#${n}`,
		note: `merged: ${redact(title)}`,
		link: url,
		fields: [`number=${n}`, "event=merged", "state=MERGED"],
	};
}

const FAIL_CONCLUSIONS: Record<string, true> = {
	FAILURE: true,
	TIMED_OUT: true,
	CANCELLED: true,
	ACTION_REQUIRED: true,
	STARTUP_FAILURE: true,
};
const FAIL_STATES: Record<string, true> = { FAILURE: true, ERROR: true };
const PENDING_STATES: Record<string, true> = { PENDING: true, EXPECTED: true };

function ciOf(rollup: CheckRun[] | undefined): string | null {
	if (!rollup || rollup.length === 0) return null;
	let pending = false;
	for (const c of rollup) {
		if (c.__typename === "StatusContext" || (c.__typename === undefined && c.state !== undefined)) {
			if (c.state && Object.hasOwn(FAIL_STATES, c.state)) return "FAILURE";
			if (c.state && Object.hasOwn(PENDING_STATES, c.state)) pending = true;
		} else {
			if (c.conclusion && Object.hasOwn(FAIL_CONCLUSIONS, c.conclusion)) return "FAILURE";
			if (c.status !== "COMPLETED") pending = true;
		}
	}
	return pending ? "PENDING" : "SUCCESS";
}

export function prSnapshots(allPrs: PrListItem[], openPrs: PrOpenItem[]): PrSnapshot[] {
	const byNum = new Map<number, PrSnapshot>();
	for (const pr of allPrs) {
		byNum.set(pr.number, {
			number: pr.number,
			prState: pr.state ?? null,
			ciState: ciOf(pr.statusCheckRollup),
			reviewVerdict: latestAutoReview(pr)?.verdict ?? null,
		});
	}
	for (const pr of openPrs) {
		const existing = byNum.get(pr.number);
		const headSha = pr.headRefOid ?? null;
		if (existing) existing.headSha = headSha;
		// A PR only the --state open query saw is open: carry the state too, not just the head sha.
		else byNum.set(pr.number, { number: pr.number, prState: "OPEN", headSha });
	}
	return [...byNum.values()];
}

function prConflictEvents(repo: string, prs: PrOpenItem[]): GhEvent[] {
	const short = repoShort(repo);
	const out: GhEvent[] = [];
	for (const pr of prs) {
		if (pr.mergeable !== "CONFLICTING") continue;
		const n = pr.number;
		const title = redact(pr.title ?? "");
		out.push({
			key: `github:${repo}#${n}:conflict:${pr.headRefOid ?? ""}`,
			place: repo,
			subject: `${short}#${n}`,
			note: `conflict with main: ${title}`,
			link: pr.url ?? "",
			fields: [`number=${n}`, "event=conflict", "state=CONFLICTING"],
		});
	}
	return out;
}

function nonJsonError(sub: string, stdout: string): InboxError {
	return new InboxError(redact(`gh ${sub} returned non-JSON output: ${stdout.slice(0, 200)}`));
}

/** Parse one JSON array or concatenated `--paginate` JSON arrays (`[...][...]`). */
async function ghJsonArrayPages<T>(exec: GhExec, args: string[], timeoutMs: number = GH_TIMEOUT_MS): Promise<T[]> {
	const r = await exec(args, { timeoutMs });
	const sub = args[0] ?? "";
	if (r.code !== 0) {
		throw new InboxError(redact(`gh ${sub} failed (exit ${r.code}): ${r.stderr.trim()}`));
	}
	const out = r.stdout.trim();
	if (!out) {
		throw nonJsonError(sub, r.stdout);
	}
	try {
		const parsed = JSON.parse(out);
		if (!Array.isArray(parsed)) {
			throw nonJsonError(sub, r.stdout);
		}
		return (parsed.length > 0 && parsed.every((x) => Array.isArray(x)) ? parsed.flat() : parsed) as T[];
	} catch (e) {
		if (e instanceof InboxError) throw e;
	}

	const items: T[] = [];
	let i = 0;
	while (i < out.length) {
		while (i < out.length && /\s/.test(out[i])) i++;
		if (i >= out.length) break;
		if (out[i] !== "[") {
			throw nonJsonError(sub, r.stdout);
		}
		const start = i;
		let depth = 0;
		let inStr = false;
		let esc = false;
		for (; i < out.length; i++) {
			const ch = out[i];
			if (inStr) {
				if (esc) esc = false;
				else if (ch === "\\") esc = true;
				else if (ch === '"') inStr = false;
				continue;
			}
			if (ch === '"') inStr = true;
			else if (ch === "[" || ch === "{") depth++;
			else if (ch === "]" || ch === "}") {
				depth--;
				if (depth === 0) {
					i++;
					break;
				}
			}
		}
		if (depth !== 0) {
			throw nonJsonError(sub, r.stdout);
		}
		try {
			const page = JSON.parse(out.slice(start, i));
			if (!Array.isArray(page)) {
				throw nonJsonError(sub, r.stdout);
			}
			items.push(...(page as T[]));
		} catch (e) {
			if (e instanceof InboxError) throw e;
			throw nonJsonError(sub, r.stdout);
		}
	}
	return items;
}

function notificationEvent(n: NotificationItem): GhEvent | undefined {
	const event = NOTIF_REASON_EVENT[n.reason];
	if (!event) return undefined;
	const repo = n.repository.full_name;
	const m = /\/(pulls|issues)\/(\d+)$/.exec(n.subject.url ?? "");
	const short = repoShort(repo);
	const subject = m ? `${short}#${m[2]}` : repo;
	const link = m ? `https://github.com/${repo}/${m[1] === "pulls" ? "pull" : "issues"}/${m[2]}` : "";
	const fields = [`event=${event}`, `reason=${n.reason}`, `repo=${repo}`, `type=${n.subject.type}`];
	if (m) fields.push(`number=${m[2]}`);
	return {
		key: `github:notif:${n.id}:${n.updated_at}`,
		place: "notifications",
		subject,
		note: `${event}: ${redact(n.subject.title)}`,
		link,
		fields,
	};
}

function repoEventKind(e: RepoEventItem): string | undefined {
	const action = e.payload?.action ?? "";
	switch (e.type) {
		case "IssuesEvent":
			return ISSUE_EVENT_ACTIONS[action];
		case "PullRequestEvent":
			if (action === "closed") return e.payload?.pull_request?.merged ? "pr_merged" : "pr_closed";
			return PR_EVENT_ACTIONS[action];
		case "IssueCommentEvent":
			return "issue_comment";
		case "PullRequestReviewEvent":
			return "pr_review";
		case "PullRequestReviewCommentEvent":
			return "pr_review_comment";
		default:
			return undefined;
	}
}

function toRepoEvent(repo: string, e: RepoEventItem, event: string): GhEvent {
	const p = e.payload ?? {};
	const item = p.pull_request ?? p.issue;
	const isPr = p.pull_request !== undefined || item?.pull_request !== undefined;
	const number = item?.number ?? p.number;
	const actor = e.actor?.login ?? "";
	const title = redact(item?.title ?? "");
	const link =
		p.comment?.html_url ??
		p.review?.html_url ??
		item?.html_url ??
		(number !== undefined ? `https://github.com/${repo}/${isPr ? "pull" : "issues"}/${number}` : "");
	const fields = [`event=${event}`, `actor=${actor}`];
	if (number !== undefined) fields.push(`number=${number}`);
	return {
		key: `github:event:${e.id}`,
		place: repo,
		subject: number !== undefined ? `${repoShort(repo)}#${number}` : repo,
		note: `${event} by ${actor}: ${title}`,
		link,
		fields,
	};
}

export async function pollGithub(store: InboxStore, o?: PollOptions): Promise<string> {
	let committed = readCursor(store);
	const allRules = loadRules(store);
	const ghRules = allRules.github ?? {};

	for (const place of Object.keys(ghRules)) {
		if (place === "notifications" || place === "*" || REPO_KEY_RE.test(place)) continue;
		throw new InboxError(`${store.file("rules.yaml")}: github place "${place}" is not owner/name, "notifications", or "*"`);
	}

	const prRepos = o?.repos !== undefined ? o.repos : Object.keys(ghRules).filter((k) => REPO_KEY_RE.test(k));
	const hasNotifications = Object.hasOwn(ghRules, "notifications");
	const eventRepos = Object.entries(ghRules)
		.filter(([repo, rules]) => REPO_KEY_RE.test(repo) && hasRepoEventRule(rules))
		.map(([repo]) => repo);
	// Newest PR position already in the github cursor, snapshotted before any scope runs: a repo added after the
	// cutover seeds from here, not from the legacy github-prs seed (which stays frozen at cutover time).
	const prSeed = newestIso(Object.values(committed.prs));

	if (prRepos.length === 0 && !hasNotifications && eventRepos.length === 0) {
		throw new InboxError(`${store.file("rules.yaml")}: no github scope (no owner/repo place, no notifications place)`);
	}

	const exec = o?.exec ?? realGh;
	const now = o?.now ?? (() => new Date());
	const dryRun = Boolean(o?.dryRun);
	const lines: string[] = [];
	const failures: string[] = [];

	/** Write `next` and adopt it as the committed position; a dry run writes and advances nothing. */
	function persistCursor(next: GithubCursor): void {
		if (dryRun) return;
		writeCursor(store, next);
		committed = next;
	}

	function emit(ev: GhEvent): void {
		if (!dryRun) {
			const res = addEvent(store, {
				source: "github",
				place: ev.place,
				key: ev.key,
				subject: ev.subject,
				fields: ev.fields,
				note: ev.note,
				link: ev.link,
			});
			lines.push(`${ev.key} -> ${res}`);
			return;
		}
		const fieldsMap: Record<string, string> = {};
		for (const item of ev.fields) {
			const at = item.indexOf("=");
			if (at >= 0) fieldsMap[item.slice(0, at)] = item.slice(at + 1);
		}
		// The same classification a real run records, so a dry run previews PR watches too; it writes nothing.
		const rule = classifyEvent(store, "github", ev.place, fieldsMap, { preview: true });
		if (!rule) lines.push(`${ev.key} -> would skip unmatched`);
		else if (rule.action === "ignore") lines.push(`${ev.key} -> would skip ignore`);
		else lines.push(`${ev.key} -> would ${rule.action}${rule.tag ? ` ${rule.tag}` : ""}${rule.owner ? ` ${rule.owner}` : ""}`);
	}

	async function runScope(scopeName: string, fn: () => Promise<void>): Promise<void> {
		try {
			await fn();
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			failures.push(`${scopeName} failed: ${redact(msg)}`);
		}
	}

	for (const repo of prRepos) {
		await runScope(`pr ${repo}`, async () => {
			const runStart = now();
			const since =
				committed.prs[repo] ??
				prSeed ??
				readLegacySince(store) ??
				toIsoSeconds(new Date(runStart.getTime() - 24 * 3600_000));
			const sinceDate = since.includes("T") ? since.slice(0, since.indexOf("T")) : since;
			const newPos = toIsoSeconds(runStart);

			const allPrs = await ghJson<PrListItem[]>(exec, [
				"pr",
				"list",
				"-R",
				repo,
				"--author",
				"@me",
				"--state",
				"all",
				"--limit",
				"50",
				"--search",
				`updated:>=${sinceDate}`,
				"--json",
				"number,title,url,state,mergedAt,reviews,comments,statusCheckRollup",
			]);
			for (const ev of prAllEvents(repo, since, allPrs)) emit(ev);

			const openPrs = await ghJson<PrOpenItem[]>(exec, [
				"pr",
				"list",
				"-R",
				repo,
				"--author",
				"@me",
				"--state",
				"open",
				"--limit",
				"50",
				"--json",
				"number,title,url,mergeable,headRefOid",
			]);
			for (const ev of prConflictEvents(repo, openPrs)) emit(ev);

			if (!dryRun) syncPrSnapshots(store, repo, prSnapshots(allPrs, openPrs), now());
			persistCursor({ ...committed, prs: { ...committed.prs, [repo]: newPos }, events: { ...committed.events } });
		});
	}

	if (hasNotifications) {
		await runScope("notifications", async () => {
			const prev = committed.notifications;
			let nextPos: string;
			if (prev === undefined) {
				const items = await ghJson<NotificationItem[]>(exec, ["api", "notifications?all=true&per_page=100"]);
				nextPos = newestIso(items.map((n) => n.updated_at)) ?? toIsoSeconds(now());
			} else {
				const items = await ghJsonArrayPages<NotificationItem>(exec, [
					"api",
					"--paginate",
					`notifications?all=true&per_page=100&since=${encodeURIComponent(prev)}`,
				]);
				for (const item of items) {
					const ev = notificationEvent(item);
					if (ev) emit(ev);
				}
				nextPos = newestIso([prev, ...items.map((n) => n.updated_at)]) ?? prev;
			}

			persistCursor({ ...committed, prs: { ...committed.prs }, events: { ...committed.events }, notifications: nextPos });
		});
	}

	for (const repo of eventRepos) {
		await runScope(`events ${repo}`, async () => {
			const list = await ghJson<RepoEventItem[]>(exec, ["api", `repos/${repo}/events?per_page=100`]);
			const prevRaw = committed.events[repo];
			const prevMs = decodeRepoCursor(prevRaw);
			let newPos: string;

			if (prevMs === null) {
				let maxMs: number | null = null;
				for (const e of list) {
					const ms = parseTimestampMs(e.created_at);
					if (ms !== null && (maxMs === null || ms > maxMs)) maxMs = ms;
				}
				newPos = `${REPO_CURSOR_PREFIX}${new Date(maxMs !== null ? maxMs + 1 : now().getTime()).toISOString()}`;
			} else {
				let nextMs = prevMs;
				for (const e of list) {
					const ms = parseTimestampMs(e.created_at);
					if (ms === null) continue;
					if (ms > nextMs) nextMs = ms;
					if (ms < prevMs - REPO_EVENT_LOOKBACK_MS) continue;
					const kind = repoEventKind(e);
					if (kind) emit(toRepoEvent(repo, e, kind));
				}
				newPos = nextMs > prevMs ? `${REPO_CURSOR_PREFIX}${new Date(nextMs).toISOString()}` : prevRaw!;
			}

			persistCursor({ ...committed, prs: { ...committed.prs }, events: { ...committed.events, [repo]: newPos } });
		});
	}

	if (failures.length > 0) {
		throw new InboxError([...lines, ...failures].join("\n"));
	}
	return lines.join("\n");
}
