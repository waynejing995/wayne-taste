/**
 * Injects the bound home bot's rules digest (unexpired decision facts + open watches) and due hints on
 * `before_agent_start`, once per session or rule change, and acknowledges sent hints from session branch entries.
 * Only acts in the main interactive session bound to a home bot; errors warn and fail open.
 */
import { createHash } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { BotProfile } from "../bots/registry.ts";
import { openCardsFor } from "../state/board.ts";
import { withRead } from "../state/db.ts";
import { ackHints, dueHints } from "../state/hints.ts";
import { listAgentWatches, listPrWatches } from "../state/watches.ts";
import { readFacts, type Fact } from "./cli/facts.ts";
import { stamp } from "./cli/ledger.ts";
import { storeForBot, type InboxStore } from "./cli/store.ts";

const RULES_MAX_CHARS = 3200;
const LINE_MAX_CHARS = 240;
const WATCHES_MAX_CHARS = 800;
const HINTS_MAX_CHARS = 2000;
const CARDS_MAX_CHARS = 1200;

export interface RenderedContext {
	content: string;
	rulesText: string;
	watchesText: string;
	cardsText: string;
	hintsText: string;
	rulesDigest?: string;
	hints: Array<{ id: number; dueAt: string }>;
}

const factsCache = new Map<string, { mtimeMs: number; size: number; facts: Fact[] }>();

function readFactsCached(store: InboxStore): Fact[] {
	const file = store.file("facts.md");
	if (!existsSync(file)) {
		factsCache.delete(file);
		return [];
	}
	const st = statSync(file);
	const cached = factsCache.get(file);
	if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) return cached.facts;
	const facts = readFacts(store);
	factsCache.set(file, { mtimeMs: st.mtimeMs, size: st.size, facts });
	return facts;
}

function capLines(header: string, lines: string[], maxChars: number, tailFor: (kept: number, total: number) => string): { text: string; keptCount: number } {
	if (lines.length === 0) return { text: "", keptCount: 0 };
	const full = [header, ...lines].join("\n");
	if (full.length <= maxChars) return { text: full, keptCount: lines.length };

	const kept: string[] = [];
	for (const line of lines) {
		const candidate = [header, ...kept, line, tailFor(kept.length + 1, lines.length)].join("\n");
		if (candidate.length > maxChars) break;
		kept.push(line);
	}
	const text = [header, ...kept, tailFor(kept.length, lines.length)].join("\n");
	return { text: text.length <= maxChars ? text : text.slice(0, maxChars), keptCount: kept.length };
}

function renderDecisions(store: InboxStore, now: Date): string {
	const today = stamp(now).slice(0, 10);
	const decisions = readFactsCached(store)
		.filter((f) => f.kind === "decision" && (!f.expires || f.expires >= today))
		.sort((a, b) => (b.updated > a.updated ? 1 : b.updated < a.updated ? -1 : 0));
	if (decisions.length === 0) return "";
	const lines = decisions.map((f) => {
		const firstLine = f.text.split(/\r?\n/, 1)[0] ?? "";
		const summary = firstLine.length > LINE_MAX_CHARS ? `${firstLine.slice(0, LINE_MAX_CHARS - 1)}…` : firstLine;
		return `- [${f.key}] ${summary}`;
	});
	return capLines(
		"Decisions:",
		lines,
		RULES_MAX_CHARS,
		(kept, total) => `… ${kept} of ${total} decisions shown; inbox facts lists all`,
	).text;
}

function renderWatches(store: InboxStore): string {
	const lines = [
		...listPrWatches(store).map((w) => `PR ${w.repo}#${w.number} → ${w.owner}`),
		...listAgentWatches(store).map((a) => `agent ${a.name} (${a.mux})`),
	];
	if (lines.length === 0) return "";
	return capLines("Watches:", lines, WATCHES_MAX_CHARS, (kept, total) => `… ${kept} of ${total} watches shown`).text;
}

/** Open and waiting cards this bot owns or nobody owns, newest first. No board tables reads as none. */
export function renderCards(store: InboxStore): string {
	const cards = withRead(store.root, [], (db) => {
		try {
			return openCardsFor(db, store.slug);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			if (/no such table/i.test(msg)) return [];
			throw e;
		}
	}, { busyTimeoutMs: store.busyTimeoutMs });
	if (cards.length === 0) return "";
	const lines = cards.map((card) => {
		const title = card.title.length > LINE_MAX_CHARS ? `${card.title.slice(0, LINE_MAX_CHARS - 1)}…` : card.title;
		return `- #${card.id} [${card.status}/${card.kind}] ${title}`;
	});
	return capLines(
		"Open Board cards:",
		lines,
		CARDS_MAX_CHARS,
		(kept, total) => `… ${kept} of ${total} cards shown; wb board ls lists all`,
	).text;
}

