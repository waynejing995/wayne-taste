// U14 — property differential for model.visible: random card lists (kind, status, owner
// among slugs and null, ids) against every (kind, scope, owner), run through luau-web and
// compared with a TS reference; the five kinds at one scope and owner partition kind "all";
// visible never returns done or dismissed at scope active; kindCounts matches counts.kinds.
// U15 — property differential for model.mentionMarks: random bot lists and mention-bearing
// text against a TS reference of the whole-token spec.
import { test, expect } from "bun:test";
import * as fc from "fast-check";
import { LuauState } from "luau-web";
import { readFileSync } from "fs";
import { join } from "path";

type Status = "open" | "working" | "waiting" | "needs_you" | "done" | "dismissed";
type Kind = "work" | "decision" | "alert" | "review" | "routine";
type Kinds = Kind | "all";
type Scope = "active" | "needs_you" | "open" | "working" | "waiting" | "done" | "dismissed" | "all";
type Owner = "any" | "none" | string;
interface Card {
	id: number;
	kind: Kind;
	status: Status;
	owner: string | null;
}
const KINDS: Kind[] = ["work", "decision", "alert", "review", "routine"];

const root = join(import.meta.dir, "..");
const modelBody = readFileSync(join(root, "lib", "model.luau"), "utf8").replace(/^export type /gm, "type ");
const state = await LuauState.createAsync();

// Escape `s` for a Lua double-quoted literal.
function luaStr(s: string): string {
	let out = "";
	for (const ch of s) {
		const code = ch.codePointAt(0)!;
		if (ch === '"') out += '\\"';
		else if (ch === "\\") out += "\\\\";
		else if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch === "\t") out += "\\t";
		else if (code < 0x20 || code === 0x7f) out += "\\" + code.toString().padStart(3, "0");
		else out += ch;
	}
	return '"' + out + '"';
}

type Probe = { ids: number[]; kindCountsOk: boolean };

// Runs visible for one (kind, scope, owner) and checks kindCounts against the cards' kinds.
async function visibleViaLuau(cards: Card[], kind: Kinds, scope: Scope, owner: Owner): Promise<Probe> {
	const items = cards.map((c) => {
		const ownerPart = c.owner === null ? "" : `, owner = ${luaStr(c.owner)}`;
		return `{ id = ${c.id}, kind = ${luaStr(c.kind)}, status = ${luaStr(c.status)}${ownerPart} }`;
	});
	const kindTally = KINDS.map((k) => `${k} = ${cards.filter((c) => c.kind === k).length}`).join(", ");
	const script = `
local model = (function()
${modelBody}
end)()
local cards = { ${items.join(", ")} }
local out = model.visible(cards, ${luaStr(kind)}, ${luaStr(scope)}, ${luaStr(owner)})
local ids = {}
for i = 1, #out do ids[i] = tostring(out[i].id) end
local snap = { counts = { kinds = { ${kindTally} } } }
local kc = model.kindCounts(snap)
local kindOk = true
for _, k in ipairs({ "work", "decision", "alert", "review", "routine" }) do
	if kc[k] ~= snap.counts.kinds[k] then kindOk = false end
end
return table.concat(ids, ","), tostring(kindOk)
`;
	const f = state.loadstring(script);
	if (typeof f !== "function") throw new Error(`COMPILE: ${f}`);
	const res = (await (f as (...args: unknown[]) => unknown)()) as string[];
	const csv = res[0] ?? "";
	return { ids: csv === "" ? [] : csv.split(",").map(Number), kindCountsOk: res[1] === "true" };
}

function refVisible(cards: Card[], kind: Kinds, scope: Scope, owner: Owner): Card[] {
	return cards.filter((c) => {
		const kindOk = kind === "all" || c.kind === kind;
		const scopeOk =
			scope === "all"
				? true
				: scope === "active"
					? ["open", "working", "waiting", "needs_you"].includes(c.status)
					: c.status === scope;
		if (!kindOk || !scopeOk) return false;
		if (owner === "any") return true;
		if (owner === "none") return c.owner === null;
		return c.owner === owner;
	});
}

const slugArb = fc.constantFrom("atlas", "devkit", "scout", "zed");
const cardArb = fc.record({
	id: fc.nat({ max: 100000 }),
	kind: fc.constantFrom<Kind>(...KINDS),
	status: fc.constantFrom<Status>("open", "working", "waiting", "needs_you", "done", "dismissed"),
	owner: fc.option(slugArb, { nil: null }),
});
const kindArb = fc.constantFrom<Kinds>("all", ...KINDS);
const scopeArb = fc.constantFrom<Scope>("active", "needs_you", "open", "working", "waiting", "done", "dismissed", "all");
const ownerArb = fc.oneof(fc.constant<Owner>("any"), fc.constant<Owner>("none"), slugArb);

