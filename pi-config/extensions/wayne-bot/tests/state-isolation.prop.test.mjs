/**
 * U31, U32 (I10, S2, R2): for random multi-bot operation sequences over rows, thens, cursors, watches, run
 * states, claims and hints, every bot's reads and search equal a per-bot reference model (U31, in-process,
 * numRuns 100), and the same sequence split across two child processes on one root lands on the same model
 * (U32, real concurrency on one database file; numRuns 10 because every run spawns two node children).
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) unshare -rn node tests/state-isolation.prop.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HOOK = join(EXT_ROOT, "bin", "strip-types.mjs");
const url = (...parts) => pathToFileURL(join(EXT_ROOT, ...parts)).href;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { readArchive, readLive, search, withRows } = await jiti.import("../state/rows.ts");
const { listThens, saveThens } = await jiti.import("../state/thens.ts");
const { getCursor, putCursor } = await jiti.import("../state/cursors.ts");
const { listAgentWatches, putAgentWatch, removeAgentWatch, replaceAgentWatches } = await jiti.import("../state/watches.ts");
const { claimFire, patchRunState, releaseFire, runStates } = await jiti.import("../state/schedule.ts");
const { doneHint, listHints, putHint } = await jiti.import("../state/hints.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

const SEARCH_COLUMNS = ["key", "subject", "note", "link", "owner", "tag", "source"];
const asciiLower = (s) => s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
const CURSOR_NAMES = ["observed", "agent-events", "agent-said", "github", "github-prs-seed", "session-push"];
const AGENT_NAMES = ["w1", "w2", "w3"];
const JOBS = ["j1", "j2"];
const HINT_KEYS = ["h1", "h2"];
const STALE_MS = 3_600_000;

const CHARS = [..."abcdefgh0123"];
const cellArb = fc.array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 8 }).map((a) => a.join(""));
const monthArb = fc.integer({ min: 1, max: 12 }).map((m) => `2026-${String(m).padStart(2, "0")}`);
const seenArb = monthArb.map((m) => `${m}-15 10:00`);
const dueArb = fc
	.record({ h: fc.integer({ min: 0, max: 23 }), m: fc.integer({ min: 0, max: 59 }) })
	.map(({ h, m }) => `2026-12-15 ${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`);
const slugArb = fc.constantFrom("alpha", "beta", "gamma", "delta", "epsilon");
const jsonArb = fc.oneof(
	fc.integer({ min: -50, max: 50 }),
	fc.array(cellArb, { maxLength: 3 }),
	fc.record({ a: cellArb, n: fc.option(fc.integer({ min: 0, max: 9 }), { nil: undefined }) }),
	fc.constant(""),
);

const rowSpecArb = fc.record({
	key: cellArb,
	subject: cellArb,
	note: cellArb,
	owner: cellArb,
	seen: seenArb,
	archived: fc.boolean(),
});

const opArb = fc.oneof(
	fc.record({ k: fc.constant("row"), b: fc.nat(), spec: rowSpecArb }),
	fc.record({ k: fc.constant("note"), b: fc.nat(), text: cellArb }),
	fc.record({ k: fc.constant("archive"), b: fc.nat(), n: fc.integer({ min: 1, max: 3 }) }),
	fc.record({ k: fc.constant("then"), b: fc.nat(), when: fc.constantFrom("at:2027-01-01 09:00", "pr-merged:o/r#5", "gh-run:o/r:99"), action: cellArb }),
	fc.record({ k: fc.constant("clearThens"), b: fc.nat() }),
	fc.record({ k: fc.constant("cursor"), b: fc.nat(), name: fc.constantFrom(...CURSOR_NAMES), value: jsonArb }),
	fc.record({ k: fc.constant("agent"), b: fc.nat(), name: fc.constantFrom(...AGENT_NAMES) }),
	fc.record({ k: fc.constant("agentsReplace"), b: fc.nat(), names: fc.uniqueArray(fc.constantFrom(...AGENT_NAMES), { maxLength: 3 }) }),
	fc.record({ k: fc.constant("agentRm"), b: fc.nat(), name: fc.constantFrom(...AGENT_NAMES) }),
	fc.record({ k: fc.constant("run"), b: fc.nat(), job: fc.constantFrom(...JOBS), fires: fc.integer({ min: 0, max: 99 }), next: cellArb }),
	fc.record({ k: fc.constant("claim"), b: fc.nat(), job: fc.constantFrom(...JOBS), fire: cellArb }),
	fc.record({ k: fc.constant("release"), b: fc.nat(), job: fc.constantFrom(...JOBS), fire: cellArb }),
	fc.record({ k: fc.constant("hint"), b: fc.nat(), key: fc.constantFrom(...HINT_KEYS), text: cellArb, due: dueArb, every: fc.option(fc.integer({ min: 1, max: 5 }), { nil: undefined }) }),
	fc.record({ k: fc.constant("hintDone"), b: fc.nat(), key: fc.constantFrom(...HINT_KEYS) }),
);

/** One bot's reference model: what its partition must hold after the ops that targeted it. */
function newModel() {
	return { live: [], archive: [], thens: [], cursors: new Map(), agents: [], runs: new Map(), claims: new Set(), hints: new Map(), hintSeq: 0 };
}

