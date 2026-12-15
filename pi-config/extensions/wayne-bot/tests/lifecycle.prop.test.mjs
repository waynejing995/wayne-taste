/**
 * U10 (I2): fast-check model test over the agent-card done gate. The model computes expectations
 * independently of `agentCardAction`: after every step, at most one card per agent key, a card is done
 * exactly when the model says so, never done while the model has open PRs, at most one merged comment
 * per (bot, PR), ops on one bot leave the other bot's watches and agent cards unchanged, and a gone,
 * non-waited slot's card is working exactly while the model has an open PR for it, else open [I12].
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
const { stamp } = await jiti.import("../inbox/cli/ledger.ts");
const { agentKey, reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { createCard, inImmediate, openBoard, setAgentCardStatus } = await jiti.import("../state/board.ts");
const { bindCardToAgent, closePrWatch, markGone, putAgentWatch, removeAgentWatch, unwatchPr, watchPr } = await jiti.import("../state/watches.ts");
const { openState } = await jiti.import("../state/db.ts");
const { agentCardFor, updateCardTx } = await jiti.import("../state/board.ts");
const { recordAgentRow } = await jiti.import("../inbox/cli/agents.ts");
const { drainInbound } = await jiti.import("../state/auto-cards.ts");
const { withWrite } = await jiti.import("../state/db.ts");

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

const BASE_MS = Date.now() + 60_000;
const sinceStr = (n) => (n === 0 ? "s0" : stamp(new Date(BASE_MS + n * 60_000), true));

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
	await check("U10: bind -> watchPr (absent) -> putAgentWatch keeps waiting until reconcile projects working", () => {
		const detRoot = join(tmp, "det-bind-watch-readd");
		const detInbox = join(detRoot, "alpha", "inbox");
		mkdirSync(detInbox, { recursive: true });
		writeFileSync(join(detInbox, "rules.yaml"), RULES);
		makeBot(detRoot, "alpha", { inbox: detInbox });
		const detStore = openStore(detInbox, "alpha", detRoot);

		const db = openBoard({ root: detRoot, busyTimeoutMs: 5000, create: true });
		let cardId;
		try {
			const card = createCard(db, new Set(["alpha"]), "alpha", { title: "bind n", owner: "alpha" });
			cardId = card.result.id;
			inImmediate(db, () => bindCardToAgent(db, "alpha", cardId, "alpha", "n"));
		} finally {
			db.close();
		}
		strictEqual(cardOf(detRoot, "alpha", "n")?.status, "open");

		watchPr(detStore, REPO, 1, "n");
		strictEqual(cardOf(detRoot, "alpha", "n")?.status, "waiting");

		// putAgentWatch runs upsertAutoCard(liftOpen), which keeps waiting until the next projection/reconcile [design.md].
		putAgentWatch(detStore, entryOf("n", sinceStr(1)));
		strictEqual(cardOf(detRoot, "alpha", "n")?.status, "waiting");

		reconcileAutoCards(detRoot, { dryRun: false });
		strictEqual(cardOf(detRoot, "alpha", "n")?.status, "working");
	});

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
			fc.record({ t: fc.constant("channelRoot"), bot: fc.constantFrom(...BOTS) }),
			fc.record({ t: fc.constant("bindRoot"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES) }),
			fc.record({ t: fc.constant("closeBound"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES) }),
			fc.record({ t: fc.constant("gone"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES), result: fc.constantFrom("done", "none") }),
			fc.record({ t: fc.constant("goneAgain"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES) }),
			fc.record({ t: fc.constant("asking"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES), retag: fc.boolean() }),
			fc.record({ t: fc.constant("waitCard"), bot: fc.constantFrom(...BOTS), name: fc.constantFrom(...NAMES) }),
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
				for (const bot of BOTS) model[bot] = Object.fromEntries(NAMES.map((name) => [name, { phase: "absent", since: 0, open: false, prs: new Set(), gone: false }]));
				const merged = new Set();
				// Channel roots the model opened (key, bot, bound, status), and the cards `board wait` moved to waiting.
				const channelRoots = [];
				const waitedCards = new Set();
				const activeRoot = (bot, name) => channelRoots.find((r) => r.bot === bot && r.bound === name && !r.superseded);
				const settleRootPrLoss = (bot, name) => {
					const s = model[bot][name];
					const r = activeRoot(bot, name);
					if (!r || s.prs.size > 0) return;
					if (s.phase !== "live" && (r.status === "working" || r.status === "waiting")) r.status = "done";
					else if (s.phase === "live" && s.gone && (r.status === "working" || r.status === "waiting")) r.status = "open";
				};
				// A later bind of (bot, name) supersedes the roots bound to it before: bindCardToAgent dismisses an unheld live holder and leaves done/held cards.
				const supersedeRoots = (bot, name, keep) => {
					for (const r of channelRoots) {
						if (r.bot === bot && r.bound === name && r.key !== keep) {
							r.superseded = true;
							if (r.status !== "done" && r.status !== "needs_you") r.status = "dismissed";
						}
					}
				};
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
						supersedeRoots(op.bot, op.name);
					} else if (op.t === "board-update-agent") {
						slot.phase = "live";
						slot.gone = false;
						slot.since += 1;
						putAgentWatch(store, entryOf(op.name, sinceStr(slot.since)));
						const r = activeRoot(op.bot, op.name);
						if (r && r.status === "open") r.status = "working";
					} else if (op.t === "watch") {
						watchPr(store, REPO, op.pr, op.name);
						// A PR has one owner per bot: watching it moves it from any other name, which loses its open PR.
						for (const other of NAMES) {
							if (other !== op.name && model[op.bot][other].prs.delete(op.pr)) settleRootPrLoss(op.bot, other);
						}
						slot.prs.add(op.pr);
						// A PR watched after the agent closed keeps the card, so the done expectation lifts.
						if (slot.phase !== "live") slot.open = false;
						const r = activeRoot(op.bot, op.name);
						if (r && r.status !== "needs_you") {
							if (slot.phase === "live" && !slot.gone) {
								if (r.status === "open") r.status = "working";
							} else if (r.status === "open" || r.status === "working" || r.status === "done") {
								r.status = "waiting";
							}
						}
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
						for (const name of NAMES) {
							if (model[op.bot][name].prs.delete(op.pr)) settleRootPrLoss(op.bot, name);
						}
					} else if (op.t === "unwatch") {
						const row = openState(runRoot, { write: false, busyTimeoutMs: 5000 });
						const open = row?.prepare("SELECT owner FROM pr_watches WHERE bot_slug = ? AND repo = ? AND number = ? AND closed_at IS NULL").get(op.bot, REPO, op.pr);
						row?.close();
						if (open) {
							unwatchPr(store, REPO, op.pr);
							const ownerName = String(open.owner);
							if (model[op.bot][ownerName]?.prs.delete(op.pr)) settleRootPrLoss(op.bot, ownerName);
						}
					} else if (op.t === "channelRoot") {
						// A Wayne-authored #wayne-agent root through the real insert path (board_inbound -> drain): its card is open, never working.
						const rootId = `r${++seq}`;
						const body = { type: "root", by: "wayne", teamId: "t", channelId: "c", rootId, title: "Wayne asked", author: op.bot };
						withWrite(runRoot, (db) => db.prepare("INSERT INTO board_inbound (id, body, created_at) VALUES (?, ?, ?)").run(`in-${seq}`, JSON.stringify(body), "2026-01-01T00:00:00.000Z"));
						drainInbound(runRoot);
						channelRoots.push({ key: `teams-thread:c:${rootId}`, bot: op.bot, bound: null, status: "open" });
					} else if (op.t === "bindRoot") {
						// Bind the oldest unbound Wayne root of this bot to (bot, name) through the real bind path.
						const root = channelRoots.find((r) => r.bot === op.bot && r.bound === null);
						if (root) {
							const db = openBoard({ root: runRoot, busyTimeoutMs: 5000, create: true });
							try {
								const card = db.prepare("SELECT id FROM board_cards WHERE source_key = ?").get(root.key);
								inImmediate(db, () => bindCardToAgent(db, op.bot, Number(card.id), op.bot, op.name));
							} finally {
								db.close();
							}
							supersedeRoots(op.bot, op.name, root.key);
							root.bound = op.name;
							root.status = slot.phase === "live" ? (slot.gone ? (slot.prs.size > 0 ? "waiting" : "open") : "working") : "open";
						}
					} else if (op.t === "closeBound") {
						// A human closes the active bound channel root by hand while its watch may still be live.
						const r = activeRoot(op.bot, op.name);
						if (r && r.status !== "done" && r.status !== "needs_you") {
							const db = openBoard({ root: runRoot, busyTimeoutMs: 5000, create: true });
							try {
								const card = db.prepare("SELECT id FROM board_cards WHERE source_key = ?").get(r.key);
								if (card) inImmediate(db, () => setAgentCardStatus(db, op.bot, Number(card.id), "done"));
							} finally {
								db.close();
							}
							r.status = "done";
						}
					} else if (op.t === "gone" || op.t === "goneAgain") {
						// The gone guard: a live watch the probe finds gone without RESULT done. `goneAgain` repeats the probe.
						// The model computes the expectation from its own PR count, never from agentCardAction.
						const applies = slot.phase === "live" && (op.t === "gone" ? !slot.gone && op.result !== "done" : slot.gone);
						if (applies) {
							const before = goneCommentCount(runRoot);
							markGone(store, op.name, sinceStr(slot.since), op.t === "gone" ? op.result : undefined);
							if (op.t === "gone") {
								slot.gone = true;
								const r = activeRoot(op.bot, op.name);
								if (r && r.status !== "needs_you") {
									if (slot.prs.size > 0 && (r.status === "open" || r.status === "working" || r.status === "done")) r.status = "waiting";
									else if (slot.prs.size === 0 && (r.status === "working" || r.status === "waiting")) r.status = "open";
								}
							}
							// Repeat probes add no comment; a first gone adds exactly one.
							const added = goneCommentCount(runRoot) - before;
							strictEqual(added, op.t === "gone" ? 1 : 0, `${op.t} of ${op.name} added ${added} gone comment(s)`);
							// The gone rule: open PRs hold an unheld card at waiting; otherwise a working/waiting card reverts to open, while a
							// bound card already closed to done stays done and a held needs_you card stays needs_you.
							const card = cardOf(runRoot, op.bot, op.name);
							const r = activeRoot(op.bot, op.name);
							if (r && r.status === "done" && slot.prs.size === 0) {
								strictEqual(card?.status, "done", `gone ${op.name} with 0 open PRs reopened done bound card`);
							} else if (!card || !waitedCards.has(card.id)) {
								strictEqual(card.status, slot.prs.size > 0 ? "waiting" : "open", `gone ${op.name} with ${slot.prs.size} open PR(s)`);
							}
						} else if (op.t === "gone" && slot.phase === "live" && op.result === "done") {
							// A RESULT of done is not gone: the guard changes nothing and the card keeps its status.
							const before = cardOf(runRoot, op.bot, op.name)?.status;
							markGone(store, op.name, sinceStr(slot.since), "done");
							strictEqual(cardOf(runRoot, op.bot, op.name)?.status, before, `RESULT done changed ${op.name}'s card`);
						}
					} else if (op.t === "asking") {
						// The probe ask path: an ask row (optionally retagged `ask-wayne`) changes no card to waiting or needs_you.
						const id = `ask-${op.bot}-${op.name}`;
						const rules = `${RULES}agents:\n  "*":\n    - when: { event: ask }\n      action: do\n      tag: ${op.retag ? "ask-wayne" : "agent-ask"}\n`;
						writeFileSync(join(runRoot, op.bot, "inbox", "rules.yaml"), rules);
						recordAgentRow(store, { source: "agents", place: op.name, key: `agents:${op.name}:ask:${++seq}`, subject: `ask ${id}`, fields: ["event=ask", "state=ask"], note: "waiting on ask: q" });
					} else if (op.t === "waitCard") {
						// `board wait` moves a card to `needs_you` with an actor hold: it runs the same update the verb runs.
						const db = openBoard({ root: runRoot, busyTimeoutMs: 5000, create: true });
						try {
							const card = db.prepare("SELECT id FROM board_cards WHERE owner = ? AND agent_name = ? AND status IN ('open', 'working', 'waiting', 'needs_you') ORDER BY id DESC LIMIT 1").get(op.bot, op.name);
							if (card) {
								inImmediate(db, () => updateCardTx(db, new Set(BOTS), op.bot, Number(card.id), { status: "needs_you" }));
								waitedCards.add(Number(card.id));
								const r = activeRoot(op.bot, op.name);
								if (r && r.status !== "done") r.status = "needs_you";
							}
						} finally {
							db.close();
						}
					} else if (op.t === "closeAgent") {
						if (slot.phase === "live") {
							slot.phase = "closing";
							putAgentWatch(store, { ...entryOf(op.name, sinceStr(slot.since)), closing: { at: "t", ack: "a", note: "k" } });
							const r = activeRoot(op.bot, op.name);
							if (r && r.status !== "needs_you") {
								if (slot.prs.size > 0 && (r.status === "open" || r.status === "working" || r.status === "done")) r.status = "waiting";
								else if (slot.prs.size === 0 && (r.status === "working" || r.status === "waiting")) r.status = "done";
							}
						}
					} else if (op.t === "removeAgent") {
						if (slot.phase !== "absent") {
							removeAgentWatch(store, op.name);
							slot.phase = "absent";
							slot.gone = false;
							const r = activeRoot(op.bot, op.name);
							if (r && r.status !== "needs_you") {
								if (slot.prs.size > 0 && (r.status === "open" || r.status === "working" || r.status === "done")) r.status = "waiting";
								else if (slot.prs.size === 0 && (r.status === "working" || r.status === "waiting")) r.status = "done";
							}
						}
					} else {
						reconcileAutoCards(runRoot, { dryRun: false });
					}
				};
				let waitingBeforeOp = new Set();
				for (const op of ops) {
					const before = op.bot ? readOf(runRoot, op.bot === "alpha" ? "beta" : "alpha") : undefined;
					waitingBeforeOp = new Set(readOf(runRoot).all.filter((c) => c.status === "waiting").map((c) => c.id));
					apply(op);
					const state = readOf(runRoot);
					assertInvariants(state, model, merged, op, { channelRoots, waitedCards, runRoot, waitingBeforeOp });
					// The gone rule, recomputed after every op: the write paths themselves must hold it [I12].
					assertGoneRule(runRoot, model, waitedCards, op.t);
					// Reconcile after every step: project live waiting->working and closing+PR open->waiting on bound roots, and leave others unchanged.
					const rootsBefore = new Map(state.all.filter((c) => channelRoots.some((r) => r.key === c.source_key)).map((c) => [c.source_key, c.status]));
					for (const root of channelRoots) {
						if (root.superseded || root.bound === null) continue;
						const slot = model[root.bot][root.bound];
						if (slot.phase === "live" && !slot.gone && root.status === "waiting") root.status = "working";
						else if (slot.phase === "closing" && slot.prs.size > 0 && root.status === "open") root.status = "waiting";
					}
					reconcileAutoCards(runRoot, { dryRun: false });
					assertInvariants(readOf(runRoot), model, merged, { t: `${op.t}+reconcile` }, { channelRoots, waitedCards, runRoot, waitingBeforeOp });
					// Reconcile agrees with the same rule, so it holds after the pass too, exactly.
					assertGoneRule(runRoot, model, waitedCards, `${op.t}+reconcile`);
					for (const root of channelRoots) {
						const card = readOf(runRoot).all.find((c) => c.source_key === root.key);
						const slot = root.bound !== null ? model[root.bot][root.bound] : undefined;
						const expected =
							!root.superseded && slot && ((slot.phase === "live" && !slot.gone && rootsBefore.get(root.key) === "waiting") || (slot.phase === "closing" && slot.prs.size > 0 && rootsBefore.get(root.key) === "open"))
								? root.status
								: rootsBefore.get(root.key);
						strictEqual(card?.status, expected, `reconcile after ${op.t} moved root ${root.key}`);
					}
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

/** The agent card of `(bot, name)` on a run root, resolved the way every agent-card write resolves it. */
function cardOf(root, bot, name) {
	const db = openState(root, { write: false, busyTimeoutMs: 5000 });
	if (!db) return undefined;
	try {
		return agentCardFor(db, bot, name);
	} finally {
		db.close();
	}
}

