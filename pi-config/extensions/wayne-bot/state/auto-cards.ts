/**
 * The auto-card rules: every key that names a card's source is built in one place, and one row-shaped source —
 * an inbox row — maps to the card that follows it. The state machine that applies a spec lives in board.ts;
 * rowTx applies this mapping at its write boundaries [D7].
 */
import { BotConfigError, listBots } from "../bots/registry.ts";
import type { AgentEntry } from "../inbox/cli/agents.ts";
import { InboxError, type Row } from "../inbox/cli/ledger.ts";
import { readList, SCHEDULE_LIST } from "../inbox/cli/lists.ts";
import { storeForBot } from "../inbox/cli/store.ts";
import { addSystemComment, agentCardFor, closeAutoCard, prSnapshotFor, setAgentCardStatus, upsertAutoCard, withCardSavepoint, type AutoCardOutcome, type AutoCardSpec, type CardStatus, type TxDb } from "./board.ts";
import { SCHEMA_VERSION, withRead, withWrite, type SqliteDb } from "./db.ts";
import { liveAlertOwners } from "./watches.ts";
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
	// its note `[waiting-user]`; that conversion is Wayne's question and keeps its decision/waiting card, so it is exempt.
	if (!explicit && isSessionAsk(row) && !isConverted(row)) return undefined;
	const card = explicit
		?? (row.tag === "ask-wayne"
			? { kind: "decision" as const, status: "waiting" as const }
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
	const live = db.prepare("SELECT 1 FROM board_cards WHERE source_key = ? AND status IN ('open', 'working', 'waiting') LIMIT 1").get(prKey(repo, n));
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

/**
 * The one rule for an agent card [D9, D10]. A live watch upserts its working card. A watch the probe has seen gone
 * (not closing) keeps the card while PRs are open and reopens a working card otherwise. A closing or absent watch
 * keeps the card while PRs are open or the card is `open`, and closes it otherwise. Never yields `waiting`.
 */
export function agentCardAction(bot: string, entry: (AgentEntry & { gone?: boolean }) | undefined, openPrs: number, cardStatus: CardStatus | undefined): AgentCardAction {
	if (entry && !entry.closing && !entry.gone) return { upsert: agentCardSpec(bot, entry) };
	if (entry?.gone && !entry.closing) return openPrs > 0 ? { keep: true } : cardStatus === "working" ? { reopen: true } : { keep: true };
	return openPrs > 0 || cardStatus === "open" ? { keep: true } : { close: true };
}

/**
 * The status a kept or reopened card moves to, or `undefined` to leave it: a gone, closing or absent watch with at least one
 * open PR holds its card at `working` — `done` and `open` alike, so a PR watched after the gone guard reverted the card
 * re-opens the done gate — while `reopen` reverts a working card to `open` [D9, I12]. `waiting` is never touched: only board
 * wait and the ask path move cards out of waiting.
 */
export function keptCardStatus(action: AgentCardAction, openPrs: number, cardStatus: CardStatus | undefined): CardStatus | undefined {
	if ("upsert" in action || "close" in action || cardStatus === undefined) return undefined;
	// Only `open` and `done` lift: a dismissed keyed card still resolves by source key, and the rule must not resurrect it.
	if ("keep" in action) return openPrs > 0 && (cardStatus === "open" || cardStatus === "done") ? "working" : undefined;
	return cardStatus === "done" ? "working" : "open";
}

/** Kind and status each board tag carries. `decision` and `routine` are the schedule tags [D11, R7]. */
export const BOARD_CARD: Record<string, Pick<AutoCardSpec, "kind" | "status">> = {
	decision: { kind: "decision", status: "waiting" },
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
		const live = new Map<string, Set<string>>();
		for (const row of db.prepare("SELECT bot_slug, id, key, source, subject, tag, link, note FROM inbox_rows WHERE archived = 0").all()) {
			const bot = String(row.bot_slug);
			const id = String(row.id);
			const ids = live.get(bot) ?? new Set<string>();
			ids.add(id);
			live.set(bot, ids);
			// The same facts insert passes (rows.ts openCard), so a row gets the same card either way.
			const spec = rowCardSpec(
				bot,
				id,
				{ source: String(row.source), key: String(row.key), subject: String(row.subject), tag: String(row.tag), link: String(row.link), note: String(row.note) },
				scheduleExplicit(tags, bot, String(row.key)),
			);
			if (spec) plans.push({ op: "upsert", key: spec.sourceKey, apply: (tx) => upsertAutoCard(tx, bot, spec) });
		}
		const watched = new Set<string>();
		const openPrsOf = (bot: string, owner: string): number => Number(db.prepare("SELECT COUNT(*) AS n FROM pr_watches WHERE bot_slug = ? AND owner = ? AND closed_at IS NULL").get(bot, owner)?.n ?? 0);
		for (const row of db.prepare("SELECT bot_slug, name, body FROM agent_watches ORDER BY bot_slug, ord").all()) {
			const bot = String(row.bot_slug);
			const name = String(row.name);
			const entry = JSON.parse(String(row.body)) as AgentEntry;
			const key = agentKey(bot, name);
			watched.add(key);
			const openPrs = openPrsOf(bot, name);
			// The card every agent-card write resolves — `agentCardFor`, so a bound card follows the same rule as the keyed one.
			const card = agentCardFor(db, bot, name);
			const action = agentCardAction(bot, entry, openPrs, card?.status);
			if ("upsert" in action) plans.push({ op: "upsert", key, apply: (tx) => upsertAutoCard(tx, bot, action.upsert) });
			else if ("close" in action) plans.push({ op: "close", key, apply: (tx) => closeAutoCard(tx, bot, key) });
			else {
				// The same kept/reopened rule the watch writes apply [I12]: a gone or closing/absent watch's open PR holds the card at working.
				const lift = keptCardStatus(action, openPrs, card?.status);
				if (card && lift !== undefined && lift !== card.status) plans.push({ op: "lift", key, apply: (tx) => setAgentCardStatus(tx, bot, card.id, lift) });
			}
		}
		// A pre-v3 file has no `source_key` column and no keyed cards, so no card is stale; a read must not migrate, so the
		// stale-card scan waits for the writer's migration [F1].
		if (Number(db.prepare("PRAGMA user_version").get()?.user_version) >= SCHEMA_VERSION) {
			for (const card of db.prepare("SELECT source_key, owner, status FROM board_cards WHERE status IN ('open', 'working', 'waiting') AND (source_key LIKE 'inbox-row:%' OR source_key LIKE 'agent:%')").all()) {
				const key = String(card.source_key);
				const [, bot, id] = key.split(":");
				// An absent watch with open PRs, or a card left `open`, stays: the done gate is the same rule the watch writes use.
				const stale = key.startsWith("inbox-row:")
					? !live.get(bot)?.has(id)
					: !watched.has(key) && agentCardAction(bot, undefined, openPrsOf(bot, id), card.status as CardStatus).close === true;
				// Author is the bot the key names, not the current owner: a human who took the card is still woken [D15].
				if (stale) plans.push({ op: "close", key, apply: (tx) => closeAutoCard(tx, bot, key) });
			}
		}
		// A pre-v3 file has no `source_key` column, so no card is keyed and no owner's card can be live [F1].
		const keyed = Number(db.prepare("PRAGMA user_version").get()?.user_version) >= SCHEMA_VERSION;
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
		Number(db.prepare("PRAGMA user_version").get()?.user_version) < SCHEMA_VERSION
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