/**
 * Apply one op to the store and the model together. `store === null` builds the model only (U32: the children did
 * the database side); the model semantics are identical either way, so the children's database must match it.
 */
function applyOp(store, model, op) {
	const db = (fn) => {
		if (store !== null) fn();
	};
	switch (op.k) {
		case "row": {
			const row = {
				key: op.spec.key,
				subject: op.spec.subject,
				first_seen: op.spec.seen,
				source: `test-${op.slug}`,
				tag: "test",
				action: "notify",
				state: op.spec.archived ? "done" : "open",
				owner: op.spec.owner,
				note: op.spec.note,
				link: "",
			};
			db(() => {
				withRows(store, (tx) => {
					row.id = tx.insert(row, op.spec.archived);
				});
			});
			// maxId() is per bot, so the id is one more than every row the bot already has.
			row.id = String(model.live.length + model.archive.length + 1);
			if (op.spec.archived) model.archive.push(row);
			else model.live.push(row);
			return;
		}
		case "note": {
			if (model.live.length === 0) return;
			const id = model.live[0].id;
			db(() => withRows(store, (tx) => tx.update(id, { note: op.text })));
			model.live[0].note = op.text;
			return;
		}
		case "archive": {
			if (model.live.length === 0) return;
			const ids = model.live.slice(0, Math.min(op.n, model.live.length)).map((r) => r.id);
			db(() => withRows(store, (tx) => tx.archive(ids)));
			const gone = model.live.filter((r) => ids.includes(r.id)).map((r) => ({ ...r, state: "done" }));
			model.live = model.live.filter((r) => !ids.includes(r.id));
			model.archive.push(...gone);
			return;
		}
		case "then": {
			const n = model.thens.filter((t) => t.row === "1").length + 1;
			const t = { row: "1", n, when: op.when, action: op.action, added: "2026-12-10 09:00", extra: "keep" };
			db(() => {
				saveThens(store, (all) => {
					all.push(t);
				});
			});
			model.thens.push(t);
			return;
		}
		case "clearThens":
			db(() =>
				saveThens(store, (all) => {
					all.splice(0, all.length);
				}),
			);
			model.thens = [];
			return;
		case "cursor":
			db(() => putCursor(store, op.name, op.value));
			// The database stores JSON, so `undefined` values collapse exactly as JSON.stringify collapses them.
			model.cursors.set(op.name, JSON.parse(JSON.stringify(op.value)));
			return;
		case "agent": {
			const entry = { name: op.name, mux: "tern", pane: "9" };
			db(() => putAgentWatch(store, entry, { append: true }));
			model.agents = [...model.agents.filter((a) => a.name !== op.name), entry];
			return;
		}
		case "agentsReplace": {
			const entries = op.names.map((name) => ({ name, mux: "tern", pane: "9" }));
			db(() => replaceAgentWatches(store, entries));
			model.agents = entries;
			return;
		}
		case "agentRm":
			db(() => removeAgentWatch(store, op.name));
			model.agents = model.agents.filter((a) => a.name !== op.name);
			return;
		case "run": {
			const state = { ...(model.runs.get(op.job) ?? {}), fires: op.fires, next_fire: op.next };
			db(() => patchRunState(store, op.job, () => state));
			model.runs.set(op.job, state);
			return;
		}
		case "claim": {
			const key = `${op.job}\u0000${op.fire}`;
			const held = model.claims.has(key);
			db(() => {
				const won = claimFire(store, op.job, op.fire, STALE_MS);
				strictEqual(won, !held, `claim of ${key}: expected ${!held}, got ${won}`);
			});
			model.claims.add(key);
			return;
		}
		case "release":
			db(() => releaseFire(store, op.job, op.fire));
			model.claims.delete(`${op.job}\u0000${op.fire}`);
			return;
		case "hint": {
			const upsert = { key: op.key, text: op.text, dueAt: op.due, ...(op.every !== undefined ? { everyMinutes: op.every } : {}) };
			db(() => {
				const h = putHint(store, upsert);
				strictEqual(h.dueAt, op.due, "putHint stored another due time");
			});
			// A re-add replaces the row and takes a fresh id, so it sorts after hints added before it.
			model.hints.set(op.key, { ...upsert, done: false, seq: ++model.hintSeq });
			return;
		}
		case "hintDone": {
			const had = model.hints.get(op.key);
			const open = had !== undefined && !had.done;
			db(() => strictEqual(doneHint(store, op.key), open, "doneHint disagrees with the model"));
			if (open) had.done = true;
			return;
		}
	}
}

