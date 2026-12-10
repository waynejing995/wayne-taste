/**
 * The auto-card rules: every key that names a card's source is built in one place, and one row-shaped source —
 * an inbox row — maps to the card that follows it. The state machine that applies a spec lives in board.ts;
 * rowTx applies this mapping at its write boundaries [D7].
 */
import type { AgentEntry } from "../inbox/cli/agents.ts";
import { InboxError, type Row } from "../inbox/cli/ledger.ts";
import type { AutoCardSpec } from "./board.ts";

/** One inbox row's card: `inbox-row:<bot>:<id>`, live and archived rows alike. */
export const rowKey = (bot: string, id: string): string => `inbox-row:${bot}:${id}`;

/** One agent watch's card: `agent:<bot>:<name>`. */
export const agentKey = (bot: string, name: string): string => `agent:${bot}:${name}`;

/** One watched PR's card: `pr:<owner/repo>#<n>`. */
export const prKey = (repo: string, n: number): string => `pr:${repo}#${n}`;

/** One personal-channel thread root's card: `teams-thread:<channelId>:<rootId>`. */
export const threadKey = (channelId: string, rootId: string): string => `teams-thread:${channelId}:${rootId}`;

/**
 * The card one inbox row carries: tag `ask-wayne` is Wayne's question (decision, waiting), tag `incident` a job
 * failure (alert, open), an explicit kind/status — the tagged-schedule case — wins over the tag, and every other
 * row (agent results, PR reviews, dispatches, untagged schedule fires) gets no card [D2, D8, D9]. The event key
 * is the source key: the row's identity is the event.
 */
export function rowCardSpec(bot: string, id: string, row: Row, explicit?: Pick<AutoCardSpec, "kind" | "status">): AutoCardSpec | undefined {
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

/** One watched PR's state as `syncPrSnapshots` reads it back from `pr_watches`; `owner` is the watch's owner. */
export interface PrCardSnapshot {
	number: number;
	prState: string | null;
	ciState: string | null;
	reviewVerdict: string | null;
	headSha: string | null;
	owner: string;
}

/**
 * The card action one PR snapshot implies [R6, D8, D17]: MERGED or CLOSED closes; a critical review or a failing CI
 * opens (kind review when critical, else alert); otherwise the card closes with a clear key, so a later blocker on
 * the same head reads as a new episode. A null field reads as `-` in every key.
 */
export function prCardAction(bot: string, repo: string, snap: PrCardSnapshot): { close: string } | { upsert: AutoCardSpec } {
	const verdict = snap.reviewVerdict ?? "-";
	const ci = snap.ciState ?? "-";
	const head = snap.headSha ?? "-";
	const clear = { close: `clear/${verdict}/${ci}@${head}` };
	if (snap.prState === "MERGED" || snap.prState === "CLOSED") return clear;
	const critical = snap.reviewVerdict === "critical";
	const failing = snap.ciState === "FAILURE";
	if (!critical && !failing) return clear;
	const ref = `${repo}#${snap.number}`;
	const blockers = [critical ? "critical review" : undefined, failing ? "CI failing" : undefined].filter(Boolean).join(", ");
	return {
		upsert: {
			sourceKey: prKey(repo, snap.number),
			eventKey: `${verdict}/${ci}@${head}`,
			title: `${ref}: ${blockers}`,
			kind: critical ? "review" : "alert",
			status: "open",
			owner: bot,
			summary: `review ${verdict}, CI ${ci}`,
			prRef: ref,
			agentName: snap.owner,
			refresh: true,
		},
	};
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
	};
}

/** Validate a schedule job's optional `board` tag: `decision` or `routine` when set, else InboxError [D11, R7]. */
export function scheduleBoard(job: { name: string; board?: unknown }): "decision" | "routine" | undefined {
	if (job.board === undefined) return undefined;
	if (job.board === "decision" || job.board === "routine") return job.board;
	throw new InboxError(`schedule ${job.name}: board must be decision or routine, got ${String(job.board)}`);
}