test("model.visible matches the reference for every kind, scope and owner", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(cardArb, { minLength: 0, maxLength: 20 }),
			kindArb,
			scopeArb,
			ownerArb,
			async (cards, kind, scope, owner) => {
				const { ids, kindCountsOk } = await visibleViaLuau(cards, kind, scope, owner);
				expect(ids).toEqual(refVisible(cards, kind, scope, owner).map((c) => c.id));
				expect(kindCountsOk).toBe(true);
			},
		),
		{ numRuns: 100 },
	);
});

test("visible at scope active never returns done or dismissed cards", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(cardArb, { minLength: 0, maxLength: 20 }), ownerArb, async (rawCards, owner) => {
			// Ensure unique ids so status lookup by id is unambiguous.
			const cards = rawCards.map((c, idx) => ({ ...c, id: idx + 1 }));
			const { ids } = await visibleViaLuau(cards, "all", "active", owner);
			const byId = new Map(cards.map((c) => [c.id, c] as const));
			for (const id of ids) {
				const status = byId.get(id)!.status;
				expect(status === "done" || status === "dismissed").toBe(false);
			}
		}),
		{ numRuns: 50 },
	);
});

test("the five kinds at one scope and owner partition kind all", async () => {
	await fc.assert(
		fc.asyncProperty(fc.array(cardArb, { minLength: 0, maxLength: 20 }), scopeArb, ownerArb, async (cards, scope, owner) => {
			const all = (await visibleViaLuau(cards, "all", scope, owner)).ids;
			const parts: number[] = [];
			for (const k of KINDS) parts.push(...(await visibleViaLuau(cards, k, scope, owner)).ids);
			expect([...parts].sort((a, b) => a - b)).toEqual([...all].sort((a, b) => a - b));
		}),
		{ numRuns: 40 },
	);
});

// U15 — property differential for model.mentionMarks: an accent span per known slug
// occurring as a whole token, a plain span per token extending a slug, nothing else.
interface BotLite {
	slug: string;
	enabled: boolean;
}
interface Span {
	t: string;
	s?: string;
}

async function mentionMarksViaLuau(bots: BotLite[], text: string): Promise<Span[]> {
	const items = bots.map((b) => `{ slug = ${luaStr(b.slug)}, enabled = ${b.enabled} }`).join(", ");
	const script = `
local model = (function()
${modelBody}
end)()
local bots = { ${items} }
local out = model.mentionMarks(bots, ${luaStr(text)})
local parts = {}
for i = 1, #out do
	parts[i] = out[i].t .. "=" .. (out[i].s or "-")
end
return table.concat(parts, ","), true
`;
	const f = state.loadstring(script);
	if (typeof f !== "function") throw new Error(`COMPILE: ${f}`);
	const res = (await (f as (...args: unknown[]) => unknown)()) as string[];
	const csv = res[0] ?? "";
	if (csv === "") return [];
	return csv.split(",").map((p) => {
		const eq = p.indexOf("=");
		const s = p.slice(eq + 1);
		return s === "-" ? { t: p.slice(0, eq) } : { t: p.slice(0, eq), s };
	});
}

// The whole-token spec in TS: `@` + [a-z0-9-]+ not preceded by an ASCII letter or digit;
// exact slugs accent, tokens extending a slug stay plain, repeats collapse to one span.
function refMentionMarks(bots: BotLite[], text: string): Span[] {
	const slugs = bots.map((b) => b.slug);
	const out: Span[] = [];
	const seen = new Set<string>();
	for (const m of text.matchAll(/@([a-z0-9-]+)/g)) {
		const pos = m.index!;
		if (pos > 0 && /[a-zA-Z0-9]/.test(text[pos - 1])) continue;
		const token = m[1]!;
		const t = "@" + token;
		if (seen.has(t)) continue;
		seen.add(t);
		if (slugs.includes(token)) out.push({ t, s: "accent" });
		else if (slugs.some((s) => token.startsWith(s))) out.push({ t });
	}
	return out;
}

const mmSlugArb = fc.constantFrom("atlas", "devkit", "scout", "a", "dev", "omega");
const mmBotArb = fc.record({ slug: mmSlugArb, enabled: fc.boolean() });
const mmChunkArb = fc.constantFrom(
	"hi",
	" ",
	"@atlas",
	"@atlaso",
	"a@atlas",
	"@@scout",
	"@devkit2",
	"x",
	"@nobody",
	"@a",
	"@dev",
	"_@scout",
	"@atlass",
	"@",
	"@Zed",
	"@devkitx",
	"@dev-",
	"文@atlas",
	"@devkit",
);