/** Every read of one bot's partition, compared against its model. */
function verifyBot(store, model, term, holdersExited = false) {
	deepStrictEqual(readLive(store), model.live, "readLive");
	deepStrictEqual(readArchive(store), model.archive, "readArchive");
	deepStrictEqual(listThens(store), model.thens, "listThens");
	for (const [name, value] of model.cursors) deepStrictEqual(getCursor(store, name), value, `cursor ${name}`);
	deepStrictEqual(listAgentWatches(store), model.agents, "listAgentWatches");
	const runs = runStates(store);
	for (const job of model.runs.keys()) deepStrictEqual(runs.get(job), model.runs.get(job), `run state ${job}`);
	// A claim held by a live process is not winnable again; one whose holder exited is taken over; a fresh one is won.
	const probeFire = "zz-probe-fire";
	strictEqual(claimFire(store, "zz-probe-job", probeFire, STALE_MS), true, "a fresh probe fire was not claimed");
	for (const key of model.claims) {
		const [job, fire] = key.split("\u0000");
		strictEqual(
			claimFire(store, job, fire, STALE_MS),
			holdersExited,
			holdersExited ? `claim ${job}/${fire} of an exited holder was not taken over` : `held claim ${job}/${fire} was won twice`,
		);
	}
	releaseFire(store, "zz-probe-job", probeFire);
	const hintRows = listHints(store, { all: true });
	const wantHints = [...model.hints.values()]
		.sort((a, b) => (a.dueAt < b.dueAt ? -1 : a.dueAt > b.dueAt ? 1 : a.seq - b.seq))
		.map((h) => ({ key: h.key, text: h.text, dueAt: h.dueAt, everyMinutes: h.everyMinutes, done: h.done }));
	deepStrictEqual(
		hintRows.map((h) => ({ key: h.key, text: h.text, dueAt: h.dueAt, everyMinutes: h.everyMinutes, done: h.doneAt != null })),
		wantHints,
		"listHints",
	);
	// search equals a case-insensitive substring filter over this bot's own rows, newest first.
	const needle = asciiLower(term);
	const expected = [...model.live.map((r) => ({ ...r, archived: "0" })), ...model.archive.map((r) => ({ ...r, archived: "1" }))]
		.filter((r) => SEARCH_COLUMNS.some((c) => asciiLower(r[c]).includes(needle)))
		.sort((a, b) => (a.first_seen < b.first_seen ? 1 : a.first_seen > b.first_seen ? -1 : Number(b.id) - Number(a.id)));
	const got = search(store, { terms: [term], state: "all", limit: 0 });
	deepStrictEqual(got.rows, expected, `search '${term}'`);
	strictEqual(got.more, 0, "search more");
	ok(got.rows.every((r) => r.source === `test-${store.slug}`), "another bot's row appeared in search");
}

