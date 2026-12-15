/**
 * The auto-card rules: every key that names a card's source is built in one place, and one row-shaped source —
 * an inbox row — maps to the card that follows it. The state machine that applies a spec lives in board.ts;
 * rowTx applies this mapping at its write boundaries [D7].
 */
import { BotConfigError, listBots } from "../bots/registry.ts";
import type { AgentEntry } from "../inbox/cli/agents.ts";
import { InboxError, type Row } from "../inbox/cli/ledger.ts";
import { readList, SCHEDULE_LIST } from "../inbox/cli/lists.ts";
import type { Observed, ObservedFile, Phase } from "../inbox/cli/observed.ts";
import { storeForBot } from "../inbox/cli/store.ts";
import {
	addSystemComment,
	addSystemCommentById,
	agentCardFor,
	closeAutoCard,
	LIVE_STATUS_SQL,
	LIVE_STATUSES,
	prSnapshotFor,
	setAgentCardStatus,
	setCardHold,
	updateCardTx,
	upsertAutoCard,
	withCardSavepoint,
	type AutoCardOutcome,
	type AutoCardSpec,
	type CardStatus,
	type TxDb,
} from "./board.ts";
import { KEYED_SCHEMA_VERSION, withRead, withWrite, type SqliteDb } from "./db.ts";
import { applyAgentAction, hasOpenPrWatch, liveAlertOwners, openPrCount, planAgentCard } from "./watches.ts";
import type { ChannelBoardDelivery } from "pi-ext-m365/channel-hooks";

/** One inbox row's card: `inbox-row:<bot>:<id>`, live and archived rows alike. */
export const rowKey = (bot: string, id: string): string => `inbox-row:${bot}:${id}`;

/** One agent watch's card: `agent:<bot>:<name>`. */
export const agentKey = (bot: string, name: string): string => `agent:${bot}:${name}`;

/** One watched PR's card: `pr:<owner/repo>#<n>`. */
export const prKey = (repo: string, n: number): string => `pr:${repo}#${n}`;

/** One personal-channel thread root's card: `teams-thread:<channelId>:<rootId>`. */
export const threadKey = (channelId: string, rootId: string): string => `teams-thread:${channelId}:${rootId}`;

/** A row a session's probe wrote as its own ask: source `agents`, key `agents:<name>:ask:<n>`. */
const isSessionAsk = (row: Row): boolean => row.source === "agents" && /^agents:[^:]+:ask:/.test(row.key ?? "");

/** A row `done --verdict waiting-user` turned into Wayne's question: its note starts with the conversion's marker (ledger.ts doneRows). */
const isConverted = (row: Row): boolean => (row.note ?? "").startsWith("[waiting-user]");

/**
 * The card one inbox row carries: tag `ask-wayne` is Wayne's question (decision, waiting), tag `incident` a job
 * failure (alert, open), an explicit kind/status — the tagged-schedule case — wins over the tag, and every other
 * row (agent results, PR reviews, dispatches, untagged schedule fires) gets no card [D2, D8, D9]. The event key
 * is the source key: the row's identity is the event.
 */
export function rowCardSpec(bot: string, id: string, row: Row, explicit?: Pick<AutoCardSpec, "kind" | "status">): AutoCardSpec | undefined {
	// A session's own probe ask (source `agents`, key `agents:<name>:ask:<n>`) is the session's question, not Wayne's: it
	// yields no card even when a rule retags it `ask-wayne`. `done --verdict waiting-user` converts such a row and marks
	// its note `[waiting-user]`; that conversion is Wayne's question and keeps its decision/needs_you card, so it is exempt.
	if (!explicit && isSessionAsk(row) && !isConverted(row)) return undefined;
	const card = explicit
		?? (row.tag === "ask-wayne"
			? { kind: "decision" as const, status: "needs_you" as const }
			: row.tag === "incident"
				? { kind: "alert" as const, status: "open" as const }
				: undefined);
	if (!card) return undefined;
	const key = rowKey(bot, id);
	return { sourceKey: key, eventKey: key, title: row.subject, kind: card.kind, status: card.status, owner: bot, links: row.link ? [row.link] : [] };
}

/** One watched PR's state as the shown `pr_watches` row reads it — the richest synced row across all bots; `owner` is the winning watch's owner. */
export interface PrCardSnapshot {
	number: number;
	prState: string | null;
	ciState: string | null;
	reviewVerdict: string | null;
	headSha: string | null;
	owner: string;
}

