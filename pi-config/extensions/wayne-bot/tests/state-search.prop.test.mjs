/**
 * U8 (S7): `search` on the shared state database equals a case-insensitive substring filter over the bot's own
 * rows, for generated rows (ASCII, CJK, punctuation, 1-2 character terms, months, live and done) with noise rows
 * of another bot on the same root that must never appear.
 *
 *   node tests/state-search.prop.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { withRows, search } = await jiti.import("../state/rows.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");

const SEARCH_COLUMNS = ["key", "subject", "note", "link", "owner", "tag", "source"];
const asciiLower = (s) => s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));

const CHARS = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-:#*\"'", ..."中文告警节点测试"];
const TEXT_CHARS = [...CHARS, " ", " "];
const cellArb = fc.array(fc.constantFrom(...TEXT_CHARS), { minLength: 0, maxLength: 18 }).map((a) => a.join(""));
const termArb = fc.array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 6 }).map((a) => a.join(""));
const monthArb = fc.integer({ min: 1, max: 12 }).map((m) => `2026-${String(m).padStart(2, "0")}`);

const rowSpecArb = fc.record({
	key: cellArb.map((s) => `k:${s.trim() || "x"}`),
	subject: cellArb,
	note: cellArb,
	link: cellArb,
	owner: cellArb,
	tag: cellArb,
	source: cellArb,
	archived: fc.boolean(),
	month: monthArb,
});

/** The substring filter the search must match: every term appears in some searched column, case-insensitively. */
function expected(rows, terms, month, state) {
	const needles = terms.map(asciiLower);
	const matched = rows
		.filter((r) => (month === undefined || r.month === month) && (state === "all" || (state === "done") === r.archived))
		.filter((r) => needles.every((needle) => SEARCH_COLUMNS.some((c) => asciiLower(r[c]).includes(needle))))
		.sort((a, b) => (a.first_seen < b.first_seen ? 1 : a.first_seen > b.first_seen ? -1 : b.seq - a.seq));
	return matched;
}

let failed = 0;
try {
	fc.assert(
		fc.property(
			fc.record({
				rows: fc.array(rowSpecArb, { minLength: 0, maxLength: 16 }),
				noise: fc.array(rowSpecArb, { minLength: 0, maxLength: 8 }),
				terms: fc.array(termArb, { minLength: 1, maxLength: 3 }),
				month: fc.option(monthArb, { nil: undefined }),
				state: fc.constantFrom("live", "done", "all"),
				limit: fc.integer({ min: 0, max: 20 }),
			}),
			({ rows, noise, terms, month, state, limit }) => {
				const root = mkdtempSync(join(tmpdir(), "state-search-fc-"));
				try {
					const bots = join(root, "bots");
					const dirA = join(root, "a");
					const dirB = join(root, "b");
					makeBot(bots, "alpha", { inbox: dirA });
					makeBot(bots, "beta", { inbox: dirB });
					const storeA = openStore(dirA, "alpha", bots);
					const storeB = openStore(dirB, "beta", bots);
					const model = [];
					const insert = (store, specs, into) =>
						withRows(store, (tx) => {
							for (const r of specs) {
								const id = tx.insert(
									{
										key: r.key,
										subject: r.subject,
										first_seen: `${r.month}-15 10:00`,
										source: r.source,
										tag: r.tag,
										action: r.archived ? "log" : "notify",
										state: "open",
										owner: r.owner,
										note: r.note,
										link: r.link,
									},
									r.archived,
								);
								if (into) into.push({ ...r, first_seen: `${r.month}-15 10:00`, seq: Number(id) });
							}
						});
					insert(storeA, rows, model);
					insert(storeB, noise, undefined);

					const want = expected(model, terms, month, state);
					const res = search(storeA, { terms, month, state, limit });
					const cut = limit === 0 ? want : want.slice(0, limit);
					deepStrictEqual(
						res.rows.map((r) => r.key),
						cut.map((r) => r.key),
						`rows mismatch for terms=${JSON.stringify(terms)} month=${month} state=${state}`,
					);
					deepStrictEqual(
						res.rows.map((r) => r.archived),
						cut.map((r) => (r.archived ? "1" : "0")),
					);
					strictEqual(res.more, want.length - cut.length, `more mismatch for terms=${JSON.stringify(terms)}`);
					ok(res.rows.every((r) => !noise.some((n) => n.key === r.key) || model.some((m) => m.key === r.key)), "a noise row of the other bot appeared");
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			},
		),
		{ numRuns: 100 },
	);
	console.log("PASS U8: fast-check search equals the substring filter over the bot's own rows");
} catch (e) {
	failed++;
	console.log(`FAIL U8\n${e.stack ?? e.message}`);
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