function buildRoot(slugs) {
	const runDir = mkdtempSync(join(tmpdir(), "state-iso-"));
	const root = join(runDir, "bots");
	const stores = new Map();
	const models = new Map();
	for (const slug of slugs) {
		const bot = makeBot(root, slug);
		mkdirSync(bot.inbox, { recursive: true });
		stores.set(slug, openStore(bot.inbox, slug, root));
		models.set(slug, newModel());
	}
	return { runDir, root, stores, models };
}

const termArb = fc.array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 4 }).map((a) => a.join(""));
const caseArb = fc.record({
	slugs: fc.uniqueArray(slugArb, { minLength: 2, maxLength: 4 }),
	ops: fc.array(opArb, { minLength: 0, maxLength: 24 }),
	term: termArb,
});

/** Tag every generated op with the slug it targets. */
const tag = (slugs, ops) => ops.map((op) => ({ ...op, slug: slugs[op.b % slugs.length] }));

await check("U31: random multi-bot sequences keep every bot's reads and search equal to its model (100 runs)", async () => {
	await fc.assert(
		fc.asyncProperty(caseArb, async ({ slugs, ops, term }) => {
			const tagged = tag(slugs, ops);
			const { runDir, root, stores, models } = buildRoot(slugs);
			try {
				for (const op of tagged) applyOp(stores.get(op.slug), models.get(op.slug), op);
				for (const slug of slugs) verifyBot(stores.get(slug), models.get(slug), term);
			} finally {
				rmSync(runDir, { recursive: true, force: true });
			}
		}),
		{ numRuns: 100 },
	);
});

