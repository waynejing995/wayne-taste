/**
 * `board`: the local board command line — create, list, show, update and comment over state/board.ts (see ../bin/wb).
 *
 * Every command returns its stdout text. A usage or data error throws BoardError: `main` prints `Error: <message>` on
 * stderr and exits 1, and nothing is written, because every argument is checked before the write transaction opens.
 * A mutation commits first and rings each target's doorbell after: a ring never changes the exit status, since the wake
 * row is already durable and the target's next tick delivers it.
 */
import type { DatabaseSync } from "node:sqlite";
import { BotConfigError, botsRoot, findBot, listBots, slugForCwd } from "../bots/registry.ts";
import { storeForBot } from "../inbox/cli/store.ts";
import { type RingOutcome, ringBell } from "./bell.ts";
import { localStamp, resolveWake } from "./wake-time.ts";
import { drainInbound, reconcileAutoCards } from "../state/auto-cards.ts";
import { withWrite } from "../state/db.ts";
import { addCommentTx, BoardError, CARD_KINDS, CARD_STATUSES, closeAutoCard, type CardKind, type CardStatus, type Change, createCard, inImmediate, listCards, openBoard, showCard, updateCardTx, upsertAutoCard, type WakeChange, wakeDelivered } from "../state/board.ts";
import { bindCardToAgent, ownerPrWatches } from "../state/watches.ts";

const BUSY_TIMEOUT_MS = 5000;

/** Slugs of bots whose config loaded. A broken config is skipped, same as every other board verb. */
function botSlugs(): Set<string> {
	return new Set(listBots().flatMap((b) => (b instanceof BotConfigError ? [] : [b.slug])));
}
const FORMAT_TIP = "Tip: for --summary and comment bodies, prefer a short '[HH:MM]' header plus Markdown bullets ('- ...' per status/PR/blocker/next step) over one long line.";
const USAGE = `Usage: wb board COMMAND [ARGS]... [OPTIONS]\n\nCommands: create, ls, show, update, comment, wait, auto\n\n${FORMAT_TIP}`;

interface OptSpec {
	/** Takes no value; present means "true". */
	flag?: boolean;
	/** Each occurrence appends; without it the last occurrence wins. */
	repeat?: boolean;
}
interface Parsed {
	args: string[];
	opts: Map<string, string[]>;
}
interface Verb {
	/** Positional names; a trailing `...` takes the rest (at least one), `...?` zero or more. */
	args: string[];
	opts: Record<string, OptSpec>;
	run: (p: Parsed, ctx?: { bot?: string }) => string | Promise<string>;
}
type Write = (db: DatabaseSync, bots: ReadonlySet<string>, author: string) => { head: string; change: Change<unknown> };
type MultiWrite = (db: DatabaseSync, bots: ReadonlySet<string>, author: string) => { heads: string[]; changes: Array<Change<unknown>> };

function parse(verb: string, spec: Verb, argv: string[]): Parsed {
	const out: Parsed = { args: [], opts: new Map() };
	let endOfOptions = false;
	for (let i = 0; i < argv.length; i++) {
		const word = argv[i]!;
		if (endOfOptions || !word.startsWith("--")) {
			out.args.push(word);
			continue;
		}
		if (word === "--") {
			endOfOptions = true;
			continue;
		}
		const eq = word.indexOf("=");
		const key = word.slice(2, eq < 0 ? undefined : eq);
		const def = Object.hasOwn(spec.opts, key) ? spec.opts[key] : undefined;
		if (!def) throw new BoardError(`No such option: --${key} (board ${verb})`);
		let value: string;
		if (def.flag) {
			if (eq >= 0) throw new BoardError(`Option '--${key}' takes no value.`);
			value = "true";
		} else if (eq >= 0) {
			value = word.slice(eq + 1);
		} else {
			const next = argv[++i];
			if (next === undefined) throw new BoardError(`Option '--${key}' requires an argument.`);
			value = next;
		}
		out.opts.set(key, def.repeat ? [...(out.opts.get(key) ?? []), value] : [value]);
	}
	const names = spec.args;
	const last = names.at(-1);
	const optionalVariadic = last?.endsWith("...?") ?? false;
	const variadic = optionalVariadic || (last?.endsWith("...") ?? false);
	const min = optionalVariadic ? names.length - 1 : names.length;
	if (out.args.length < min || (!variadic && out.args.length > names.length)) {
		throw new BoardError(
			`board ${verb} takes ${variadic ? "at least " : ""}${min} argument(s): ${names.join(" ") || "none"}, got ${out.args.length}`,
		);
	}
	return out;
}