/**
 * The gone rule, recomputed after every op and after the reconcile pass [I12]: a gone, non-held slot's card is
 * `waiting` exactly while the model holds at least one open PR for `(bot, name)`, else `open` (except a bound card
 * already `done` with 0 open PRs stays `done`). Cards `board wait` moved to needs_you are held — the rule never touches them.
 */
function assertGoneRule(runRoot, model, waitedCards, label) {
	for (const bot of BOTS) {
		for (const name of NAMES) {
			const slot = model[bot][name];
			if (!slot.gone || slot.phase !== "live") continue;
			const card = cardOf(runRoot, bot, name);
			if (!card || card.status === "dismissed" || waitedCards.has(card.id)) continue;
			if (card.sourceKey !== agentKey(bot, name) && card.status === "done" && slot.prs.size === 0) continue;
			const expect = slot.prs.size > 0 ? "waiting" : "open";
			strictEqual(card.status, expect, `gone ${bot}/${name} after ${label}: card ${card.status}, rule says ${expect} with ${slot.prs.size} open PR(s)`);
		}
	}
}

function readOf(root, bot) {
	const db = openState(root, { write: false, busyTimeoutMs: 5000 });
	if (!db) return { watches: [], cards: [], comments: [], prs: [], all: [], allComments: [] };
	try {
		const where = bot ? " WHERE bot_slug = ?" : "";
		const watches = db.prepare(`SELECT bot_slug, name, body FROM agent_watches${where} ORDER BY bot_slug, name`).all(...(bot ? [bot] : []));
		const prs = db.prepare(`SELECT bot_slug, owner, number, closed_at FROM pr_watches${where}`).all(...(bot ? [bot] : []));
		const cards = db
			.prepare(`SELECT id, source_key, status, owner, agent_name FROM board_cards WHERE source_key LIKE 'agent:%'${bot ? " AND owner = ?" : ""} ORDER BY source_key`)
			.all(...(bot ? [bot] : []))
			.map((c) => ({ ...c, id: Number(c.id) }));
		const comments = db.prepare("SELECT body FROM board_comments WHERE body LIKE 'PR % merged'").all();
		const all = db.prepare("SELECT id, source_key, status, owner, agent_name FROM board_cards").all().map((c) => ({ ...c, id: Number(c.id) }));
		const allComments = db.prepare("SELECT author, body FROM board_comments").all();
		return { watches, prs, cards, comments, all, allComments };
	} finally {
		db.close();
	}
}

