/**
 * Agent watches and PR watches on the shared state database, partitioned by `bot_slug`. This module owns all
 * `agent_watches` and `pr_watches` SQL, the one-time import of `agent_watch` entries through `AGENTS_KIND`, and
 * the one-time lift of canonical per-PR rule triples out of `rules.yaml` through `PRS_KIND`.
 */
import { existsSync } from "node:fs";
import { YAMLMap, YAMLSeq } from "yaml";
import type { AgentEntry } from "../inbox/cli/agents.ts";
import { addEvent, clean, InboxError, loadRules, readRulesFile, stamp, type Rule } from "../inbox/cli/ledger.ts";
import type { SqliteDb } from "../inbox/cli/sqlite.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import type { GhEvent } from "../inbox/cli/github/poll.ts";
import { inboxErrors, withBotChange, withBotWrite, withRead } from "./db.ts";
import { absorbPrAlerts, agentCardAction, agentCardSpec, agentKey, alertOwners, keptCardStatus, prAlertAction, prKey, type AgentCardAction } from "./auto-cards.ts";
import { addSystemComment, agentCardFor, bindAgentCard, closeAutoCard, LIVE_STATUS_SQL, prSnapshotFor, setAgentCardStatus, upsertAutoCard, withCardSavepoint, type AutoCardOutcome, type Card, type CardStatus } from "./board.ts";
import { readKind, registerKind, type KindSpec } from "./legacy-import.ts";

function readLegacyAgents(store: InboxStore): AgentEntry[] {
	const file = store.file("rules.yaml");
	if (!existsSync(file)) return [];
	const items = readRulesFile(store).agent_watch ?? [];
	if (!Array.isArray(items)) throw new InboxError(`${file}: \`agent_watch\` must be a list`);
	return items as AgentEntry[];
}

function insertAgentWatches(db: SqliteDb, store: InboxStore, list: AgentEntry[]): void {
	const st = db.prepare("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, ?, ?)");
	list.forEach((entry, i) => st.run(store.slug, String(entry.name), i, JSON.stringify(entry)));
}

/** The one-time import of `agent_watch` from `rules.yaml` into `agent_watches`, keeping list order and legacy fields. */
export const AGENTS_KIND: KindSpec<AgentEntry[]> = {
	kind: "agents",
	locks: ["rules.yaml.lock"],
	sources: ["rules.yaml"],
	read: readLegacyAgents,
	insert: (db, store, payload) => {
		insertAgentWatches(db, store, payload);
		return { agents: payload.length };
	},
	rules: (doc) => ({ lifted: doc.delete("agent_watch") ? ["agent_watch"] : [] }),
};

registerKind(AGENTS_KIND);

/** All agent watches of this bot in list order; `[]` when none were imported or written. */
export function listAgentWatches(store: InboxStore): AgentEntry[] {
	return readKind(store, AGENTS_KIND, [], (db) =>
		db
			.prepare("SELECT body FROM agent_watches WHERE bot_slug = ? ORDER BY ord")
			.all(store.slug)
			.map((r) => JSON.parse(String(r.body)) as AgentEntry),
	);
}

/** The open PR watches of `(bot, owner)`: the count the agent-card done gate reads. */
export function openPrCount(db: SqliteDb, bot: string, owner: string): number {
	return Number(db.prepare("SELECT COUNT(*) AS n FROM pr_watches WHERE bot_slug = ? AND owner = ? AND closed_at IS NULL").get(bot, owner)?.n ?? 0);
}

/** The open PR watches of `(bot, owner)` as `<repo>#<n>`, in repo and number order: the waiting comment names them. */
function openPrRefs(db: SqliteDb, bot: string, owner: string): string[] {
	return db
		.prepare("SELECT repo, number FROM pr_watches WHERE bot_slug = ? AND owner = ? AND closed_at IS NULL ORDER BY repo, number")
		.all(bot, owner)
		.map((r) => `${r.repo}#${r.number}`);
}

/** The agent card's rule inputs for `(bot, name)` as they stand now, and the action they decide. */
export interface AgentPlan {
	card: Card | undefined;
	openPrs: number;
	action: AgentCardAction;
}

export function planAgentCard(db: SqliteDb, bot: string, name: string, entry?: AgentEntry | null): AgentPlan {
	const stored = entry !== undefined ? entry ?? undefined : readAgentEntry(db, bot, name);
	const card = agentCardFor(db, bot, name);
	const openPrs = openPrCount(db, bot, name);
	return { card, openPrs, action: agentCardAction(bot, stored, openPrs, card?.status, card?.hold) };
}