/** The child half of U32: applies the ops of its own bots on the shared root — the same database calls applyOp makes. */
const CHILD_CODE = [
	'const { readFileSync } = await import("node:fs");',
	'const { join } = await import("node:path");',
	`const { openStore } = await import(${JSON.stringify(url("inbox", "cli", "store.ts"))});`,
	`const { withRows } = await import(${JSON.stringify(url("state", "rows.ts"))});`,
	`const { saveThens } = await import(${JSON.stringify(url("state", "thens.ts"))});`,
	`const { putCursor } = await import(${JSON.stringify(url("state", "cursors.ts"))});`,
	`const { putAgentWatch, removeAgentWatch, replaceAgentWatches } = await import(${JSON.stringify(url("state", "watches.ts"))});`,
	`const { claimFire, patchRunState, releaseFire } = await import(${JSON.stringify(url("state", "schedule.ts"))});`,
	`const { doneHint, putHint } = await import(${JSON.stringify(url("state", "hints.ts"))});`,
	'const [opsFile, root, slugArg] = process.argv.slice(1);',
	'const ops = JSON.parse(readFileSync(opsFile, "utf8"));',
	'const mine = new Set(slugArg.split(","));',
	'for (const op of ops.filter((o) => mine.has(o.slug))) {',
	'	const store = openStore(join(root, op.slug, "inbox"), op.slug, root);',
	'	switch (op.k) {',
	'		case "row":',
	'			withRows(store, (tx) => tx.insert({',
	'				key: op.spec.key, subject: op.spec.subject, first_seen: op.spec.seen,',
	'				source: `test-${op.slug}`, tag: "test", action: "notify",',
	'				state: op.spec.archived ? "done" : "open", owner: op.spec.owner, note: op.spec.note, link: "",',
	'			}, op.spec.archived));',
	'			break;',
	'		case "note":',
	'			withRows(store, (tx) => {',
	'				const live = tx.live();',
	'				if (live.length) tx.update(live[0].id, { note: op.text });',
	'			});',
	'			break;',
	'		case "archive":',
	'			withRows(store, (tx) => {',
	'				const ids = tx.live().slice(0, op.n).map((r) => r.id);',
	'				if (ids.length) tx.archive(ids);',
	'			});',
	'			break;',
	'		case "then":',
	'			saveThens(store, (all) => {',
	'				const n = all.filter((t) => t.row === "1").length + 1;',
	'					all.push({ row: "1", n, when: op.when, action: op.action, added: "2026-12-10 09:00", extra: "keep" });',
	'			});',
	'			break;',
	'		case "clearThens":',
	'			saveThens(store, (all) => all.splice(0, all.length));',
	'			break;',
	'		case "cursor":',
	'			putCursor(store, op.name, op.value);',
	'			break;',
	'		case "agent":',
	'			putAgentWatch(store, { name: op.name, mux: "tern", pane: "9" }, { append: true });',
	'			break;',
	'		case "agentsReplace":',
	'			replaceAgentWatches(store, op.names.map((name) => ({ name, mux: "tern", pane: "9" })));',
	'			break;',
	'		case "agentRm":',
	'			removeAgentWatch(store, op.name);',
	'			break;',
	'		case "run":',
	'			patchRunState(store, op.job, (s) => ({ ...s, fires: op.fires, next_fire: op.next }));',
	'			break;',
	'		case "claim":',
	'			claimFire(store, op.job, op.fire, 3_600_000);',
	'			break;',
	'		case "release":',
	'			releaseFire(store, op.job, op.fire);',
	'			break;',
	'		case "hint":',
	'			putHint(store, { key: op.key, text: op.text, dueAt: op.due, ...(op.every !== undefined ? { everyMinutes: op.every } : {}) });',
	'			break;',
	'		case "hintDone":',
	'			doneHint(store, op.key);',
	'			break;',
	'	}',
	'}',
	'console.log("ok");',
].join("\n");

function runChild(opsFile, root, slugs) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--no-warnings", "--import", HOOK, "--input-type=module", "-e", CHILD_CODE, opsFile, root, slugs.join(",")], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		let out = "";
		let err = "";
		child.stdout.on("data", (d) => (out += d));
		child.stderr.on("data", (d) => (err += d));
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, out, err }));
	});
}

await check("U32: the sequence split across two child processes on one root lands on the model (10 runs)", async () => {
	await fc.assert(
		fc.asyncProperty(caseArb, async ({ slugs, ops, term }) => {
			const tagged = tag(slugs, ops);
			const { runDir, root, models } = buildRoot(slugs);
			try {
				const opsFile = join(runDir, "ops.json");
				writeFileSync(opsFile, JSON.stringify(tagged));
				// Each bot's ops stay in one child, so per-bot history is serial; the two children race on one database file.
				const half = Math.ceil(slugs.length / 2);
				const [a, b] = await Promise.all([runChild(opsFile, root, slugs.slice(0, half)), runChild(opsFile, root, slugs.slice(half))]);
				strictEqual(a.status, 0, `child A: ${a.err}`);
				strictEqual(b.status, 0, `child B: ${b.err}`);
				// The model is built from the same ops, database side skipped: the children did that work.
				for (const op of tagged) applyOp(null, models.get(op.slug), op);
				// The children have exited, so every claim they hold belongs to a dead process.
				for (const slug of slugs) verifyBot(openStore(join(root, slug, "inbox"), slug, root), models.get(slug), term, true);
			} finally {
				rmSync(runDir, { recursive: true, force: true });
			}
		}),
		{ numRuns: 10 },
	);
});

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