/** The agent-probe gone comments on the store, so a repeat probe can be counted. */
function goneCommentCount(root) {
	const db = openState(root, { write: false, busyTimeoutMs: 5000 });
	if (!db) return 0;
	try {
		return Number(db.prepare("SELECT COUNT(*) AS n FROM board_comments WHERE author = 'agent-probe'").get()?.n ?? 0);
	} finally {
		db.close();
	}
}

function assertInvariants(state, model, merged, op, ctx) {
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
			// A card `board wait` moved to waiting is not done: the rule never touches it.
			const expectDone = (slot.phase === "closing" || slot.phase === "absent") && slot.prs.size === 0 && !slot.open && card.status !== "open" && !ctx.waitedCards.has(card.id);
			const openForCard = state.prs.filter((p) => p.bot_slug === card.owner && p.owner === card.agent_name && p.closed_at === null);
			if (openForCard.length > 0) ok(card.status !== "done", `${bot}/${name} is done while ${openForCard.length} PR(s) are open after ${op.t}`);
			if (expectDone) strictEqual(card.status, "done", `${bot}/${name} should be done after ${op.t}, is ${card.status}`);
			else if (card.status === "done" && slot.phase === "live") ok(false, `${bot}/${name} is done while its watch is live after ${op.t}`);
		}
	}
	// A Wayne root's card is exactly `open` until a bind: the insert path never starts it working. After the bind it keeps
	// its teams-thread source key, owner and agent name; it tracks the model's exact status (never reopened from `done` by a
	// live-watch upsert), and a later bind of the same agent supersedes it (dismissed, or done if it had already finished).
	for (const root of ctx.channelRoots) {
		const card = state.all.find((c) => c.source_key === root.key);
		ok(card, `channel root ${root.key} opened no card after ${op.t}`);
		if (root.bound === null) {
			strictEqual(card.status, "open", `unbound root ${root.key} is ${card.status}, not open, after ${op.t}`);
			ok(card.agent_name === null, `unbound root ${root.key} has an agent name after ${op.t}`);
			continue;
		}
		strictEqual(card.agent_name, root.bound, `bound root ${root.key} lost its agent name after ${op.t}`);
		strictEqual(card.owner, root.bot, `bound root ${root.key} changed owner after ${op.t}`);
		if (root.superseded) {
			ok(
				card.status === "dismissed" || card.status === "done" || (ctx.waitedCards.has(card.id) && card.status === "needs_you"),
				`superseded root ${root.key} is ${card.status} after ${op.t}`,
			);
			continue;
		}
		strictEqual(card.status, root.status, `bound root ${root.key} is ${card.status}, model expects ${root.status}, after ${op.t}`);
	}
	// No card is `needs_you` unless `board wait` moved it: the probe ask path never writes `needs_you` or `waiting` here.
	for (const card of state.all.filter((c) => c.status === "needs_you")) {
		ok(ctx.waitedCards.has(card.id), `card ${card.id} is needs_you but no board wait moved it, after ${op.t}`);
	}
	// No card is `waiting` unless it is an unheld agent card whose stopped (gone, closing, or absent) watch holds an open PR,
	// or (pre-reconcile on board-update-agent) a card that was already waiting before putAgentWatch ran liftOpen.
	for (const card of state.all.filter((c) => c.status === "waiting")) {
		ok(!ctx.waitedCards.has(card.id), `held card ${card.id} drifted to waiting after ${op.t}`);
		const slot = card.owner && card.agent_name ? model[card.owner]?.[card.agent_name] : undefined;
		const stopped = slot && (slot.phase !== "live" || slot.gone);
		const preReconcileCarry = op.t === "board-update-agent" && ctx.waitingBeforeOp?.has(card.id);
		ok(Boolean((stopped && slot.prs.size > 0) || preReconcileCarry), `card ${card.id} is waiting without a stopped watch holding an open PR, after ${op.t}`);
	}
	const seen = new Map();
	for (const comment of state.comments) {
		seen.set(comment.body, (seen.get(comment.body) ?? 0) + 1);
	}
	for (const [body, n] of seen) strictEqual(n, 1, `merged comment repeated: ${body}`);
	for (const key of merged) ok([...seen.keys()].some((body) => body.includes(`#${key.split("#")[1]}`)), `missing merged comment for ${key}`);
	// The gone guard: one agent-probe gone comment per watch (name, since), however often it is probed.
	const goneSeen = new Map();
	for (const comment of state.allComments) {
		if (comment.author === "agent-probe") goneSeen.set(comment.body, (goneSeen.get(comment.body) ?? 0) + 1);
	}
	for (const [body, n] of goneSeen) ok(n <= 1, `gone comment repeated ${n} times: ${body}`);
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