/** Writes the planned action to the card inside the caller's transaction; returns the upsert outcome or whether a close/lift changed status. A throw propagates. */
export function applyAgentAction(db: SqliteDb, bot: string, name: string, plan: AgentPlan): { id: number; outcome: AutoCardOutcome } | boolean {
	const { action, card, openPrs } = plan;
	if (card && card.hold !== null) {
		return "upsert" in action ? { id: card.id, outcome: "kept" } : false;
	}
	if ("upsert" in action) {
		if (!card) return upsertAutoCard(db, bot, action.upsert);
		if (card.sourceKey === agentKey(bot, name)) {
			// A bound card already tracks this agent: the upsert must not open a second card under the agent key.
			const holder = db
				.prepare(
					`SELECT id FROM board_cards WHERE owner = ? AND agent_name = ? AND id != ? AND status IN ${LIVE_STATUS_SQL} AND (source_key IS NULL OR source_key NOT LIKE 'pr:%')`,
				)
				.get(bot, name, card.id);
			if (holder) return { id: card.id, outcome: "kept" };
			return upsertAutoCard(db, bot, action.upsert);
		}
		// A non-agent-keyed bound card keeps its own source key; live-watch upserts lift `open` to `working`
		// and never reopen `done` (only explicit `--card`/`board update --agent` rebinding or keptCardStatus lifts `done`).
		if (card.status === "open" && action.upsert.status === "working") {
			return { id: card.id, outcome: setAgentCardStatus(db, bot, card.id, "working") ? "reopened" : "kept" };
		}
		return { id: card.id, outcome: "kept" };
	}
	if ("close" in action && card) {
		if (card.sourceKey === agentKey(bot, name) || card.sourceKey?.startsWith("agent:")) return closeAutoCard(db, bot, card.sourceKey);
		return setAgentCardStatus(db, bot, card.id, "done");
	} else if (card) {
		// The kept/reopened rule in one place: an open PR holds the card at waiting (done or open alike — a PR watched
		// after the gone guard reverted the card re-opens the done gate); a reopen reverts the working/waiting/needs_you card to open [I12].
		const lift = keptCardStatus(action, openPrs, card.status, card.hold);
		if (lift !== undefined && lift !== card.status) return setAgentCardStatus(db, bot, card.id, lift);
	}
	return false;
}

/**
 * The raw agent-card rule for `(bot, name)`, with no savepoint: a throw propagates to the caller, which decides what rolls
 * back with it (`closePrWatch`). Every agent-card write resolves the card through `agentCardFor`.
 */
function applyAgentCard(db: SqliteDb, bot: string, name: string): void {
	applyAgentAction(db, bot, name, planAgentCard(db, bot, name));
}

/**
 * Apply the one agent-card rule to `(bot, name)` inside the caller's transaction. `entry` skips the watch read (`null` is
 * an absent watch); `stopped` marks the transition that just closed the watch, which owes the waiting comment when PRs stay
 * open. The card write runs in its own savepoint: a failed write is logged and rolled back, and the waiting comment and
 * the result still follow, as they always have.
 */
export function settleAgentCard(db: SqliteDb, bot: string, name: string, opts: { entry?: AgentEntry | null; stopped?: boolean } = {}): { cardId?: number; status?: CardStatus } {
	const plan = planAgentCard(db, bot, name, opts.entry);
	const applied = withCardSavepoint(db, "agent", () => applyAgentAction(db, bot, name, plan));
	if ("keep" in plan.action && opts.stopped && plan.openPrs > 0) {
		const refs = openPrRefs(db, bot, name);
		const target = agentCardFor(db, bot, name);
		withCardSavepoint(db, "agent-waiting", () => addSystemComment(db, bot, target?.sourceKey ?? agentKey(bot, name), `agent closed; waiting on ${refs.length} open PR(s): ${refs.join(", ")}`, { dedup: true }));
	}
	const after = agentCardFor(db, bot, name);
	if (after) return { cardId: after.id, status: after.status };
	return typeof applied === "object" ? { cardId: applied.id } : {};
}

function readAgentEntry(db: SqliteDb, bot: string, name: string): AgentEntry | undefined {
	const row = db.prepare("SELECT body FROM agent_watches WHERE bot_slug = ? AND name = ?").get(bot, name);
	return row === undefined ? undefined : (JSON.parse(String(row.body)) as AgentEntry);
}

