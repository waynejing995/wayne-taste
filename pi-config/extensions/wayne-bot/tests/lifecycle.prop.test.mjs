/**
 * U10 (I2): fast-check model test over the agent-card done gate. The model computes expectations
 * independently of `agentCardAction`: after every step, at most one card per agent key, a card is done
 * exactly when the model says so, never done while the model has open PRs, at most one merged comment
 * per (bot, PR), and ops on one bot leave the other bot's watches and agent cards unchanged.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/lifecycle.prop.test.mjs
 */
import { ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-lifecycle-prop-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { agentKey, reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { createCard, inImmediate, openBoard } = await jiti.import("../state/board.ts");
const { bindCardToAgent, closePrWatch, putAgentWatch, removeAgentWatch, unwatchPr, watchPr } = await jiti.import("../state/watches.ts");
const { openState } = await jiti.import("../state/db.ts");

const REPO = "o/r";
const RULES = "github:\n  o/r:\n    - action: ignore\n";
const BOTS = ["alpha", "beta"];
const NAMES = ["n", "m"];
const PRS = [1, 2, 3, 4];

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? (e.stack ?? e.message) : e}`);
	}
}

const root = join(tmp, "root");
mkdirSync(root, { recursive: true });
for (const bot of BOTS) {
	const inbox = join(root, bot, "inbox");
	mkdirSync(inbox, { recursive: true });
	writeFileSync(join(inbox, "rules.yaml"), RULES);
	makeBot(root, bot, { inbox });
}
const stores = Object.fromEntries(BOTS.map((bot) => [bot, openStore(join(root, bot, "inbox"), bot, root)]));

const entryOf = (name, since, closing) => ({
	name,
	mux: "tern",
	host: "local",
	pane: "1",
	goal: `goal ${name}`,
	since,
	...(closing ? { closing: { at: "t", ack: "a", note: "k" } } : {}),
});

function readState() {
	const db = openState(root, { write: false, busyTimeoutMs: 5000 });
	try {
		const watches = db.prepare("SELECT bot_slug, name, body FROM agent_watches").all();
		const prs = db.prepare("SELECT bot_slug, repo, number, owner, closed_at, close_reason FROM pr_watches").all();
		const cards = db.prepare("SELECT id, source_key, status, owner, agent_name FROM board_cards").all();
		const comments = db.prepare("SELECT author, body FROM board_comments").all();
		return { watches, prs, cards, comments };
	} finally {
		db.close();
	}
}

try {
	await check("U10: agent-card ops keep one card per agent key, the done gate, and per-bot isolation (200 runs)", () => {
		const opArb = fc.oneof(
			fc.record({ t: fc.constant("bind"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES) }),
			fc.record({ t: fc.constant("board-update-agent"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES) }),
			fc.record({ t: fc.constant("watch"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES), pr: fc.constantFrom(...PRS) }),
			fc.record({ t: fc.constant("merge"), bot: fc.constantFrom(...BOTS), pr: fc.constantFrom(...PRS) }),
			fc.record({ t: fc.constant("closePr"), bot: fc.constantFrom(...BOTS), pr: fc.constantFrom(...PRS) }),
			fc.record({ t: fc.constant("unwatch"), bot: fc.constantFrom(...BOTS), pr: fc.constantFrom(...PRS) }),
			fc.record({ t: fc.constant("closeAgent"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES) }),
			fc.record({ t: fc.constant("removeAgent"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES) }),
			fc.record({ t: fc.constant("reconcile") }),
		);
		let seq = 0;
		fc.assert(
			fc.property(fc.array(opArb, { minLength: 1, maxLength: 24 }), (ops) => {
				const runRoot = join(tmp, `run-${seq++}`);
				mkdirSync(runRoot, { recursive: true });
				const runStores = {};
				for (const bot of BOTS) {
					const inbox = join(runRoot, bot, "inbox");
					mkdirSync(inbox, { recursive: true });
					writeFileSync(join(inbox, "rules.yaml"), RULES);
					makeBot(runRoot, bot, { inbox });
					runStores[bot] = openStore(inbox, bot, runRoot);
				}
				// The model: per bot, per name, the watch phase and its open PRs. Expectations never call agentCardAction.
				const model = {};
				for (const bot of BOTS) model[bot] = Object.fromEntries(NAMES.map((name) => [name, { phase: "absent", since: 0, open: false, prs: new Set() }]));
				const merged = new Set();
				const apply = (op) => {
					const store = op.bot ? runStores[op.bot] : undefined;
					const slot = op.name ? model[op.bot][op.name] : undefined;
					if (op.t === "bind") {
						const db = openBoard({ root: runRoot, busyTimeoutMs: 5000, create: true });
						try {
							const card = createCard(db, new Set(BOTS), op.bot, { title: `bind ${op.name} ${slot.since}`, owner: op.bot });
							inImmediate(db, () => bindCardToAgent(db, op.bot, card.result.id, op.bot, op.name));
						} finally {
							db.close();
						}
						if (!slot.open) slot.open = true;
					} else if (op.t === "board-update-agent") {
						slot.phase = "live";
						slot.since += 1;
						putAgentWatch(store, entryOf(op.name, `s${slot.since}`));
					} else if (op.t === "watch") {
						watchPr(store, REPO, op.pr, op.name);
						slot.prs.add(op.pr);
						// A PR watched after the agent closed keeps the card, so the done expectation lifts.
						if (slot.phase !== "live") slot.open = false;
					} else if (op.t === "merge" || op.t === "closePr") {
						const db = openState(runRoot, { write: true, busyTimeoutMs: 5000 });
						try {
							db.exec("BEGIN IMMEDIATE");
							const closed = closePrWatch(db, store, REPO, op.pr, op.t === "merge" ? "merged" : "closed");
							db.exec("COMMIT");
							if (closed && op.t === "merge") {
							const card = openState(runRoot, { write: false, busyTimeoutMs: 5000 });
							const owner = card?.prepare("SELECT owner FROM pr_watches WHERE bot_slug = ? AND repo = ? AND number = ?").get(op.bot, REPO, op.pr)?.owner;
							const hasCard = owner !== undefined && card.prepare("SELECT 1 FROM board_cards WHERE owner = ? AND agent_name = ?").get(op.bot, String(owner)) !== undefined;
							card?.close();
							if (hasCard) merged.add(`${op.bot}#${op.pr}`);
						}
						} finally {
							db.close();
						}
						for (const name of NAMES) model[op.bot][name].prs.delete(op.pr);
					} else if (op.t === "unwatch") {
						const row = openState(runRoot, { write: false, busyTimeoutMs: 5000 });
						const open = row?.prepare("SELECT owner FROM pr_watches WHERE bot_slug = ? AND repo = ? AND number = ? AND closed_at IS NULL").get(op.bot, REPO, op.pr);
						row?.close();
						if (open) {
							unwatchPr(store, REPO, op.pr);
							model[op.bot][String(open.owner)]?.prs.delete(op.pr);
						}
					} else if (op.t === "closeAgent") {
						if (slot.phase === "live") {
							slot.phase = "closing";
							putAgentWatch(store, { ...entryOf(op.name, `s${slot.since}`), closing: { at: "t", ack: "a", note: "k" } });
						}
					} else if (op.t === "removeAgent") {
						if (slot.phase !== "absent") {
							removeAgentWatch(store, op.name);
							slot.phase = "absent";
						}
					} else {
						reconcileAutoCards(runRoot, { dryRun: false });
					}
				};
				for (const op of ops) {
					const before = op.bot ? readOf(runRoot, op.bot === "alpha" ? "beta" : "alpha") : undefined;
					apply(op);
					const state = readOf(runRoot);
					assertInvariants(state, model, merged, op);
					if (before) {
						const other = op.bot === "alpha" ? "beta" : "alpha";
						const after = readOf(runRoot, other);
						strictEqual(JSON.stringify(after.watches), JSON.stringify(before.watches), `${op.t} on ${op.bot} changed ${other}'s watches`);
						strictEqual(JSON.stringify(after.cards), JSON.stringify(before.cards), `${op.t} on ${op.bot} changed ${other}'s agent cards`);
					}
				}
			}),
			{ numRuns: 200 },
		);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