/** Whether a stored PR episode key covers `eventKey`: same `@head`, and every blocker of `eventKey` is in the stored set [D22]. */
function prEpisodeCoveredBy(eventKey: string): (storedKey: string) => boolean {
	const at = eventKey.lastIndexOf("@");
	const head = eventKey.slice(at + 1);
	const incoming = new Set(eventKey.slice(0, at).split("+").filter(Boolean));
	return (storedKey) => {
		const storedAt = storedKey.lastIndexOf("@");
		if (storedAt < 0 || storedKey.slice(storedAt + 1) !== head) return false;
		const stored = new Set(storedKey.slice(0, storedAt).split("+").filter(Boolean));
		for (const blocker of incoming) if (!stored.has(blocker)) return false;
		return true;
	};
}

/**
 * The card action one PR snapshot implies [R6, D8, D17, D22]: MERGED or CLOSED closes; a critical review or a failing CI
 * opens (kind review when critical, else alert); otherwise the card closes with a clear key. The upsert event key is
 * the active blocker set plus the head — `critical@<head>`, `failing@<head>`, `critical+failing@<head>` — so benign
 * same-head progress (CI turning green, a stale verdict) is the same episode and never reopens a dismissed card [D22].
 * `coveredBy` keeps a dismissed card dismissed when the incoming blocker set is a subset of the stored set on that
 * same head; a new head or an added blocker is not covered and reopens. The close key is `clear@<head>`, so a later
 * blocker on the same head reads as a new episode [D17]. A null head reads as `-`.
 */
export function prCardAction(bot: string, repo: string, snap: PrCardSnapshot): { close: string } | { upsert: AutoCardSpec } {
	const verdict = snap.reviewVerdict ?? "-";
	const ci = snap.ciState ?? "-";
	const head = snap.headSha ?? "-";
	const clear = { close: `clear@${head}` };
	if (snap.prState === "MERGED" || snap.prState === "CLOSED") return clear;
	const critical = snap.reviewVerdict === "critical";
	const failing = snap.ciState === "FAILURE";
	if (!critical && !failing) return clear;
	const ref = `${repo}#${snap.number}`;
	const blockers = [critical ? "critical review" : undefined, failing ? "CI failing" : undefined].filter(Boolean).join(", ");
	const episode = [critical ? "critical" : undefined, failing ? "failing" : undefined].filter(Boolean).join("+");
	const eventKey = `${episode}@${head}`;
	return {
		upsert: {
			sourceKey: prKey(repo, snap.number),
			eventKey,
			title: `${ref}: ${blockers}`,
			kind: critical ? "review" : "alert",
			status: "open",
			owner: bot,
			summary: `review ${verdict}, CI ${ci}`,
			prRef: ref,
			agentName: snap.owner,
			refresh: true,
			coveredBy: prEpisodeCoveredBy(eventKey),
		},
	};
}

/** One PR alert comment for one owner's agent card: the owner's bot is woken by it [R18]. */
export interface PrAbsorb {
	bot: string;
	owner: string;
	body: string;
}

export type PrAlertAction = { close: string } | { upsert: AutoCardSpec } | { absorb: PrAbsorb[] };

/**
 * The PR card action when a PR's owner has a live agent card [R18, D15]. A close passes through, and so does an upsert
 * while a live `pr:` card already holds the PR (the caller passes no owners then). Otherwise, with live owners, each
 * owner's card gets one comment: one line per blocker, `PR <repo>#<n> CI failing @<head7>` and/or
 * `PR <repo>#<n> critical review @<head7>`. The same head repeats the same body, which the card dedups.
 */