/** The `since` stamp of `(bot, name)` inside the caller's transaction, or `undefined` when absent. */
export function agentWatchSince(db: SqliteDb, bot: string, name: string): string | undefined {
	return readAgentEntry(db, bot, name)?.since;
}

/**
 * Mark a watched session gone (without RESULT `done`) inside the caller's transaction: when the stored entry
 * `(name, since)` exists, is not `closing`, has no `gone` mark, and `resultStatus !== "done"`, sets
 * `entry.gone = { at }` in its body, adds `"agent <name> gone without RESULT done"` as `"agent-probe"`,
 * and settles the agent card (gone branch). Otherwise makes no change. Returns the resulting card status.
 */
export function markGoneTx(db: SqliteDb, slug: string, name: string, since: string | undefined, resultStatus: string | undefined): { status?: CardStatus } {
	const entry = readAgentEntry(db, slug, name) as (AgentEntry & { gone?: { at: string } | boolean }) | undefined;
	if (!entry || entry.since !== since || entry.closing || entry.gone || resultStatus === "done") {
		const card = agentCardFor(db, slug, name);
		return card ? { status: card.status } : {};
	}
	const updated: AgentEntry & { gone: { at: string } } = { ...entry, gone: { at: stamp(new Date(), true) } };
	db.prepare("UPDATE agent_watches SET body = ? WHERE bot_slug = ? AND name = ?").run(JSON.stringify(updated), slug, name);
	const target = agentCardFor(db, slug, name);
	addSystemComment(db, "agent-probe", target?.sourceKey ?? agentKey(slug, name), `agent ${name} gone without RESULT done`);
	const settled = settleAgentCard(db, slug, name, { entry: updated as AgentEntry });
	return settled.status !== undefined ? { status: settled.status } : {};
}

/** `markGoneTx` in its own `withBotChange`: the delivery watchers see the change. */
export function markGone(store: InboxStore, name: string, since: string | undefined, resultStatus: string | undefined): { status?: CardStatus } {
	return withBotChange(store, (db) => markGoneTx(db, store.slug, name, since, resultStatus));
}

/** Upserts one agent watch for this bot; `append` moves an existing entry to the end (`ord = MAX + 1`). `card` binds that card to the watch before the card rule runs. */
export function putAgentWatch(store: InboxStore, entry: AgentEntry, opts?: { append?: boolean; card?: number }): { cardId?: number; status?: CardStatus; bindError?: string } {
	const body = JSON.stringify(entry);
	const name = String(entry.name);
	const conflict = opts?.append
		? "ON CONFLICT(bot_slug, name) DO UPDATE SET ord = excluded.ord, body = excluded.body"
		: "ON CONFLICT(bot_slug, name) DO UPDATE SET body = excluded.body";
	return withBotChange(store, (db) => {
		const prev = readAgentEntry(db, store.slug, name);
		const stopped = Boolean(entry.closing) && !prev?.closing;
		db.prepare(
			`INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, COALESCE((SELECT MAX(ord) + 1 FROM agent_watches WHERE bot_slug = ?), 0), ?) ${conflict}`,
		).run(store.slug, name, store.slug, body);
		let bindError: string | undefined;
		if (opts?.card !== undefined) {
			// The error is recorded and rethrown so withCardSavepoint rolls the whole bind back (a superseded holder
			// stays live) and logs; catching it here would RELEASE the savepoint and commit the half bind.
			withCardSavepoint(db, "agent-bind", () => {
				try {
					bindAgentCard(db, store.slug, opts.card!, store.slug, name, { activate: !entry.closing });
				} catch (e) {
					bindError = e instanceof Error ? e.message : String(e);
					throw e;
				}
			});
		}
		const settled = settleAgentCard(db, store.slug, name, { entry, stopped });
		return { ...settled, ...(bindError ? { bindError } : {}) };
	});
}

/**
 * Deletes the watch `name` for this bot. When `since` is given, deletes only if the stored entry's `since` equals it.
 * Returns whether a row was deleted.
 */