const opt = (p: Parsed, key: string): string | undefined => p.opts.get(key)?.at(-1);

/** `--link` replaces the list. One empty value clears it (like `--watchers ""`); any other empty value is a usage error. Absent means leave unchanged. */
function linksOf(p: Parsed): string[] | undefined {
	const values = p.opts.get("link");
	if (values === undefined) return undefined;
	if (values.length === 1 && values[0] === "") return [];
	if (values.some((v) => v === "")) throw new BoardError("an empty --link is only valid alone, to clear links");
	return values;
}

function statusOf(raw: string | undefined): CardStatus | undefined {
	if (raw === undefined) return undefined;
	if (!(CARD_STATUSES as readonly string[]).includes(raw)) throw new BoardError(`unknown status ${raw}`);
	return raw as CardStatus;
}

function kindOf(raw: string | undefined): CardKind | undefined {
	if (raw === undefined) return undefined;
	if (!(CARD_KINDS as readonly string[]).includes(raw)) throw new BoardError(`unknown kind ${raw}`);
	return raw as CardKind;
}

const AGENT_FIELDS = ["mux", "host", "pane", "phase", "since"] as const;

function agentLine(name: string | null, agent: { botSlug: string; body: Record<string, unknown> } | null): string {
	if (name === null) return "agent: -";
	if (agent === null) return `agent: ${name} (not watched)`;
	const fields = AGENT_FIELDS.filter((key) => Object.hasOwn(agent.body, key)).map((key) => `${key}=${agent.body[key]}`);
	return `agent: ${name} [watched by ${agent.botSlug}: ${fields.join(" ")}]`;
}

function prLine(
	ref: string | null,
	pr: { state: string | null; ci: string | null; review: string | null; headSha: string | null; syncedAt: string | null } | null,
): string {
	if (ref === null) return "pr: -";
	if (pr === null) return `pr: ${ref} (not watched)`;
	return `pr: ${ref} [${pr.state ?? "-"} · ci ${pr.ci ?? "-"} · review ${pr.review ?? "-"} · synced ${pr.syncedAt ?? "-"}]`;
}

function cardId(raw: string): number {
	if (!/^[1-9][0-9]*$/.test(raw)) throw new BoardError(`card id must be a positive number, got '${raw}'`);
	return Number(raw);
}

function openWriter(): DatabaseSync {
	const db = openBoard({ busyTimeoutMs: BUSY_TIMEOUT_MS, create: true });
	if (db === undefined) throw new Error("openBoard(create: true) returned no database");
	return db;
}

async function ringTarget(target: string): Promise<RingOutcome | undefined> {
	try {
		return await ringBell(target);
	} catch (e) {
		process.stderr.write(`wake ${target}: doorbell failed: ${e instanceof Error ? e.message : String(e)}\n`);
		return undefined;
	}
}

function wakeLine(db: DatabaseSync, eventId: number, target: string, outcome: RingOutcome | undefined): string {
	if ((outcome?.kind === "answered" && outcome.reply.delivered.includes(eventId)) || wakeDelivered(db, eventId, target)) {
		return "delivered";
	}
	if (outcome?.kind === "offline") return "queued (offline)";
	if (outcome?.kind === "answered" && outcome.reply.state === "busy") return "queued (busy)";
	if (outcome?.kind === "answered" && outcome.reply.state === "compacting") return "queued (compacting)";
	return "queued (no answer)";
}

function resolveAuthor(p: Parsed, ctx?: { bot?: string }): string {
	return opt(p, "author") ?? ctx?.bot ?? slugForCwd(process.cwd()) ?? (process.env.WAYNE_BOT || "human");
}