function readOf(root, bot) {
	const db = openState(root, { write: false, busyTimeoutMs: 5000 });
	if (!db) return { watches: [], cards: [], comments: [], prs: [] };
	try {
		const where = bot ? " WHERE bot_slug = ?" : "";
		const watches = db.prepare(`SELECT bot_slug, name, body FROM agent_watches${where} ORDER BY bot_slug, name`).all(...(bot ? [bot] : []));
		const prs = db.prepare(`SELECT bot_slug, owner, number, closed_at FROM pr_watches${where}`).all(...(bot ? [bot] : []));
		const cards = db
			.prepare(`SELECT source_key, status, owner, agent_name FROM board_cards WHERE source_key LIKE 'agent:%'${bot ? " AND owner = ?" : ""} ORDER BY source_key`)
			.all(...(bot ? [bot] : []));
		const comments = db.prepare("SELECT body FROM board_comments WHERE body LIKE 'PR % merged'").all();
		return { watches, prs, cards, comments };
	} finally {
		db.close();
	}
}

function assertInvariants(state, model, merged, op) {
	const byKey = new Map();
	for (const card of state.cards) {
		ok(!byKey.has(card.source_key), `two cards for ${card.source_key} after ${op.t}`);
		byKey.set(card.source_key, card);
	}
	for (const bot of BOTS) {
		for (const name of NAMES) {
			const slot = model[bot][name];
			const card = byKey.get(agentKey(bot, name));
			if (!card || card.status === "dismissed") continue;
			const expectDone = (slot.phase === "closing" || slot.phase === "absent") && slot.prs.size === 0 && !slot.open && card.status !== "open";
			const openForCard = state.prs.filter((p) => p.bot_slug === card.owner && p.owner === card.agent_name && p.closed_at === null);
			if (openForCard.length > 0) ok(card.status !== "done", `${bot}/${name} is done while ${openForCard.length} PR(s) are open after ${op.t}`);
			if (expectDone) strictEqual(card.status, "done", `${bot}/${name} should be done after ${op.t}, is ${card.status}`);
			else if (card.status === "done" && slot.phase === "live") ok(false, `${bot}/${name} is done while its watch is live after ${op.t}`);
		}
	}
	const seen = new Map();
	for (const comment of state.comments) {
		seen.set(comment.body, (seen.get(comment.body) ?? 0) + 1);
	}
	for (const [body, n] of seen) strictEqual(n, 1, `merged comment repeated: ${body}`);
	for (const key of merged) ok([...seen.keys()].some((body) => body.includes(`#${key.split("#")[1]}`)), `missing merged comment for ${key}`);
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