export function removeAgentWatch(store: InboxStore, name: string, since?: string): boolean {
	return withBotChange(store, (db) => {
		const r =
			since !== undefined
				? db.prepare("DELETE FROM agent_watches WHERE bot_slug = ? AND name = ? AND json_extract(body, '$.since') = ?").run(store.slug, name, since)
				: db.prepare("DELETE FROM agent_watches WHERE bot_slug = ? AND name = ?").run(store.slug, name);
		if (r.changes > 0) {
			settleAgentCard(db, store.slug, name, { entry: null, stopped: true });
			return true;
		}
		return false;
	});
}

/** Replaces all agent watches of this bot in one transaction, preserving list order via `ord`. */
export function replaceAgentWatches(store: InboxStore, entries: AgentEntry[]): void {
	withBotChange(store, (db) => {
		db.prepare("DELETE FROM agent_watches WHERE bot_slug = ?").run(store.slug);
		insertAgentWatches(db, store, entries);
	});
}

/** Bind `cardId` to `(bot, name)` inside the caller's transaction. A live, not-closing watch lifts an unheld card to working; a held, closing, or absent watch leaves the status. */
export function bindCardToAgent(db: SqliteDb, author: string, cardId: number, bot: string, name: string): { status: CardStatus; superseded?: number; lifted?: boolean } {
	const bound = bindAgentCard(db, author, cardId, bot, name, { activate: false });
	const entry = readAgentEntry(db, bot, name);
	let lifted = false;
	// The bound card keeps its own source key, so the lift is a status write on the card `agentCardFor` resolves, not an upsert of the agent key.
	if (entry && !entry.closing) {
		const card = agentCardFor(db, bot, name);
		const spec = agentCardSpec(bot, entry);
		if (card && card.hold !== null) {
			// Held cards are never lifted by bind.
		} else if ("gone" in entry && entry.gone) {
			// A gone watch binds the way the card rule keeps it: only an open PR lifts the bound card [I12].
			const openPrs = openPrCount(db, bot, name);
			const lift = keptCardStatus(agentCardAction(bot, entry, openPrs, card?.status, card?.hold), openPrs, card?.status, card?.hold);
			if (card && lift !== undefined && lift !== card.status) lifted = setAgentCardStatus(db, bot, card.id, lift);
		} else if (card && (card.status === "open" || card.status === "waiting" || (card.status === "done" && spec.eventKey !== card.sourceEventKey))) {
			lifted = setAgentCardStatus(db, bot, card.id, "working");
		}
	}
	const card = agentCardFor(db, bot, name);
	return { status: card?.status ?? bound.status, ...(bound.superseded !== undefined ? { superseded: bound.superseded } : {}), ...(lifted ? { lifted } : {}) };
}

/** One watched PR of this bot: one row of `pr_watches`. */
export interface PrWatch {
	repo: string;
	number: number;
	owner: string;
	note: string;
	added_at: string;
	closed_at: string | null;
	close_reason: string | null;
}

/** The fixed rule set an open PR watch applies before the place rules: an auto-review and a failed check become `do` rows owned by the watch's owner; a merge logs and closes the watch [D6]. */
export const PR_RULES: Rule[] = [
	{ when: { event: "review", actor: "auto-review" }, tag: "pr-review", action: "do" },
	{ when: { event: "check", state: ["FAILURE", "TIMED_OUT", "CANCELLED"] }, tag: "ci-failed", action: "do" },
	{ when: { event: "merged" }, tag: "pr-merged", action: "log" },
];

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** The canonical `rules.yaml` triple of one watched PR: the fixed rule set with `number` set and `owner` on the two `do` rules. */
export function canonicalTriple(n: number, owner: string): Array<Record<string, unknown>> {
	return PR_RULES.map((r) => ({
		when: { number: n, ...r.when },
		action: r.action,
		tag: r.tag,
		...(r.action === "do" ? { owner } : {}),
	}));
}

/** Whether `rules`, in list order, is exactly the canonical triple of `(n, owner)`: same shapes, no extra keys, `owner` equal on both `do` rules. */
export function isCanonicalTriple(rules: unknown[], n: number, owner: string): boolean {
	if (!owner || rules.length !== PR_RULES.length) return false;
	return rules.every((rule, i) => {
		if (!isObj(rule)) return false;
		const r = rule as Record<string, unknown>;
		const want = canonicalTriple(n, owner)[i];
		if (Object.keys(r).length !== Object.keys(want).length) return false;
		if (r.action !== want.action || r.tag !== want.tag || r.owner !== want.owner) return false;
		if (!isObj(r.when)) return false;
		const when = r.when as Record<string, unknown>;
		const wantWhen = want.when as Record<string, unknown>;
		if (Object.keys(when).length !== Object.keys(wantWhen).length) return false;
		return Object.entries(wantWhen).every(([k, v]) =>
			Array.isArray(v)
				? Array.isArray(when[k]) && (v as unknown[]).length === (when[k] as unknown[]).length && (v as unknown[]).every((x, idx) => String((when[k] as unknown[])[idx]) === String(x))
				: String(when[k]) === String(v),
		);
	});
}