/** A mutation: commit, then print the result(s), ignored mentions, and one wake line per target. */
async function commitMulti(p: Parsed, write: MultiWrite, ctx?: { bot?: string }): Promise<string> {
	const author = resolveAuthor(p, ctx);
	const bots = botSlugs();
	const db = openWriter();
	try {
		const { heads, changes } = write(db, bots, author);
		const ignored = [...new Set(changes.flatMap((c) => c.ignoredMentions))];
		const lines = [...heads, ...ignored.map((n) => `ignored @${n} (not a bot)`)];
		const events = changes.filter((c): c is Change<unknown> & { eventId: number } => c.eventId !== null);
		const targets = [...new Set(events.flatMap((e) => e.targets))];
		if (targets.length) {
			const outcomes = await Promise.all(targets.map(ringTarget));
			targets.forEach((t, i) => {
				const eventId = events.filter((e) => e.targets.includes(t)).at(-1)!.eventId;
				lines.push(`wake ${t}: ${wakeLine(db, eventId, t, outcomes[i])}`);
			});
		}
		return lines.join("\n");
	} finally {
		db.close();
	}
}

function commit(p: Parsed, write: Write, ctx?: { bot?: string }): Promise<string> {
	return commitMulti(
		p,
		(db, bots, author) => {
			const { head, change } = write(db, bots, author);
			return { heads: [head], changes: [change] };
		},
		ctx,
	);
}

function wakeOf(p: Parsed): WakeChange | undefined {
	const at = opt(p, "wake-at");
	const cron = opt(p, "wake-cron");
	const note = opt(p, "wake-note");
	const clear = opt(p, "wake-clear") !== undefined;
	if (clear) {
		if (at !== undefined || cron !== undefined || note !== undefined) {
			throw new BoardError("--wake-clear cannot be combined with --wake-at, --wake-cron or --wake-note");
		}
		return { clear: true };
	}
	if (at !== undefined || cron !== undefined) {
		const set = resolveWake({ at, cron }, new Date());
		return note !== undefined ? { set, note } : { set };
	}
	if (note !== undefined) return { note };
	return undefined;
}

function wakeWhen(wakeAt: string, wakeCron: string | null): string {
	return `${localStamp(wakeAt)}${wakeCron ? ` (cron ${wakeCron})` : ""}`;
}

function wakeOutputLine(card: { wakeAt: string | null; wakeCron: string | null }): string {
	return card.wakeAt === null ? "wake cleared" : `wake ${wakeWhen(card.wakeAt, card.wakeCron)}`;
}

function wakeShowLines(card: { wakeAt: string | null; wakeCron: string | null; wakeNote: string | null }): string[] {
	const head = card.wakeAt === null ? "wake: -" : `wake: ${wakeWhen(card.wakeAt, card.wakeCron)}`;
	return card.wakeNote !== null ? [head, `wake note: ${card.wakeNote}`] : [head];
}

function wakeListSuffix(card: { wakeAt: string | null; wakeCron: string | null }): string {
	if (card.wakeAt === null) return "";
	return `  wake ${localStamp(card.wakeAt).slice(5)}${card.wakeCron !== null ? " (cron)" : ""}`;
}

function create(p: Parsed, ctx?: { bot?: string }): Promise<string> {
	const input = {
		title: p.args[0],
		owner: opt(p, "owner"),
		watchers: opt(p, "watchers")?.split(",").map((s) => s.trim()).filter((s) => s !== ""),
		links: linksOf(p),
		summary: opt(p, "summary"),
		status: statusOf(opt(p, "status")),
		kind: kindOf(opt(p, "kind")),
		agentName: opt(p, "agent"),
		prRef: opt(p, "pr"),
		wake: wakeOf(p),
	};
	return commitMulti(
		p,
		(db, bots, author) => {
			const change = createCard(db, bots, author, input);
			const heads = [`created #${change.result.id}`];
			if (change.result.wakeAt !== null) heads.push(wakeOutputLine(change.result));
			return { heads, changes: [change] };
		},
		ctx,
	);
}