export function prAlertAction(bot: string, repo: string, snap: PrCardSnapshot, liveOwners: Array<{ bot: string; owner: string }>): PrAlertAction {
	const action = prCardAction(bot, repo, snap);
	if (!("upsert" in action) || liveOwners.length === 0) return action;
	const ref = `${repo}#${snap.number}`;
	const head7 = (snap.headSha ?? "-").slice(0, 7);
	// Both blockers share one body, one line each: one comment and one wake per owner [R18].
	const body = [
		snap.ciState === "FAILURE" ? `PR ${ref} CI failing @${head7}` : undefined,
		snap.reviewVerdict === "critical" ? `PR ${ref} critical review @${head7}` : undefined,
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
	return { absorb: liveOwners.map((o) => ({ bot: o.bot, owner: o.owner, body })) };
}

/**
 * The live owners a PR alert is absorbed into. A live `pr:` card already holding the PR keeps the Wave 2 rule, so it
 * gets none [R18]; otherwise the owners whose agent card is working or waiting.
 */
export function alertOwners(db: TxDb, repo: string, n: number): Array<{ bot: string; owner: string }> {
	const live = db.prepare(`SELECT 1 FROM board_cards WHERE source_key = ? AND status IN ${LIVE_STATUS_SQL} LIMIT 1`).get(prKey(repo, n));
	return live ? [] : liveAlertOwners(db, repo, n);
}

/** Writes each absorbed PR alert as a deduplicated `github-prs` comment on the card the owner's agent resolves to, in the caller's transaction. */
export function absorbPrAlerts(db: TxDb, absorb: PrAbsorb[]): void {
	for (const a of absorb) {
		const card = agentCardFor(db, a.bot, a.owner);
		addSystemComment(db, "github-prs", card?.sourceKey ?? agentKey(a.bot, a.owner), a.body, { dedup: true });
	}
}

/**
 * The card one watched agent session carries: `agent:<bot>:<name>`, kind `work`, status `working`, owned by
 * `bot`, with `since` (or `"legacy"` when an imported entry lacks `since`) as the event key [D10].
 */
export function agentCardSpec(bot: string, entry: AgentEntry): AutoCardSpec {
	return {
		sourceKey: agentKey(bot, entry.name),
		eventKey: entry.since ?? "legacy",
		title: entry.goal || entry.name,
		kind: "work",
		status: "working",
		owner: bot,
		agentName: entry.name,
		liftOpen: true,
	};
}

export type AgentCardAction = { upsert: AutoCardSpec } | { close: true } | { keep: true } | { reopen: true };

/** Pure phase-to-card status mapping for a live watch [R3]. */
export function agentPhaseStatus(
	phase: Exclude<Phase, "gone">,
	error: string | undefined,
	current: CardStatus,
): "working" | "waiting" | "needs_you" | "open" {
	if (phase === "asking") return "needs_you";
	if (phase === "working") return "working";
	if (error) return "needs_you";
	return current === "open" ? "open" : "waiting";
}

/** Whether a record observed at `at` belongs to the dispatch that started at `since`; an older one is an earlier dispatch's. */
export function isCurrentRecord(at: number, since: string | undefined): boolean {
	const sinceMs = since ? Date.parse(since) : NaN;
	return !Number.isFinite(sinceMs) || at >= sinceMs;
}

function projectedLiveStatus(entry: AgentEntry, observed: Observed | undefined, current: CardStatus): "working" | "waiting" | "needs_you" | "open" {
	const obs = observed && isCurrentRecord(observed.at, entry.since) ? observed : undefined;
	if (!obs) return "working";
	if (obs.phase === "gone") return "waiting";
	return agentPhaseStatus(obs.phase, obs.error, current);
}

/**
 * Projects one watch's stored phase onto its bound card inside the caller's transaction [R3, R4, R7].
 * Skips unbound, dismissed, and held cards; writes quietly (no board_events or board_wakes).
 */
export function projectAgentCard(db: SqliteDb, bot: string, name: string, observed: Observed | undefined): CardStatus | undefined {
	const card = agentCardFor(db, bot, name);
	if (!card || card.hold !== null || card.status === "dismissed") return undefined;
	const row = db.prepare("SELECT body FROM agent_watches WHERE bot_slug = ? AND name = ?").get(bot, name);
	const entry = row === undefined ? undefined : (JSON.parse(String(row.body)) as AgentEntry & { gone?: boolean });
	const live = Boolean(entry && !entry.closing && !entry.gone);
	if (card.status === "done") {
		if (live || openPrCount(db, bot, name) === 0) return undefined;
		return setAgentCardStatus(db, bot, card.id, "waiting", undefined, { quiet: true }) ? "waiting" : undefined;
	}
	let next: "open" | "working" | "waiting" | "needs_you" | "done";
	if (live) {
		next = projectedLiveStatus(entry!, observed, card.status);
	} else {
		const openPrs = openPrCount(db, bot, name);
		if (entry?.gone && !entry.closing) {
			next = openPrs > 0 ? "waiting" : "open";
		} else {
			next = openPrs > 0 ? "waiting" : card.status === "open" ? "open" : "done";
		}
	}
	return setAgentCardStatus(db, bot, card.id, next, undefined, { quiet: true }) ? next : undefined;
}

/**
 * The one rule for an agent card [D9, D10, R4]. Held cards are always kept. A live watch upserts its working
 * card. A watch the probe has seen gone (not closing) keeps the card while PRs are open and reopens a
 * working/waiting/unheld-needs_you card otherwise. A closing or absent watch keeps the card while PRs are open
 * or the card is `open`, and closes it otherwise. Never yields `waiting`.
 */
export function agentCardAction(
	bot: string,
	entry: (AgentEntry & { gone?: boolean }) | undefined,
	openPrs: number,
	cardStatus: CardStatus | undefined,
	hold?: string | null,
): AgentCardAction {
	if (hold !== undefined && hold !== null) return { keep: true };
	if (entry && !entry.closing && !entry.gone) return { upsert: agentCardSpec(bot, entry) };
	if (entry?.gone && !entry.closing) {
		return openPrs > 0
			? { keep: true }
			: cardStatus === "working" || cardStatus === "waiting" || cardStatus === "needs_you"
				? { reopen: true }
				: { keep: true };
	}
	return openPrs > 0 || cardStatus === "open" ? { keep: true } : { close: true };
}

/**
 * The status a kept or reopened card moves to, or `undefined` to leave it: a held card is never moved;
 * a gone, closing or absent watch with at least one open PR holds its card at `waiting` (`open`, `working`,
 * unheld `needs_you`, and `done` alike), while `reopen` reverts a working/waiting/needs_you card to `open` [D9, I12, R8].
 */
export function keptCardStatus(
	action: AgentCardAction,
	openPrs: number,
	cardStatus: CardStatus | undefined,
	hold?: string | null,
): CardStatus | undefined {
	if (hold !== undefined && hold !== null) return undefined;
	if ("upsert" in action || "close" in action || cardStatus === undefined || cardStatus === "dismissed") return undefined;
	// Only live unheld statuses and `done` lift: a dismissed keyed card still resolves by source key, and the rule must not resurrect it.
	if ("keep" in action) {
		return openPrs > 0 && (cardStatus === "open" || cardStatus === "working" || cardStatus === "needs_you" || cardStatus === "done")
			? "waiting"
			: undefined;
	}
	return cardStatus === "done" ? "waiting" : "open";
}

/**
 * The agent name a row belongs to, resolved from the ledger's `agents:<name>:` key prefix (matching the longest
 * candidate name when names contain `:`). Candidates are the watched names of `bot`; `persisted` adds the names
 * of its bound cards (`agent_name` or `agent:<bot>:<name>` key), so a row still resolves after its watch is removed [R16].
 */
export function rowAgent(db: TxDb, bot: string, row: Row, opts: { persisted?: boolean } = {}): string | undefined {
	if (row.source !== "agents" || !row.key?.startsWith("agents:")) return undefined;
	const names = new Set(db.prepare("SELECT name FROM agent_watches WHERE bot_slug = ?").all(bot).map((r) => String(r.name)));
	if (opts.persisted) {
		const prefix = agentKey(bot, "");
		for (const r of db
			.prepare("SELECT agent_name, source_key FROM board_cards WHERE owner = ? AND (agent_name IS NOT NULL OR source_key LIKE ?)")
			.all(bot, `${prefix}%`)) {
			if (r.agent_name !== null) names.add(String(r.agent_name));
			if (r.source_key !== null && String(r.source_key).startsWith(prefix)) names.add(String(r.source_key).slice(prefix.length));
		}
	}
	const sorted = [...names].sort((a, b) => b.length - a.length);
	for (const name of sorted) {
		if (row.key.startsWith(`agents:${name}:`)) return name;
	}
	return undefined;
}

function askCommentBody(rowId: string, row: Row): string {
	const firstLine = (row.note ?? "").split(/\r?\n/, 1)[0]?.trim() ?? "";
	return firstLine ? `ask #${rowId}: ${row.subject} — ${firstLine}` : `ask #${rowId}: ${row.subject}`;
}

/**
 * Folds an `ask-wayne` row of a watched agent into that agent's live bound card [R16].
 * Returns the bound card id, or undefined when the row names no agent with a live bound card.
 */
export function foldAgentAsk(db: SqliteDb, bot: string, rowId: string, row: Row): number | undefined {
	if (row.tag !== "ask-wayne" || (isSessionAsk(row) && !isConverted(row))) return undefined;
	const agent = rowAgent(db, bot, row);
	if (!agent) return undefined;
	const card = agentCardFor(db, bot, agent);
	if (!card || !LIVE_STATUSES[card.status]) return undefined;
	setCardHold(db, card.id, card.hold ?? "rule");
	addSystemCommentById(db, "agent-ask", card.id, askCommentBody(rowId, row), { dedup: true });
	return card.id;
}

function readBotObserved(db: TxDb, bot: string): Record<string, Observed> {
	const row = db.prepare("SELECT value FROM cursors WHERE bot_slug = ? AND name = 'observed'").get(bot);
	if (row === undefined) return {};
	const parsed = JSON.parse(String(row.value)) as Partial<ObservedFile>;
	return parsed.watches ?? {};
}

/**
 * After archiving an `ask-wayne` row: clears a `rule` hold and re-projects when no live `ask-wayne` row
 * of the same bot resolves to the same agent [R16].
 */
export function releaseAgentAsk(db: SqliteDb, bot: string, row: Row): void {
	if (row.tag !== "ask-wayne") return;
	const agent = rowAgent(db, bot, row, { persisted: true });
	if (!agent) return;
	for (const r of db.prepare("SELECT source, key, tag, subject, link, note FROM inbox_rows WHERE bot_slug = ? AND archived = 0 AND tag = 'ask-wayne'").all(bot)) {
		const liveRow: Row = { source: String(r.source), key: String(r.key), tag: String(r.tag), subject: String(r.subject), link: String(r.link), note: String(r.note) };
		if (isSessionAsk(liveRow) && !isConverted(liveRow)) continue;
		if (rowAgent(db, bot, liveRow, { persisted: true }) === agent) return;
	}
	const card = agentCardFor(db, bot, agent);
	if (!card || card.hold !== "rule") return;
	const sourceRow = /^inbox-row:([^:]+):(.+)$/.exec(card.sourceKey ?? "");
	if (sourceRow) {
		const ownDecision = db
			.prepare("SELECT 1 FROM inbox_rows WHERE bot_slug = ? AND id = ? AND archived = 0 AND tag = 'ask-wayne' LIMIT 1")
			.get(sourceRow[1]!, sourceRow[2]!);
		if (ownDecision) return;
	}
	setCardHold(db, card.id, null);
	projectAgentCard(db, bot, agent, readBotObserved(db, bot)[agent]);
}

/** Kind and status each board tag carries. `decision` and `routine` are the schedule tags [D11, R7]. */
export const BOARD_CARD: Record<string, Pick<AutoCardSpec, "kind" | "status">> = {
	decision: { kind: "decision", status: "needs_you" },
	work: { kind: "work", status: "working" },
	routine: { kind: "routine", status: "working" },
	alert: { kind: "alert", status: "open" },
	review: { kind: "review", status: "open" },
};

/** Validate a schedule job's optional `board` tag: `decision` or `routine` when set, else InboxError [D11, R7]. */
export function scheduleBoard(job: { name: string; board?: unknown }): "decision" | "routine" | undefined {
	if (job.board === undefined) return undefined;
	if (job.board === "decision" || job.board === "routine") return job.board;
	throw new InboxError(`schedule ${job.name}: board must be decision or routine, got ${String(job.board)}`);
}

const SCHEDULE_ROW = /^schedule:([^:]+):/;

/** The `board` tag of each bot's schedule jobs, read from rules.yaml before any state connection opens. A bot with no profile has none. */
function scheduleTags(root: string): Map<string, Map<string, "decision" | "routine">> {
	const tags = new Map<string, Map<string, "decision" | "routine">>();
	for (const bot of listBots(root)) {
		if (bot instanceof BotConfigError) continue;
		const jobs = new Map<string, "decision" | "routine">();
		for (const item of readList(storeForBot(bot), SCHEDULE_LIST)) {
			const name = String(item.name ?? "");
			try {
				const board = scheduleBoard({ name, board: item.board });
				if (board && typeof item.name === "string") jobs.set(item.name, board);
			} catch (e) {
				// One bad tag must not stop the pass: the fire path still fails loudly [D11].
				console.error(`wayne-bot: reconcile skips schedule ${bot.slug}/${name}: ${e instanceof Error ? e.message : String(e)}`);
			}
		}
		tags.set(bot.slug, jobs);
	}
	return tags;
}

/** The explicit card a live `schedule:<job>:<fire>` row carries when that bot's job is tagged. */
function scheduleExplicit(tags: Map<string, Map<string, "decision" | "routine">>, bot: string, key: string): Pick<AutoCardSpec, "kind" | "status"> | undefined {
	const name = SCHEDULE_ROW.exec(key)?.[1];
	const board = name === undefined ? undefined : tags.get(bot)?.get(name);
	return board === undefined ? undefined : BOARD_CARD[board];
}

interface Planned {
	op: "upsert" | "close" | "lift";
	key: string;
	apply: (db: TxDb) => { id: number; outcome: AutoCardOutcome } | boolean;
}

/** One line of a reconcile or drain: `would|did <op> <key> [#<id> <outcome>]`. */
function planLine(dryRun: boolean, op: "upsert" | "close" | "lift", key: string, result?: { id: number; outcome: AutoCardOutcome } | boolean): string {
	const head = `${dryRun ? "would" : "did"} ${op} ${key}`;
	if (result === undefined || typeof result === "boolean") return head;
	return `${head} #${result.id} ${result.outcome}`;
}

/**
 * Replay the auto-card rules over stored state in one pass [R12]. Schedule tags are read from each bot's rules.yaml
 * first (a bot with no profile has none); the pass then uses one connection and raw SQL only. A dry run opens a read
 * connection, computes the same plan and writes nothing.
 */
export function reconcileAutoCards(root: string, opts: { dryRun: boolean }): string[] {
	const tags = scheduleTags(root);
	const run = (db: SqliteDb): string[] => {
		const plans: Planned[] = [];
		const keyed = Number(db.prepare("PRAGMA user_version").get()?.user_version) >= KEYED_SCHEMA_VERSION;
		const observedCache = new Map<string, Record<string, Observed>>();
		const observedOf = (bot: string, name: string): Observed | undefined => {
			let watches = observedCache.get(bot);
			if (watches === undefined) {
				watches = readBotObserved(db, bot);
				observedCache.set(bot, watches);
			}
			return watches[name];
		};
		const live = new Map<string, Set<string>>();
		for (const row of db.prepare("SELECT bot_slug, id, key, source, subject, tag, link, note FROM inbox_rows WHERE archived = 0").all()) {
			const bot = String(row.bot_slug);
			const id = String(row.id);
			const ids = live.get(bot) ?? new Set<string>();
			ids.add(id);
			live.set(bot, ids);
			const r: Row = { source: String(row.source), key: String(row.key), subject: String(row.subject), tag: String(row.tag), link: String(row.link), note: String(row.note) };
			const explicit = scheduleExplicit(tags, bot, String(row.key));
			if (!explicit && r.tag === "ask-wayne" && !(isSessionAsk(r) && !isConverted(r))) {
				const agent = rowAgent(db, bot, r);
				const bound = agent && keyed ? agentCardFor(db, bot, agent) : undefined;
				if (bound && LIVE_STATUSES[bound.status]) {
					const dupKey = rowKey(bot, id);
					const dup = db.prepare("SELECT id, status FROM board_cards WHERE source_key = ?").get(dupKey) as { id: number; status: CardStatus } | undefined;
					if (dup && LIVE_STATUSES[dup.status]) {
						plans.push({
							op: "close",
							key: dupKey,
							apply: (tx) => {
								addSystemComment(tx, bot, dupKey, `folded into #${bound.id}`, { dedup: true });
								updateCardTx(tx, new Set([bot]), bot, Number(dup.id), { status: "dismissed" });
								return true;
							},
						});
					}
					const body = askCommentBody(id, r);
					const hasComment = db.prepare("SELECT 1 FROM board_comments WHERE card_id = ? AND body = ? LIMIT 1").get(bound.id, body) !== undefined;
					if (!hasComment || (dup !== undefined && LIVE_STATUSES[dup.status])) {
						plans.push({
							op: "lift",
							key: bound.sourceKey ?? agentKey(bot, agent!),
							apply: (tx) => foldAgentAsk(tx as SqliteDb, bot, id, r) !== undefined,
						});
					}
					continue;
				}
			}
			// The same facts insert passes (rows.ts openCard), so a row gets the same card either way.
			const spec = rowCardSpec(bot, id, r, explicit);
			if (spec) plans.push({ op: "upsert", key: spec.sourceKey, apply: (tx) => upsertAutoCard(tx, bot, spec) });
		}
		const watched = new Set<string>();
		for (const row of db.prepare("SELECT bot_slug, name, body FROM agent_watches ORDER BY bot_slug, ord").all()) {
			const bot = String(row.bot_slug);
			const name = String(row.name);
			const entry = JSON.parse(String(row.body)) as AgentEntry & { gone?: unknown };
			const key = agentKey(bot, name);
			watched.add(key);
			const plan = planAgentCard(db, bot, name, entry);
			const cardKey = plan.card?.sourceKey ?? key;
			const obs = observedOf(bot, name);
			if ("upsert" in plan.action) {
				const upsertSpec = plan.action.upsert;
				if (!plan.card || !LIVE_STATUSES[plan.card.status]) {
					plans.push({
						op: "upsert",
						key: cardKey,
						apply: (tx) => {
							const res = applyAgentAction(tx as SqliteDb, bot, name, plan);
							projectAgentCard(tx as SqliteDb, bot, name, obs);
							return res;
						},
					});
				} else {
					if (plan.card.sourceKey === key && upsertSpec.eventKey !== plan.card.sourceEventKey) {
						plans.push({ op: "upsert", key: cardKey, apply: (tx) => upsertAutoCard(tx, bot, upsertSpec) });
					}
					if (plan.card.hold === null) {
						const target = projectedLiveStatus(entry, obs, plan.card.status);
						if (target !== plan.card.status) {
							plans.push({ op: "lift", key: cardKey, apply: (tx) => projectAgentCard(tx as SqliteDb, bot, name, obs) !== undefined });
						}
					}
				}
			} else if ("close" in plan.action) {
				plans.push({ op: "close", key: cardKey, apply: (tx) => applyAgentAction(tx as SqliteDb, bot, name, plan) });
			} else {
				// The same kept/reopened rule the watch writes apply [I12]: a gone or closing/absent watch's open PR holds the card at waiting.
				const lift = keptCardStatus(plan.action, plan.openPrs, plan.card?.status, plan.card?.hold);
				if (plan.card && lift !== undefined && lift !== plan.card.status) {
					plans.push({ op: "lift", key: cardKey, apply: (tx) => applyAgentAction(tx as SqliteDb, bot, name, plan) });
				}
			}
		}
		// A pre-v3 file has no `source_key` column and no keyed cards, so no card is stale and no owner's card can be live [F1].
		// A read must not migrate, so the stale-card scan and the PR owners wait for the writer's migration.
		if (keyed) {
			const holdCol = Number(db.prepare("PRAGMA user_version").get()?.user_version) < 4 ? "NULL AS hold" : "hold";
			for (const card of db
				.prepare(
					`SELECT id, source_key, owner, status, ${holdCol} FROM board_cards WHERE (status IN ${LIVE_STATUS_SQL} OR status = 'done') AND (source_key LIKE 'inbox-row:%' OR source_key LIKE 'agent:%')`,
				)
				.all()) {
				const key = String(card.source_key);
				const first = key.indexOf(":");
				const second = key.indexOf(":", first + 1);
				const bot = key.slice(first + 1, second);
				const id = key.slice(second + 1);
				const status = card.status as CardStatus;
				const hold = card.hold === null || card.hold === undefined ? null : String(card.hold);
				if (key.startsWith("inbox-row:")) {
					// Author is the bot the key names, not the current owner: a human who took the card is still woken [D15].
					if (status !== "done" && !live.get(bot)?.has(id)) {
						plans.push({ op: "close", key, apply: (tx) => closeAutoCard(tx, bot, key) });
					}
					continue;
				}
				if (watched.has(key) || hold !== null) continue;
				// An absent watch with open PRs, or a card left `open`, stays: the done gate is the same rule the watch writes use.
				const openPrs = openPrCount(db, bot, id);
				const action = agentCardAction(bot, undefined, openPrs, status, null);
				if ("close" in action) {
					if (status !== "done") plans.push({ op: "close", key, apply: (tx) => closeAutoCard(tx, bot, key) });
				} else {
					const lift = keptCardStatus(action, openPrs, status, null);
					if (lift !== undefined && lift !== status) {
						plans.push({ op: "lift", key, apply: (tx) => setAgentCardStatus(tx, bot, Number(card.id), lift) });
					}
				}
			}
		}
		// The card is global: one plan per distinct PR, decided by the PR's shown row across all bots, so one bot's sparse row cannot close what another bot's rich row keeps open [D20].
		for (const row of db.prepare("SELECT DISTINCT repo, number FROM pr_watches").all()) {
			const repo = String(row.repo);
			const number = Number(row.number);
			const snap = prSnapshotFor(db, repo, number)!;
			const action = prAlertAction(
				snap.botSlug,
				repo,
				{ number, prState: snap.prState, ciState: snap.ciState, reviewVerdict: snap.reviewVerdict, headSha: snap.headSha, owner: snap.owner },
				keyed ? alertOwners(db, repo, number) : [],
			);
			const key = prKey(repo, number);
			if ("close" in action) plans.push({ op: "close", key, apply: (tx) => closeAutoCard(tx, snap.botSlug, key, undefined, action.close) });
			else if (!hasOpenPrWatch(db, repo, number)) continue;
			else if ("absorb" in action) plans.push({ op: "upsert", key, apply: (tx) => absorbPrAlerts(tx, action.absorb) });
			else plans.push({ op: "upsert", key, apply: (tx) => upsertAutoCard(tx, snap.botSlug, action.upsert) });
		}
		if (opts.dryRun) return plans.map((p) => planLine(true, p.op, p.key));
		const lines: string[] = [];
		for (const p of plans) {
			// One plan's card write rolls back alone when it fails, so the rest of the pass still lands; the failure is logged [F7a].
			const result = withCardSavepoint(db, p.key, () => p.apply(db));
			if (result === undefined) continue;
			if (result === false) continue; // a close or lift that found nothing to change
			if (p.op === "upsert" && typeof result === "object" && (result.outcome === "kept" || result.outcome === "ignored")) continue;
			lines.push(planLine(false, p.op, p.key, result));
		}
		return lines;
	};
	return opts.dryRun ? withRead(root, [], run) : withWrite(root, run);
}

/** One personal-channel event as `board_inbound` stores it: the delivery plus the bot that applies it. */
export type InboundBody = ChannelBoardDelivery & { author: string };

/**
 * The card action one personal-channel event implies [D19]: a root by Wayne is work/open; a root by the bot takes
 * its `board` kind; resolved closes. The author owns the card.
 */
export function channelCardAction(e: InboundBody): { close: string } | { upsert: AutoCardSpec } {
	const key = threadKey(e.channelId, e.rootId);
	if (e.type === "resolved") return { close: key };
	const card = (e.by === "wayne" ? { kind: "work" as const, status: "open" as const } : BOARD_CARD[e.board ?? "decision"]) ?? BOARD_CARD.decision;
	return {
		upsert: {
			sourceKey: key,
			eventKey: e.rootId,
			title: e.title,
			kind: card.kind,
			status: card.status,
			owner: e.author,
			links: e.link ? [e.link] : [],
		},
	};
}

/**
 * Apply one inbound row and delete it in the caller's transaction. The delete runs first and claims the row: a
 * drainer holding a stale list whose row another drainer already took changes nothing and returns no line [F7b].
 * The author must be an existing bot.
 */
export function applyInbound(db: SqliteDb, bots: ReadonlySet<string>, id: string, body: InboundBody): string | undefined {
	if (db.prepare("DELETE FROM board_inbound WHERE id = ?").run(id).changes === 0) return undefined;
	if (!bots.has(body.author)) throw new InboxError(`author ${body.author} is not a bot`);
	const action = channelCardAction(body);
	const key = threadKey(body.channelId, body.rootId);
	return "close" in action
		? planLine(false, "close", key, closeAutoCard(db, body.author, key))
		: planLine(false, "upsert", key, upsertAutoCard(db, body.author, action.upsert));
}

/**
 * Apply each `board_inbound` row in id order, one transaction per row: the card write and the delete commit together.
 * A row whose apply throws is logged and stays; later rows still apply [D19]. A row another drainer already took
 * applies nothing and prints no line [F7b]; a pre-v3 file has no `board_inbound` table, and a read must not migrate,
 * so it drains nothing [F1].
 */
export function drainInbound(root: string): string[] {
	const bots = new Set(listBots(root).flatMap((b) => (b instanceof BotConfigError ? [] : [b.slug])));
	const rows = withRead(root, [] as Array<{ id: string; body: string }>, (db) =>
		Number(db.prepare("PRAGMA user_version").get()?.user_version) < KEYED_SCHEMA_VERSION
			? []
			: db.prepare("SELECT id, body FROM board_inbound ORDER BY id").all().map((r) => ({ id: String(r.id), body: String(r.body) })),
	);
	const lines: string[] = [];
	for (const row of rows) {
		try {
			const line = withWrite(root, (db) => applyInbound(db, bots, row.id, JSON.parse(row.body) as InboundBody));
			if (line !== undefined) lines.push(line);
		} catch (e) {
			console.error(`wayne-bot: inbound ${row.id} failed: ${e instanceof Error ? e.message : String(e)}`);
		}
	}
	return lines;
}