/** One place's rule list, as the lift scan sees it: the canonical triples of the leading `when.number` rules, and every number rule that stays. */
export function scanPlace(items: unknown[], onLift?: (index: number) => void): { watches: Array<{ number: number; owner: string }>; left: Array<{ number: number; reason: string }> } {
	const numberAt = (item: unknown): number | undefined => {
		if (!isObj(item)) return undefined;
		const when = (item as Record<string, unknown>).when;
		if (!isObj(when)) return undefined;
		const n = (when as Record<string, unknown>).number;
		return n === undefined || n === null || n === "" ? undefined : Number(n);
	};
	// The lift only takes the maximal prefix of rules that all carry `when.number`: a number rule below a broad
	// rule keeps its place in the order, and classification after the lift must not change for it.
	let end = 0;
	while (end < items.length && numberAt(items[end]) !== undefined) end++;
	const groups = new Map<number, Array<{ item: unknown; index: number }>>();
	for (let i = 0; i < end; i++) {
		const n = numberAt(items[i]) as number;
		(groups.get(n) ?? groups.set(n, []).get(n)!).push({ item: items[i], index: i });
	}
	const watches: Array<{ number: number; owner: string }> = [];
	const left: Array<{ number: number; reason: string }> = [];
	for (const [n, group] of groups) {
		const first = group[0].item;
		const owner = isObj(first) ? String((first as Record<string, unknown>).owner ?? "") : "";
		if (isCanonicalTriple(group.map((g) => g.item), n, owner)) {
			watches.push({ number: n, owner });
			for (const g of group) onLift?.(g.index);
		} else left.push({ number: n, reason: "not the canonical watch rules" });
	}
	for (let i = end; i < items.length; i++) {
		const n = numberAt(items[i]);
		if (n !== undefined && !left.some((l) => l.number === n)) left.push({ number: n, reason: "a rule without `number` sits above it" });
	}
	return { watches, left };
}

/** The canonical per-PR triples of `rules.yaml`, each becoming one PR watch. */
function readLegacyPrWatches(store: InboxStore): Array<{ repo: string; number: number; owner: string; note: string }> {
	const file = store.file("rules.yaml");
	if (!existsSync(file)) return [];
	const github = readRulesFile(store).github;
	if (github === undefined) return [];
	if (!isObj(github)) throw new InboxError(`${file}: \`github\` must map place -> rules`);
	const out: Array<{ repo: string; number: number; owner: string; note: string }> = [];
	for (const [place, list] of Object.entries(github as Record<string, unknown>)) {
		if (!Array.isArray(list)) continue;
		for (const w of scanPlace(list).watches) out.push({ repo: place, number: w.number, owner: w.owner, note: "" });
	}
	return out;
}

/**
 * The one-time lift of canonical per-PR rule triples out of `rules.yaml` into `pr_watches`. A group lifts only
 * when it is exactly the three fixed rules above every broad rule of its place; every number rule that stays is
 * reported on stderr once, naming the place and the reason [D5, D6].
 */
export const PRS_KIND: KindSpec<Array<{ repo: string; number: number; owner: string; note: string }>> = {
	kind: "prs",
	locks: ["rules.yaml.lock"],
	sources: ["rules.yaml"],
	read: readLegacyPrWatches,
	insert: (db, store, payload) => {
		const st = db.prepare("INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at) VALUES (?, ?, ?, ?, ?, ?)");
		for (const w of payload) st.run(store.slug, w.repo, w.number, w.owner, w.note, stamp(new Date(), true));
		return { prs: payload.length };
	},
	rules: (doc) => {
		const lifted: string[] = [];
		const gh = doc.get("github", true);
		if (gh instanceof YAMLMap) {
			for (const pair of gh.items) {
				const seq = pair.value;
				if (!(seq instanceof YAMLSeq)) continue;
				const place = String(pair.key.value ?? pair.key);
				const drop = new Set<unknown>();
				const items = seq.items.map((it) => (it instanceof YAMLMap ? it.toJS(doc) : undefined));
				const scan = scanPlace(items, (i) => drop.add(seq.items[i]));
				for (const w of scan.watches) lifted.push(`github.${place}#${w.number}`);
				for (const l of scan.left) process.stderr.write(`left ${place}#${l.number} in rules.yaml: ${l.reason}\n`);
				if (drop.size > 0) seq.items = seq.items.filter((it) => !drop.has(it));
			}
		}
		return { lifted };
	},
};