/** Renders the rules/watches digest and due hints sections for `store` at `now`. */
export function renderContext(
	store: InboxStore,
	now: Date,
	lastDigest: string | undefined,
	sentHints: ReadonlySet<string> = new Set(),
): RenderedContext | undefined {
	const rulesText = renderDecisions(store, now);
	const watchesText = renderWatches(store);
	const cardsText = renderCards(store);
	const cliLine = `Bot CLI: wb --bot ${store.slug} <noun> <verb> (wb --help lists all)`;
	const combinedRules = [cliLine, rulesText, watchesText, cardsText].filter(Boolean).join("\n\n");
	const digest = combinedRules ? createHash("sha256").update(combinedRules).digest("hex") : undefined;
	const rulesChanged = digest !== undefined && digest !== lastDigest;

	const due = dueHints(store, now).filter((h) => !sentHints.has(`${h.id}@${h.dueAt}`));
	let hintsText = "";
	let includedHints: Array<{ id: number; dueAt: string }> = [];
	if (due.length > 0) {
		const header = "Hints:";
		const hintLines = due.map((h) => `- [hint ${h.key}] ${h.text}`);
		const res = capLines(header, hintLines, HINTS_MAX_CHARS, (kept, total) => `… ${kept} of ${total} hints shown`);
		if (res.keptCount === 0) {
			// Single oversized hint: clamp so it still fits the 2,000-char cap and gets delivered once.
			const tail = due.length > 1 ? `\n… 1 of ${due.length} hints shown` : "";
			const budget = HINTS_MAX_CHARS - header.length - 1 - tail.length - 1;
			hintsText = `${header}\n${hintLines[0].slice(0, Math.max(0, budget))}…${tail}`;
			includedHints = [{ id: due[0].id, dueAt: due[0].dueAt }];
		} else {
			hintsText = res.text;
			includedHints = due.slice(0, res.keptCount).map((h) => ({ id: h.id, dueAt: h.dueAt }));
		}
	}

	const parts: string[] = [];
	if (rulesChanged && combinedRules) parts.push(combinedRules);
	if (hintsText) parts.push(hintsText);
	const content = parts.join("\n\n");
	if (!content) return undefined;

	return {
		content,
		rulesText,
		watchesText,
		cardsText,
		hintsText,
		...(rulesChanged ? { rulesDigest: digest } : {}),
		hints: includedHints,
	};
}

function branchHintPairs(entries: ReadonlyArray<unknown>, botSlug: string): Array<{ id: number; dueAt: string }> {
	const out: Array<{ id: number; dueAt: string }> = [];
	for (const entry of entries) {
		if (typeof entry !== "object" || entry === null) continue;
		const e = entry as {
			type?: unknown;
			customType?: unknown;
			details?: { bot?: unknown; hints?: unknown };
		};
		if (e.type !== undefined && e.type !== "custom_message") continue;
		if (e.customType !== "wayne-bot-context") continue;
		if (e.details?.bot !== undefined && e.details.bot !== botSlug) continue;
		if (!Array.isArray(e.details?.hints)) continue;
		for (const h of e.details.hints) {
			if (typeof h === "object" && h !== null) {
				const item = h as { id?: unknown; dueAt?: unknown };
				if (Number.isInteger(item.id) && typeof item.dueAt === "string") {
					out.push({ id: item.id as number, dueAt: item.dueAt });
				}
			}
		}
	}
	return out;
}

function eligibleBot(ctx: unknown, homeBot: () => BotProfile | undefined): BotProfile | undefined {
	const c = ctx as { agent?: { kind?: string }; hasUI?: boolean } | undefined;
	if (c?.agent?.kind !== "main" || c?.hasUI !== true) return undefined;
	return homeBot();
}

export function contextInject(pi: Pick<ExtensionAPI, "on">, homeBot: () => BotProfile | undefined): void {
	let lastDigest: string | undefined;
	const sentHints = new Set<string>();

	const reset = (_ev?: unknown, ctx?: unknown) => {
		const c = ctx as { agent?: { kind?: string } } | undefined;
		if (c?.agent && c.agent.kind !== "main") return;
		lastDigest = undefined;
		sentHints.clear();
	};

	for (const ev of ["session_start", "session_switch", "session_compact"] as const) {
		pi.on(ev, reset);
	}

	pi.on("agent_end", (_ev, ctx) => {
		const bot = eligibleBot(ctx, homeBot);
		if (!bot) return;
		try {
			const branch = ctx.sessionManager?.getBranch?.() ?? [];
			const pairs = branchHintPairs(branch, bot.slug);
			if (pairs.length > 0) {
				const store = storeForBot(bot, { busyTimeoutMs: 200 });
				ackHints(store, pairs, new Date());
			}
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			console.warn(`wayne-bot context: ${bot.slug}: ${msg}`);
		}
	});

	pi.on("before_agent_start", (_ev, ctx) => {
		const bot = eligibleBot(ctx, homeBot);
		if (!bot) return undefined;
		try {
			const now = new Date();
			const store = storeForBot(bot, { busyTimeoutMs: 200 });
			const branch = ctx.sessionManager?.getBranch?.() ?? [];
			const pairs = branchHintPairs(branch, bot.slug);
			if (pairs.length > 0) ackHints(store, pairs, now);
			const rendered = renderContext(store, now, lastDigest, sentHints);
			if (!rendered) return undefined;
			if (rendered.rulesDigest !== undefined) lastDigest = rendered.rulesDigest;
			for (const h of rendered.hints) sentHints.add(`${h.id}@${h.dueAt}`);
			return {
				message: {
					customType: "wayne-bot-context",
					content: rendered.content,
					display: false,
					details: {
						bot: bot.slug,
						...(rendered.rulesDigest !== undefined ? { rulesDigest: rendered.rulesDigest } : {}),
						hints: rendered.hints,
					},
				},
			};
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			console.warn(`wayne-bot context: ${bot.slug}: ${msg}`);
			return undefined;
		}
	});
}