test("model.mentionMarks matches the whole-token reference", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(mmBotArb, { minLength: 0, maxLength: 5 }),
			fc.array(mmChunkArb, { minLength: 0, maxLength: 12 }).map((cs) => cs.join("")),
			async (bots, text) => {
				const got = await mentionMarksViaLuau(bots, text);
				expect(got).toEqual(refMentionMarks(bots, text));
			},
		),
		{ numRuns: 150 },
	);
});

// L2 — property differential for model.sortCards: permutation + exact order + stability
// across every sort key in model.SORTS.
type SortKey = "updated" | "created" | "status" | "kind" | "id";
interface SortCard {
	id: number;
	kind: Kind;
	status: Status;
	createdAt: string;
	updatedAt: string;
	idx: number;
}

const SORT_KEYS: SortKey[] = ["updated", "created", "status", "kind", "id"];
const STATUS_RANK: Record<Status, number> = { needs_you: 1, working: 2, open: 3, waiting: 4, done: 5, dismissed: 6 };
const KIND_RANK: Record<Kind, number> = { alert: 1, decision: 2, review: 3, work: 4, routine: 5 };

const isoArb = fc.constantFrom(
	"2026-12-08T10:00:00.000Z",
	"2026-12-09T08:00:00.000Z",
	"2026-12-09T09:30:00.000Z",
	"2026-12-10T01:00:00.000Z",
	"",
);
const sortCardArb = fc.record({
	id: fc.integer({ min: 1, max: 10 }),
	kind: fc.constantFrom<Kind>(...KINDS),
	status: fc.constantFrom<Status>("open", "working", "waiting", "needs_you", "done", "dismissed"),
	createdAt: isoArb,
	updatedAt: isoArb,
});

async function sortCardsViaLuau(cards: SortCard[], key: SortKey): Promise<number[]> {
	const items = cards.map(
		(c) =>
			`{ id = ${c.id}, kind = ${luaStr(c.kind)}, status = ${luaStr(c.status)}, createdAt = ${luaStr(c.createdAt)}, updatedAt = ${luaStr(c.updatedAt)}, title = ${luaStr(String(c.idx))} }`,
	);
	const script = `
local model = (function()
${modelBody}
end)()
local cards = { ${items.join(", ")} }
local out = model.sortCards(cards, ${luaStr(key)})
local idxs = {}
for i = 1, #out do idxs[i] = out[i].title end
return table.concat(idxs, ",")
`;
	const f = state.loadstring(script);
	if (typeof f !== "function") throw new Error(`COMPILE: ${f}`);
	const res = (await (f as (...args: unknown[]) => unknown)()) as string[];
	const csv = res[0] ?? "";
	return csv === "" ? [] : csv.split(",").map(Number);
}

function cmpTie(a: SortCard, b: SortCard): number {
	if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
	if (a.id !== b.id) return b.id - a.id;
	return a.idx - b.idx;
}

function refSortCards(cards: SortCard[], key: SortKey): SortCard[] {
	return [...cards].sort((a, b) => {
		const aNeed = a.status === "needs_you";
		const bNeed = b.status === "needs_you";
		if (aNeed !== bNeed) return aNeed ? -1 : 1;
		if (key === "created") {
			if (a.createdAt !== b.createdAt) return a.createdAt > b.createdAt ? -1 : 1;
			return cmpTie(a, b);
		}
		if (key === "status") {
			const d = STATUS_RANK[a.status] - STATUS_RANK[b.status];
			return d !== 0 ? d : cmpTie(a, b);
		}
		if (key === "kind") {
			const d = KIND_RANK[a.kind] - KIND_RANK[b.kind];
			return d !== 0 ? d : cmpTie(a, b);
		}
		if (key === "id") {
			if (a.id !== b.id) return b.id - a.id;
			if (a.updatedAt !== b.updatedAt) return a.updatedAt > b.updatedAt ? -1 : 1;
			return a.idx - b.idx;
		}
		return cmpTie(a, b);
	});
}

test("model.sortCards is a stable permutation ordered per key", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(sortCardArb, { minLength: 0, maxLength: 20 }),
			fc.constantFrom<SortKey>(...SORT_KEYS),
			async (raw, key) => {
				const cards: SortCard[] = raw.map((c, idx) => ({ ...c, idx }));
				const gotIdxs = await sortCardsViaLuau(cards, key);
				const expected = refSortCards(cards, key);
				// Permutation of input indices
				expect([...gotIdxs].sort((a, b) => a - b)).toEqual(cards.map((c) => c.idx));
				// Exact order including stability on full ties
				expect(gotIdxs).toEqual(expected.map((c) => c.idx));
			},
		),
		{ numRuns: 100 },
	);
});