registerKind(PRS_KIND);

const PR_COLS = "repo, number, owner, note, added_at, closed_at, close_reason";

/** The owner's PR watches, open first then closed, each in repo and number order, with the stored `pr_state`. */
export function ownerPrWatches(store: InboxStore, owner: string): Array<PrWatch & { pr_state: string | null }> {
	return readKind(store, PRS_KIND, [], (db) =>
		db
			.prepare(`SELECT ${PR_COLS}, pr_state FROM pr_watches WHERE bot_slug = ? AND owner = ? ORDER BY closed_at IS NOT NULL, repo, number`)
			.all(store.slug, owner)
			.map((r) => ({ ...toPrWatch(r), pr_state: r.pr_state === null || r.pr_state === undefined ? null : String(r.pr_state) })),
	);
}

const toPrWatch = (r: Record<string, unknown>): PrWatch => ({
	repo: String(r.repo),
	number: Number(r.number),
	owner: String(r.owner),
	note: String(r.note),
	added_at: String(r.added_at),
	closed_at: r.closed_at === null || r.closed_at === undefined ? null : String(r.closed_at),
	close_reason: r.close_reason === null || r.close_reason === undefined ? null : String(r.close_reason),
});

/** The bot's PR watches in repo and number order; closed ones only with `all`. */
export function listPrWatches(store: InboxStore, all = false): PrWatch[] {
	return readKind(store, PRS_KIND, [], (db) =>
		db
			.prepare(`SELECT ${PR_COLS} FROM pr_watches WHERE bot_slug = ?${all ? "" : " AND closed_at IS NULL"} ORDER BY repo, number`)
			.all(store.slug)
			.map(toPrWatch),
	);
}

const selectOpen = (db: SqliteDb, store: InboxStore, repo: string, number: number): PrWatch | undefined => {
	const row = db.prepare(`SELECT ${PR_COLS} FROM pr_watches WHERE bot_slug = ? AND repo = ? AND number = ? AND closed_at IS NULL`).get(store.slug, repo, number);
	return row === undefined ? undefined : toPrWatch(row);
};

/** The open watch of `(repo, number)`, or `undefined`. */
export function openPrWatch(store: InboxStore, repo: string, number: number): PrWatch | undefined {
	return readKind(store, PRS_KIND, undefined, (db) => selectOpen(db, store, repo, number));
}

/**
 * The open watch of `(repo, number)` for a dry run: read without the bot's one-time import, so a preview writes
 * nothing. A bot not yet imported has no watch rows, and its canonical triples still sit in rules.yaml, which
 * classifies the same way the lifted watch would.
 */
export function previewPrWatch(store: InboxStore, repo: string, number: number): PrWatch | undefined {
	return inboxErrors(() => withRead(store.root, undefined, (db) => selectOpen(db, store, repo, number), { busyTimeoutMs: store.busyTimeoutMs }));
}

/** Watch `(repo, number)` for `owner`: a closed watch of the same PR reopens. The repo must be a `github:` place in rules.yaml, or the poller would never see the PR. */
export function watchPr(store: InboxStore, repo: string, number: number, owner: string, note = ""): void {
	if (!Number.isInteger(number) || number <= 0) throw new InboxError(`PR number must be a positive whole number, got '${number}'`);
	const who = clean(owner);
	if (!who) throw new InboxError("owner must not be empty");
	if (!Object.keys(loadRules(store).github ?? {}).includes(repo)) throw new InboxError(`${repo} is not a github place in rules.yaml; add it there first`);
	inboxErrors(() =>
		withBotWrite(store, (db) => {
			const prevOwner = openWatchOwner(db, store.slug, repo, number);
			db.prepare(
				`INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at) VALUES (?, ?, ?, ?, ?, ?)
				 ON CONFLICT(bot_slug, repo, number) DO UPDATE SET owner = excluded.owner, note = excluded.note, added_at = excluded.added_at, closed_at = NULL, close_reason = NULL`,
			).run(store.slug, repo, number, who, clean(note), stamp(new Date(), true));
			withCardSavepoint(db, "pr-watch", () => addSystemComment(db, store.slug, agentCardFor(db, store.slug, who)?.sourceKey ?? agentKey(store.slug, who), `watching PR ${repo}#${number}`));
			// A PR watched after the agent closed re-opens the done gate: the card stays while this PR is open.
			settleAgentCard(db, store.slug, who, {});
			if (prevOwner !== undefined && prevOwner !== who) settleAgentCard(db, store.slug, prevOwner, {});
		}),
	);
}