function list(p: Parsed): string {
	const status = statusOf(opt(p, "status"));
	const kind = kindOf(opt(p, "kind"));
	const db = openBoard({ busyTimeoutMs: BUSY_TIMEOUT_MS, create: false });
	if (db === undefined) return "no board yet";
	try {
		const cards = listCards(db, { status, owner: opt(p, "owner"), kind, all: opt(p, "all") !== undefined });
		return cards.map((c) => `#${c.id}  ${c.status}  ${c.kind}  ${c.owner ?? "-"}  ${c.title}${wakeListSuffix(c)}`).join("\n");
	} finally {
		db.close();
	}
}

function agentPrLines(owner: string | null, agentName: string | null, sourceKey: string | null): string[] {
	if (sourceKey?.startsWith("pr:") || agentName === null) return [];
	// An `agent:<bot>:<name>` card names its agent in the key, which survives an owner reassignment; a bound card
	// resolves from owner + agentName, and only when the owner is a bot slug. Anything else has no prs block, and a
	// non-bot owner must not reach `findBot`.
	const keyed = sourceKey?.startsWith("agent:") ? sourceKey.split(":") : [];
	const bot = keyed.length === 3 ? keyed[1] : owner;
	const name = keyed.length === 3 ? keyed[2] : agentName;
	if (!bot || !botSlugs().has(bot)) return [];
	const watches = ownerPrWatches(storeForBot(findBot(bot)), name!);
	return watches.length
		? ["prs:", ...watches.map((w) => `  ${w.repo}#${w.number} ${w.closed_at === null ? "open" : (w.close_reason ?? "closed")} ${w.pr_state ?? "-"}`)]
		: ["prs: none"];
}

function show(p: Parsed): string {
	const id = cardId(p.args[0]);
	const db = openBoard({ busyTimeoutMs: BUSY_TIMEOUT_MS, create: false });
	if (db === undefined) throw new BoardError(`no card #${id}`);
	try {
		const { card, comments, pending, agent, pr } = showCard(db, id);
		const lines = [
			`#${card.id} ${card.title}`,
			`status: ${card.status}`,
			...(card.hold === null ? [] : [`held by: ${card.hold}`]),
			`kind: ${card.kind}`,
			`owner: ${card.owner ?? "-"}`,
			`watchers: ${card.watchers.join(", ") || "-"}`,
			`links: ${card.links.join(", ") || "-"}`,
			`summary: ${card.summary || "-"}`,
			agentLine(card.agentName, agent),
			...agentPrLines(card.owner, card.agentName, card.sourceKey),
			prLine(card.prRef, pr),
			...wakeShowLines(card),
			...(card.sourceKey === null ? [] : [`source: ${card.sourceKey}`]),
			`created ${card.createdAt} by ${card.createdBy}`,
			`updated ${card.updatedAt}`,
			comments.length ? "comments:" : "comments: none",
			...comments.map((c) => `#${c.id} ${c.author} ${c.createdAt}: ${c.body}`),
			pending.length ? "pending wakes:" : "pending wakes: none",
			...pending.map((w) => `${w.targetBot} (event ${w.eventId})`),
		];
		return lines.join("\n");
	} finally {
		db.close();
	}
}