/** The owner of the open watch of `(bot, repo, number)`, or `undefined` when none is open. */
function openWatchOwner(db: SqliteDb, bot: string, repo: string, number: number): string | undefined {
	const row = db.prepare("SELECT owner FROM pr_watches WHERE bot_slug = ? AND repo = ? AND number = ? AND closed_at IS NULL").get(bot, repo, number);
	return row === undefined ? undefined : String(row.owner);
}

/** Close the open watch of `(repo, number)`; `Error: no open watch for <repo>#<n>` when there is none. */
export function unwatchPr(store: InboxStore, repo: string, number: number): void {
	if (!Number.isInteger(number) || number <= 0) throw new InboxError(`PR number must be a positive whole number, got '${number}'`);
	inboxErrors(() => {
		const n = withBotWrite(store, (db) => {
			const owner = openWatchOwner(db, store.slug, repo, number);
			const changes = db
				.prepare("UPDATE pr_watches SET closed_at = ?, close_reason = 'unwatched' WHERE bot_slug = ? AND repo = ? AND number = ? AND closed_at IS NULL")
				.run(stamp(new Date(), true), store.slug, repo, number).changes;
			if (changes === 0 || owner === undefined) return 0;
			// The pr card is global: it closes only when no bot still watches the PR.
			if (db.prepare("SELECT 1 FROM pr_watches WHERE repo = ? AND number = ? AND closed_at IS NULL LIMIT 1").get(repo, number) === undefined) {
				withCardSavepoint(db, "pr-close", () => closeAutoCard(db, store.slug, prKey(repo, number)));
			}
			settleAgentCard(db, store.slug, owner, {});
			return changes;
		});
		if (n === 0) throw new InboxError(`no open watch for ${repo}#${number}`);
	});
}

/**
 * Close the open watch of `(repo, number)` inside the caller's transaction. Returns whether this call closed the row: only that call comments, closes the pr card and settles the agent card, so a repeat settles nothing twice.
 * The comment, the pr card close and the owner settle are raw writes with no savepoint: a failure throws out of this call, and the caller's transaction rolls the watch close back with them, so the next merge or poll retries the whole close.
 */
export function closePrWatch(db: SqliteDb, store: InboxStore, repo: string, number: number, reason: "merged" | "closed"): boolean {
	const owner = openWatchOwner(db, store.slug, repo, number);
	const changes = db.prepare("UPDATE pr_watches SET closed_at = ?, close_reason = ? WHERE bot_slug = ? AND repo = ? AND number = ? AND closed_at IS NULL").run(stamp(new Date(), true), reason, store.slug, repo, number).changes;
	if (changes !== 1 || owner === undefined) return false;
	const comment = reason === "merged" ? `PR ${repo}#${number} merged` : `PR ${repo}#${number} closed without merge`;
	addSystemComment(db, "github-prs", agentCardFor(db, store.slug, owner)?.sourceKey ?? agentKey(store.slug, owner), comment);
	closeAutoCard(db, store.slug, prKey(repo, number));
	applyAgentCard(db, store.slug, owner);
	return true;
}

/**
 * `wb pr merge` settle, after gh confirms the PR is MERGED: records the poller's own merged event (`mergedEvent`, built by the caller) through
 * `addEvent`, so the row and the watch close commit in one transaction, a `then pr-merged:` fires, and a later poll of the
 * same merge dedups on the key. Returns whether the watch closed, and its owner's agent card status after the settle.
 */
export function settleMergedPr(store: InboxStore, repo: string, number: number, ev: GhEvent): { closed: boolean; owner?: string; status?: CardStatus } {
	// The open watch is read before the event: it decides whether this merge closes a watch, and who owns the card to report.
	const watch = openPrWatch(store, repo, number);
	addEvent(store, { source: "github", place: ev.place, key: ev.key, subject: ev.subject, fields: ev.fields, note: ev.note, link: ev.link });
	if (watch === undefined) return { closed: false };
	const status = withRead(store.root, undefined, (db) => agentCardFor(db, store.slug, watch.owner)?.status, { busyTimeoutMs: store.busyTimeoutMs });
	return { closed: true, owner: watch.owner, status };
}

/** Snapshot fields fetched by `github-prs` poll; `undefined` preserves the stored column, `null` overwrites it with NULL. */
export interface PrSnapshot {
	number: number;
	prState?: string | null;
	ciState?: string | null;
	reviewVerdict?: string | null;
	headSha?: string | null;
}

const SNAPSHOT_COLUMNS = [
	["prState", "pr_state"],
	["ciState", "ci_state"],
	["reviewVerdict", "review_verdict"],
	["headSha", "head_sha"],
] as const;

/**
 * The open watches of PR `(repo, number)` whose owner's agent card is working or waiting, inside the caller's transaction
 * [R18]. The card is the one `agentCardFor` resolves, so a card bound by key or by `agent_name` both count.
 */
export function liveAlertOwners(db: SqliteDb, repo: string, n: number): Array<{ bot: string; owner: string }> {
	const rows = db
		.prepare("SELECT bot_slug, owner FROM pr_watches WHERE repo = ? AND number = ? AND closed_at IS NULL ORDER BY bot_slug, owner")
		.all(repo, n);
	return rows.flatMap((r) => {
		const bot = String(r.bot_slug);
		const owner = String(r.owner);
		const card = agentCardFor(db, bot, owner);
		return card?.status === "working" || card?.status === "waiting" || card?.status === "needs_you" ? [{ bot, owner }] : [];
	});
}

/** Whether any bot still has an open watch for `(repo, number)`. */
export function hasOpenPrWatch(db: SqliteDb, repo: string, number: number): boolean {
	return db.prepare("SELECT 1 FROM pr_watches WHERE repo = ? AND number = ? AND closed_at IS NULL LIMIT 1").get(repo, number) !== undefined;
}

/**
 * Cache fetched PR snapshot fields onto existing `pr_watches` rows (open or closed). Never inserts. Each snapshot
 * that matched a watch then applies the PR card rule to the PR's shown row — the row `prSnapshotFor` selects
 * across all bots, since the card is global — in a savepoint, on every sync: a card missed by an earlier failed
 * write is written by the next one. The card is written as the shown row's bot, the same bot reconcile names [R6, D6, D20].
 */
export function syncPrSnapshots(store: InboxStore, repo: string, snaps: PrSnapshot[], at = new Date()): number {
	if (snaps.length === 0) return 0;
	const syncedAt = stamp(at, true);
	return inboxErrors(() =>
		withBotWrite(store, (db) => {
			let changed = 0;
			for (const s of snaps) {
				const fetched = SNAPSHOT_COLUMNS.filter(([field]) => s[field] !== undefined);
				const sets = [...fetched.map(([, column]) => `${column} = ?`), "synced_at = ?"].join(", ");
				const n = db
					.prepare(`UPDATE pr_watches SET ${sets} WHERE bot_slug = ? AND repo = ? AND number = ?`)
					.run(...fetched.map(([field]) => s[field] ?? null), syncedAt, store.slug, repo, s.number).changes;
				if (n === 0) continue;
				changed += n;
				if (s.prState === "MERGED" || s.prState === "CLOSED") closePrWatch(db, store, repo, s.number, s.prState === "MERGED" ? "merged" : "closed");
				// The card is global: the PR's shown row across all bots decides, and its bot writes, so this bot's sparse poll cannot close what another bot's rich row keeps open.
				const shown = prSnapshotFor(db, repo, s.number)!;
				withCardSavepoint(db, "pr", () => {
					const action = prAlertAction(
						shown.botSlug,
						repo,
						{ number: s.number, prState: shown.prState, ciState: shown.ciState, reviewVerdict: shown.reviewVerdict, headSha: shown.headSha, owner: shown.owner },
						alertOwners(db, repo, s.number),
					);
					if ("close" in action) closeAutoCard(db, shown.botSlug, prKey(repo, s.number), undefined, action.close);
					else if (!hasOpenPrWatch(db, repo, s.number)) return;
					else if ("absorb" in action) absorbPrAlerts(db, action.absorb);
					else upsertAutoCard(db, shown.botSlug, action.upsert);
				});
			}
			return changed;
		}),
	);
}