function update(p: Parsed, ctx?: { bot?: string }): Promise<string> {
	const id = cardId(p.args[0]);
	const agentOpt = opt(p, "agent");
	const bindable = agentOpt !== undefined && agentOpt !== "";
	const wake = wakeOf(p);
	const input = {
		title: opt(p, "title"),
		status: statusOf(opt(p, "status")),
		owner: opt(p, "owner"),
		watchers: opt(p, "watchers")?.split(",").map((s) => s.trim()).filter((s) => s !== ""),
		links: linksOf(p),
		summary: opt(p, "summary"),
		kind: kindOf(opt(p, "kind")),
		agentName: bindable ? undefined : agentOpt,
		prRef: opt(p, "pr"),
		wake,
	};
	return commitMulti(
		p,
		(db, bots, author) =>
			inImmediate(db, () => {
				const change = updateCardTx(db, bots, author, id, input);
				const heads = [`updated #${change.result.id}`];
				const owner = change.result.owner;
				if (bindable) {
					if (owner !== null && bots.has(owner)) {
						const bound = bindCardToAgent(db, author, id, owner, agentOpt);
						heads.push(`bound #${id} to agent:${owner}:${agentOpt} (${bound.status})${bound.superseded !== undefined ? `, superseded #${bound.superseded}` : ""}`);
					} else {
						updateCardTx(db, bots, author, id, { agentName: agentOpt });
					}
				}
				if (wake !== undefined) heads.push(wakeOutputLine(change.result));
				return { heads, changes: [change] };
			}),
		ctx,
	);
}

function comment(p: Parsed, ctx?: { bot?: string }): Promise<string> {
	const id = cardId(p.args[0]);
	const body = p.args.slice(1).join(" ");
	return commit(
		p,
		(db, bots, author) => {
			const change = inImmediate(db, () => addCommentTx(db, bots, author, id, body));
			return { head: `comment #${change.result.id} on #${id}`, change };
		},
		ctx,
	);
}

function waitCmd(p: Parsed, ctx?: { bot?: string }): Promise<string> {
	const id = cardId(p.args[0]);
	const hasQuestion = p.args.length > 1;
	const question = p.args.slice(1).join(" ");
	return commitMulti(
		p,
		(db, bots, author) =>
			inImmediate(db, () => {
				const statusChange = updateCardTx(db, bots, author, id, { status: "needs_you" });
				const changes: Array<Change<unknown>> = [statusChange];
				if (hasQuestion) changes.push(addCommentTx(db, bots, author, id, question));
				return { heads: [`needs_you #${id}`], changes };
			}),
		ctx,
	);
}

/** The author of an automatic card: `--author`, else ctx.bot, else cwd bot, else `$WAYNE_BOT`, else `human`. It must be an existing bot, and it owns the card. */
function autoAuthor(p: Parsed, bots: ReadonlySet<string>, ctx?: { bot?: string }): string {
	const author = resolveAuthor(p, ctx);
	if (!bots.has(author)) throw new BoardError(`author ${author} is not a bot`);
	return author;
}

function autoUpsert(p: Parsed, ctx?: { bot?: string }): string {
	const kind = kindOf(opt(p, "kind"));
	const status = statusOf(opt(p, "status"));
	if (kind === undefined) throw new BoardError("auto upsert requires --kind");
	if (status === undefined || (status !== "open" && status !== "working" && status !== "waiting" && status !== "needs_you")) {
		throw new BoardError(`auto card status must be open, working, waiting, or needs_you, got ${status ?? ""}`);
	}
	const title = opt(p, "title");
	const key = opt(p, "key");
	const event = opt(p, "event");
	if (!title?.trim() || !key?.trim() || !event?.trim()) throw new BoardError("auto upsert requires --key, --event and --title");
	const bots = botSlugs();
	const author = autoAuthor(p, bots, ctx);
	const db = openWriter();
	try {
		const result = inImmediate(db, () =>
			upsertAutoCard(db, author, {
				sourceKey: key,
				eventKey: event,
				title,
				kind,
				status,
				owner: author,
				summary: opt(p, "summary"),
				links: linksOf(p) ?? [],
			}),
		);
		return `auto ${result.outcome} #${result.id} ${key}`;
	} finally {
		db.close();
	}
}

function autoClose(p: Parsed, ctx?: { bot?: string }): string {
	const key = opt(p, "key");
	if (!key?.trim()) throw new BoardError("auto close requires --key");
	const bots = botSlugs();
	const author = autoAuthor(p, bots, ctx);
	const db = openWriter();
	try {
		return inImmediate(db, () => closeAutoCard(db, author, key)) ? `auto closed ${key}` : `auto unchanged ${key}`;
	} finally {
		db.close();
	}
}

function autoSync(p: Parsed): string {
	const root = botsRoot();
	const dryRun = opt(p, "dry-run") !== undefined;
	// The writer migrates the file first, so a pre-v3 file is drained and reconciled as v3, never read as missing tables [F1].
	if (!dryRun) withWrite(root, () => {});
	const drained = dryRun ? [] : drainInbound(root);
	return [...drained, ...reconcileAutoCards(root, { dryRun })].join("\n");
}

const AUTHOR: Record<string, OptSpec> = { author: {} };
const VERBS: Record<string, Verb> = {
	create: {
		args: ["title"],
		opts: { owner: {}, watchers: {}, link: { repeat: true }, summary: {}, status: {}, kind: {}, agent: {}, pr: {}, "wake-at": {}, "wake-cron": {}, "wake-note": {}, ...AUTHOR },
		run: create,
	},
	ls: { args: [], opts: { status: {}, owner: {}, kind: {}, all: { flag: true }, ...AUTHOR }, run: list },
	show: { args: ["id"], opts: { ...AUTHOR }, run: show },
	update: {
		args: ["id"],
		opts: { title: {}, status: {}, owner: {}, watchers: {}, link: { repeat: true }, summary: {}, kind: {}, agent: {}, pr: {}, "wake-at": {}, "wake-cron": {}, "wake-note": {}, "wake-clear": { flag: true }, ...AUTHOR },
		run: update,
	},
	comment: { args: ["id", "body..."], opts: { ...AUTHOR }, run: comment },
	wait: { args: ["id", "question...?"], opts: { ...AUTHOR }, run: waitCmd },
	auto: {
		args: ["sub"],
		opts: { key: {}, event: {}, title: {}, kind: {}, status: {}, summary: {}, link: { repeat: true }, "dry-run": { flag: true }, ...AUTHOR },
		run: (p, ctx) => {
			const sub = p.args[0];
			if (sub === "upsert") return autoUpsert(p, ctx);
			if (sub === "close") return autoClose(p, ctx);
			if (sub === "drain") return drainInbound(botsRoot()).join("\n");
			if (sub === "sync") return autoSync(p);
			throw new BoardError(`No such command 'auto ${sub ?? ""}'.\n\n${USAGE}`);
		},
	},
};

function verbUsage(verb: string, spec: Verb): string {
	const args = spec.args
		.map((a) => (a.endsWith("...?") ? `[${a.slice(0, -4).toUpperCase()}...]` : a.endsWith("...") ? `${a.slice(0, -3).toUpperCase()}...` : a.toUpperCase()))
		.join(" ");
	const opts = Object.keys(spec.opts).map((k) => `--${k}${spec.opts[k]!.flag ? "" : " TEXT"}`);
	const tip = (verb === "create" || verb === "update" || verb === "comment") ? `\n\n${FORMAT_TIP}` : "";
	return `Usage: wb board ${verb}${args ? ` ${args}` : ""}${opts.length ? ` [${opts.join("] [")}]` : ""}${tip}`;
}

function wantsHelp(rest: string[], specs: Record<string, OptSpec>): boolean {
	for (let i = 0; i < rest.length; i++) {
		const w = rest[i]!;
		if (w === "--") return false;
		if (w === "--help" || w === "-h") return true;
		if (w.startsWith("--") && !w.includes("=")) {
			const key = w.slice(2);
			const def = Object.hasOwn(specs, key) ? specs[key] : undefined;
			if (def && !def.flag) i++;
		}
	}
	return false;
}

/** Run one command line; the stdout text, or a thrown BoardError. */
export async function board(argv: string[], ctx?: { bot?: string }): Promise<string> {
	const [verb, ...rest] = argv;
	if (verb === undefined || verb === "--help" || verb === "-h") return USAGE;
	if (!Object.hasOwn(VERBS, verb)) throw new BoardError(`No such command '${verb}'.\n\n${USAGE}`);
	const spec = VERBS[verb]!;
	if (wantsHelp(rest, spec.opts)) return verbUsage(verb, spec);
	return await spec.run(parse(verb, spec, rest), ctx);
}

export async function main(argv: string[], ctx?: { bot?: string }): Promise<number> {
	try {
		const out = await board(argv, ctx);
		if (out) process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
		return 0;
	} catch (e) {
		if (e instanceof BoardError) {
			process.stderr.write(`Error: ${e.message}\n`);
			return 1;
		}
		throw e;
	}
}
