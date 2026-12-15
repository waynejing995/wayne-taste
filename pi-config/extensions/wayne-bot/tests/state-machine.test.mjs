/**
 * U39 & R19/U38 (I12): agent-card gone guard (`state/watches.ts::markGone` via `inbox/cli/probe.ts`)
 * and asking/state-machine invariants.
 *
 * - `phase=gone` without RESULT `done` records an event (`gone` mark + system comment by `agent-probe`),
 *   wakes the bot, and reverts `working -> open` ONLY when `(bot_slug, owner)` has 0 OPEN watched PRs;
 *   with an OPEN PR it stays `working` (comment & wake still once).
 * - `phase=gone` with RESULT `done` leaves the card unchanged with no `gone` mark or comment.
 * - A second probe pass adds nothing; `addAgent` again lifts the card back to `working`;
 *   `reconcileAutoCards` on the `gone` entry keeps `open` (0 PRs) or `working` (open PR).
 * - `phase=asking` via `probeAgents` never moves the agent card to `waiting`.
 *
 *   node tests/state-machine.test.mjs    (run through tests/groups.mjs, isolated)
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";
import { live as liveRows } from "../inbox/tests/rows.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-state-machine-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { addAgent, closeAgent, readAgents } = await jiti.import("../inbox/cli/agents.ts");
const { readObserved } = await jiti.import("../inbox/cli/observed.ts");
const { probeAgents } = await jiti.import("../inbox/cli/probe.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { agentCardAction, reconcileAutoCards, threadKey } = await jiti.import("../state/auto-cards.ts");
const { agentCardFor, bindAgentCard, createCard, inImmediate, openBoard, pendingWakes, setAgentCardStatus, showCard, upsertAutoCard } = await jiti.import("../state/board.ts");
const watches = await jiti.import("../state/watches.ts");
const { bindCardToAgent, listAgentWatches, putAgentWatch, removeAgentWatch, syncPrSnapshots, unwatchPr, watchPr } = watches;

const REPO = "o/r";
const RULES = [
	"github:",
	"  o/r:",
	"    - action: ignore",
	"agents:",
	'  "*":',
	"    - when: { event: ask }",
	"      action: do",
	"      tag: ask-wayne",
	"    - action: notify",
	"      tag: agent",
	"",
].join("\n");

const T0 = Date.UTC(2026, 11, 10, 12, 0) / 1000;

const aliveProbe = (now, o = {}) => ({
	alive: true,
	agent: "omp",
	agent_pid: 4242,
	state: "",
	session: "/s.jsonl",
	smtime: now,
	waiting: false,
	text: "pane-hash",
	rmtime: 0,
	rfile: "",
	rhash: "",
	rstatus: "",
	ropen_text: "",
	rverified: "",
	now,
	events: 1,
	...o,
});

const deadProbe = (now, o = {}) => ({
	alive: false,
	agent: "",
	agent_pid: 0,
	state: "",
	session: "",
	smtime: 0,
	waiting: false,
	text: "",
	rmtime: 0,
	rfile: "",
	rhash: "",
	rstatus: "",
	ropen_text: "",
	rverified: "",
	now,
	...o,
});

const askPayload = (id, question) => {
	const msg = {
		type: "message",
		message: {
			role: "assistant",
			stopReason: "toolUse",
			content: [{ type: "toolCall", id, name: "ask", arguments: { questions: [{ id: "q", question, options: [{ label: "yes" }, { label: "no" }] }] } }],
		},
	};
	return gzipSync(Buffer.from(JSON.stringify(msg))).toString("base64");
};

const boardDb = (store, create = false) => openBoard({ root: store.root, busyTimeoutMs: 5000, create });

const agentCard = (store, name, bot = "alfred") => {
	const db = boardDb(store);
	if (!db) return undefined;
	try {
		return agentCardFor(db, bot, name);
	} finally {
		db.close();
	}
};

const commentsOf = (store, cardId) => {
	const db = boardDb(store, true);
	try {
		return db.prepare("SELECT author, body FROM board_comments WHERE card_id = ? ORDER BY id").all(cardId).map((r) => ({ author: r.author, body: r.body }));
	} finally {
		db.close();
	}
};

const wakesFor = (store, bot = "alfred") => {
	const db = boardDb(store, true);
	try {
		return pendingWakes(db, bot);
	} finally {
		db.close();
	}
};

let failed = 0;
let seq = 0;
async function check(label, fn) {
	const dir = join(tmp, `case-${++seq}`);
	const botsDir = join(dir, "bots");
	const inboxDir = join(dir, "inbox");
	mkdirSync(inboxDir, { recursive: true });
	process.env.WAYNE_BOTS_DIR = botsDir;
	process.env.WAYNE_INBOX_DIR = inboxDir;
	makeBot(botsDir, "alfred", { inbox: inboxDir });
	writeFileSync(join(inboxDir, "rules.yaml"), RULES);
	const store = openStore(inboxDir, "alfred", botsDir);
	try {
		await fn(store, dir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? (e.stack ?? e.message) : e}`);
	}
}

try {
	await check("U39: gone + RESULT none + 0 open PRs -> card open, comment by agent-probe, wake for bot; second probe adds nothing; reconcile keeps open; agent add again -> working", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Fix bug" }, async () => aliveProbe(T0));
		const initial = agentCard(store, "n");
		strictEqual(initial.status, "working");
		strictEqual(wakesFor(store).length, 0);

		let probeAt = T0 + 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});

		const afterGone = agentCard(store, "n");
		strictEqual(afterGone.status, "open", "0 open PRs reverts working -> open");
		deepStrictEqual(commentsOf(store, afterGone.id), [{ author: "agent-probe", body: "agent n gone without RESULT done" }]);
		const wakes1 = wakesFor(store);
		strictEqual(wakes1.length, 1, "one wake row for the bot");
		strictEqual(wakes1[0].cardId, afterGone.id);
		strictEqual(wakes1[0].actor, "agent-probe");
		strictEqual(wakes1[0].kind, "comment");
		strictEqual(wakes1[0].comment?.body, "agent n gone without RESULT done");
		ok(listAgentWatches(store)[0]?.gone?.at, "entry.gone.at recorded");
		ok(liveRows(store).some((r) => r.key.startsWith("agents:n:gone:")), "ended gone ledger row recorded");

		// Second probe pass while still gone adds nothing.
		probeAt += 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});
		strictEqual(agentCard(store, "n").status, "open");
		strictEqual(commentsOf(store, afterGone.id).length, 1, "comment still once after second probe");
		strictEqual(wakesFor(store).length, 1, "wake still once after second probe");

		// Reconcile on the gone entry keeps open (neither lifts to working nor closes to done).
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n").status, "open", "reconcile on the gone entry keeps open");

		// Re-registering `n` writes a fresh entry (no `gone`) and lifts the card back to working.
		await addAgent(store, { name: "n", mux: "tern", pane: "2", goal: "Fix bug" }, async () => aliveProbe(probeAt + 60));
		strictEqual(listAgentWatches(store)[0]?.gone, undefined, "re-add clears gone mark");
		strictEqual(agentCard(store, "n").status, "working", "agent add again lifts card back to working");
	});

	await check("U39: gone + 1 open watched PR -> card moves to waiting, comment once, wake for bot; reconcile keeps waiting; merging PR later reverts to open", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Ship PR" }, async () => aliveProbe(T0));
		watchPr(store, REPO, 1, "n");
		const card = agentCard(store, "n");
		strictEqual(card.status, "working");

		let probeAt = T0 + 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});

		strictEqual(agentCard(store, "n").status, "waiting", "open PR holds gone card at waiting");
		const goneComments = commentsOf(store, card.id).filter((c) => c.body === "agent n gone without RESULT done");
		deepStrictEqual(goneComments, [{ author: "agent-probe", body: "agent n gone without RESULT done" }]);
		const wakes = wakesFor(store).filter((w) => w.actor === "agent-probe");
		strictEqual(wakes.length, 1, "wake created even when card moves to waiting");

		// Second probe pass adds nothing.
		probeAt += 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});
		strictEqual(commentsOf(store, card.id).filter((c) => c.body === "agent n gone without RESULT done").length, 1);
		strictEqual(wakesFor(store).filter((w) => w.actor === "agent-probe").length, 1);

		// Reconcile keeps it waiting while PR is open.
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n").status, "waiting");

		// Once the open PR merges, the gone watch settles waiting -> open.
		syncPrSnapshots(store, REPO, [{ number: 1, prState: "MERGED", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "h1" }]);
		strictEqual(agentCard(store, "n").status, "open", "after last PR merges, gone watch reverts waiting -> open");
	});

	await check("I12: gone open card + watchPr lifts it to waiting, and reconcile keeps it waiting", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Reopen gate" }, async () => aliveProbe(T0));
		strictEqual(agentCard(store, "n").status, "working");

		// The gone guard reverts working -> open while the owner has 0 open watched PRs.
		const probeAt = T0 + 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});
		strictEqual(agentCard(store, "n").status, "open", "0 open PRs reverts working -> open");

		// A PR watched for the gone owner re-opens the done gate: the card moves to waiting.
		watchPr(store, REPO, 7, "n");
		strictEqual(agentCard(store, "n").status, "waiting", "watchPr lifts the gone guard's open card to waiting");

		// Reconcile agrees with the same rule: the open PR keeps the card waiting.
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n").status, "waiting", "reconcile keeps the lifted card waiting");

		// Unwatching the last PR with the agent gone reverts to open (0 open PRs + gone -> open), not done.
		unwatchPr(store, REPO, 7);
		strictEqual(agentCard(store, "n").status, "open", "the last PR unwatched, the gone card reverts to open, not done");
	});

	await check("I12: reconcile itself applies the keep rule — a gone open card lifts to waiting when an open PR appears", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Reconcile gate" }, async () => aliveProbe(T0));
		const probeAt = T0 + 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});
		strictEqual(agentCard(store, "n").status, "open");

		// The open PR watch is inserted directly, so no watch-write path settles the card first: reconcile must apply the same rule.
		const db = boardDb(store, true);
		try {
			db.prepare("INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at) VALUES (?, ?, ?, ?, '', ?)").run("alfred", REPO, 7, "n", "2026-12-10T12:00:00.000Z");
		} finally {
			db.close();
		}
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n").status, "waiting", "reconcile lifts the gone open card: the open PR holds it waiting");
	});

	await check("I12: open card bound to an absent watch lifts to waiting on watchPr; the last PR unwatch closes it", async (store) => {
		// A thread card bound to an agent that never started: no watch exists, the bind leaves the card open.
		const db = boardDb(store, true);
		let cardId;
		try {
			cardId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c1", "r1"),
				eventKey: "r1",
				title: "Thread work",
				kind: "work",
				status: "open",
				owner: "alfred",
			}).id;
			const bound = inImmediate(db, () => bindCardToAgent(db, "alfred", cardId, "alfred", "n"));
			strictEqual(bound.status, "open", "no watch binds without lifting");
		} finally {
			db.close();
		}

		watchPr(store, REPO, 7, "n");
		strictEqual(agentCard(store, "n")?.id, cardId, "the bound card stays the resolved card");
		strictEqual(agentCard(store, "n")?.status, "waiting", "watchPr lifts a bound open card whose watch is absent to waiting");
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n")?.status, "waiting", "reconcile keeps it waiting");

		// An absent watch with no open PR closes the card: working = live agent; waiting = open PR.
		unwatchPr(store, REPO, 7);
		const after = boardDb(store, true);
		try {
			strictEqual(showCard(after, cardId).card.status, "done", "absent watch: the last PR unwatch closes the bound card");
		} finally {
			after.close();
		}
	});

	await check("I12: open card bound to a closing watch lifts to waiting on watchPr; the last PR unwatch closes it", async (store) => {
		putAgentWatch(store, { name: "n", mux: "tern", host: "local", pane: "1", since: "s", closing: { at: "t", ack: "none", note: "k" } });
		const db = boardDb(store, true);
		let cardId;
		try {
			cardId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c1b", "r1b"),
				eventKey: "r1b",
				title: "Bound closing thread",
				kind: "work",
				status: "open",
				owner: "alfred",
			}).id;
			const bound = inImmediate(db, () => bindCardToAgent(db, "alfred", cardId, "alfred", "n"));
			strictEqual(bound.status, "open", "a closing watch binds without lifting");
		} finally {
			db.close();
		}

		watchPr(store, REPO, 7, "n");
		strictEqual(agentCard(store, "n")?.status, "waiting", "watchPr lifts a bound open card whose watch is closing to waiting");
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n")?.status, "waiting", "reconcile keeps it waiting");

		// A closing watch with no open PR closes the card.
		unwatchPr(store, REPO, 7);
		const after = boardDb(store, true);
		try {
			strictEqual(showCard(after, cardId).card.status, "done", "closing watch: the last PR unwatch closes the bound card");
		} finally {
			after.close();
		}
	});

	await check("I12: binding a card to a gone watch follows the gone rule, not the live lift", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Bind gate" }, async () => aliveProbe(T0));
		const probeAt = T0 + 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});
		strictEqual(agentCard(store, "n").status, "open", "0 open PRs reverts working -> open");

		// A card bound to the gone watch is not lifted: working needs a live agent, waiting an open PR.
		const db = boardDb(store, true);
		try {
			const bound = inImmediate(db, () => {
				const card = upsertAutoCard(db, "alfred", { sourceKey: threadKey("c2", "r2"), eventKey: "r2", title: "Later root", kind: "work", status: "open", owner: "alfred" });
				return bindCardToAgent(db, "alfred", card.id, "alfred", "n");
			});
			strictEqual(bound.status, "open", "a gone watch with 0 open PRs does not lift a bound card");
		} finally {
			db.close();
		}

		// With an open PR the same bind lifts: the gone rule holds the card at waiting.
		watchPr(store, REPO, 7, "n");
		const db2 = boardDb(store, true);
		try {
			const lifted = inImmediate(db2, () => {
				const card = upsertAutoCard(db2, "alfred", { sourceKey: threadKey("c3", "r3"), eventKey: "r3", title: "PR root", kind: "work", status: "open", owner: "alfred" });
				return bindCardToAgent(db2, "alfred", card.id, "alfred", "n");
			});
			strictEqual(lifted.status, "waiting", "a gone watch with an open PR lifts the bound card to waiting");
		} finally {
			db2.close();
		}
	});

	await check("U39: gone + RESULT status done -> card unchanged, no gone mark, no gone comment, no wake", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Done task" }, async () => aliveProbe(T0));
		const card = agentCard(store, "n");
		const probeAt = T0 + 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "done", rmtime: probeAt, rhash: "1".repeat(16) }),
		});

		strictEqual(agentCard(store, "n").status, "working", "RESULT done keeps card unchanged");
		strictEqual(listAgentWatches(store)[0]?.gone, undefined, "no gone mark on RESULT done");
		strictEqual(commentsOf(store, card.id).length, 0, "no comment on RESULT done");
		strictEqual(wakesFor(store).length, 0, "no wake on RESULT done");
	});

	await check("U39: open PR of another owner or closed PR of n does not block working -> open on gone", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Scoped PR check" }, async () => aliveProbe(T0));
		watchPr(store, REPO, 10, "other");
		watchPr(store, REPO, 11, "n");
		syncPrSnapshots(store, REPO, [{ number: 11, prState: "CLOSED", ciState: null, reviewVerdict: null, headSha: "h1" }]);

		const probeAt = T0 + 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});
		strictEqual(agentCard(store, "n").status, "open", "only open PRs owned by n keep the card working");
	});

	await check("U39: bound teams-thread card goes working -> open on gone without RESULT done, and lifts back on addAgent", async (store) => {
		const db = boardDb(store, true);
		let cardId;
		try {
			cardId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c1", "r1"),
				eventKey: "r1",
				title: "Thread work",
				kind: "work",
				status: "open",
				owner: "alfred",
			}).id;
		} finally {
			db.close();
		}

		await addAgent(store, { name: "n", mux: "tern", pane: "1", card: cardId }, async () => aliveProbe(T0));
		strictEqual(agentCard(store, "n")?.id, cardId);
		strictEqual(agentCard(store, "n")?.status, "working");

		const probeAt = T0 + 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});

		const afterGone = agentCard(store, "n");
		strictEqual(afterGone.id, cardId);
		strictEqual(afterGone.sourceKey, threadKey("c1", "r1"));
		strictEqual(afterGone.status, "open");
		deepStrictEqual(commentsOf(store, cardId), [{ author: "agent-probe", body: "agent n gone without RESULT done" }]);
		strictEqual(wakesFor(store).length, 1);

		await addAgent(store, { name: "n", mux: "tern", pane: "2" }, async () => aliveProbe(probeAt + 60));
		strictEqual(agentCard(store, "n").status, "working");
	});

	await check("U39: markGone direct guards (wrong since, closing watch, repeat call, missing watch)", async (store) => {
		strictEqual(typeof watches.markGone, "function", "state/watches.ts must export markGone");
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Guards" }, async () => aliveProbe(T0));
		const [entry] = readAgents(store);
		const card = agentCard(store, "n");

		// Wrong since -> no change.
		deepStrictEqual(watches.markGone(store, "n", "wrong-since", ""), { status: "working" });
		strictEqual(listAgentWatches(store)[0]?.gone, undefined);
		strictEqual(commentsOf(store, card.id).length, 0);

		// Missing watch -> empty object, no change.
		deepStrictEqual(watches.markGone(store, "absent", entry.since, ""), {});

		// Matching since -> transitions working -> open once; repeat call is idempotent.
		deepStrictEqual(watches.markGone(store, "n", entry.since, "partial"), { status: "open" });
		strictEqual(agentCard(store, "n").status, "open");
		strictEqual(commentsOf(store, card.id).length, 1);
		strictEqual(wakesFor(store).length, 1);

		deepStrictEqual(watches.markGone(store, "n", entry.since, ""), { status: "open" });
		strictEqual(commentsOf(store, card.id).length, 1, "repeat markGone adds no second comment");
		strictEqual(wakesFor(store).length, 1, "repeat markGone adds no second wake");

		// Closing watch -> markGone makes no change.
		await addAgent(store, { name: "c", mux: "tern", pane: "2", goal: "Closing" }, async () => aliveProbe(T0));
		await closeAgent(store, "c", { ack: "none", note: "done" }, async () => aliveProbe(T0, { waiting: true }));
		const closingEntry = readAgents(store).find((e) => e.name === "c");
		deepStrictEqual(watches.markGone(store, "c", closingEntry.since, ""), { status: "done" });
		strictEqual(readAgents(store).find((e) => e.name === "c")?.gone, undefined);
	});

	await check("U39: comment insert failure rolls back entry.gone so the next probe pass retries and wakes the bot", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Retry gone" }, async () => aliveProbe(T0));
		const card = agentCard(store, "n");
		const db = boardDb(store, true);
		try {
			db.exec("CREATE TRIGGER fail_gone_comment BEFORE INSERT ON board_comments BEGIN SELECT RAISE(ABORT, 'fail comment insert'); END");
		} finally {
			db.close();
		}

		let probeAt = T0 + 60;
		let err;
		try {
			await probeAgents(store, {
				stallMin: 30,
				digestMin: 30,
				noDigest: true,
				now: () => probeAt * 1000,
				probe: async () => deadProbe(probeAt, { rstatus: "" }),
			});
		} catch (e) {
			err = e;
		}
		ok(err && String(err.message).includes("fail comment insert"), `expected comment failure to propagate, got ${err}`);
		strictEqual(listAgentWatches(store)[0]?.gone, undefined, "entry.gone rolled back when comment fails");
		strictEqual(readObserved(store).watches.n?.phase, "working", "observed phase stays working so next probe retries");
		strictEqual(commentsOf(store, card.id).length, 0);
		strictEqual(wakesFor(store).length, 0);
		strictEqual(agentCard(store, "n").status, "working");

		const db2 = boardDb(store, true);
		try {
			db2.exec("DROP TRIGGER fail_gone_comment");
		} finally {
			db2.close();
		}

		probeAt += 60;
		await probeAgents(store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			now: () => probeAt * 1000,
			probe: async () => deadProbe(probeAt, { rstatus: "" }),
		});
		strictEqual(agentCard(store, "n").status, "open", "retry after trigger drop reverts working -> open");
		deepStrictEqual(commentsOf(store, card.id), [{ author: "agent-probe", body: "agent n gone without RESULT done" }]);
		strictEqual(wakesFor(store).length, 1, "retry creates the bot wake");
		ok(listAgentWatches(store)[0]?.gone?.at, "entry.gone set on retry");
	});

	await check("R19/U38: phase=asking via probeAgents never moves the agent card to waiting (even when rules tag it ask-wayne)", async (store) => {
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Ask test" }, async () => aliveProbe(T0));
		const card = agentCard(store, "n");
		strictEqual(card.status, "working");

		// Two probe sightings emit event=ask (tagged ask-wayne by RULES) and set phase="asking".
		for (const dt of [60, 120]) {
			const probeAt = T0 + dt;
			await probeAgents(store, {
				stallMin: 30,
				digestMin: 30,
				noDigest: true,
				now: () => probeAt * 1000,
				probe: async () => aliveProbe(probeAt, { state: "blocked", ask: askPayload("toolu_ask_1", "Which branch?") }),
			});
		}

		strictEqual(readObserved(store).watches.n?.phase, "asking");
		const askRow = liveRows(store).find((r) => r.key === "agents:n:ask:toolu_ask_1");
		ok(askRow, "ask row recorded in ledger");
		strictEqual(askRow.tag, "ask-wayne");
		strictEqual(agentCard(store, "n").status, "working", "phase=asking never moves agent card to waiting");

		const db = boardDb(store, true);
		try {
			strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_cards WHERE status = 'waiting'").get().n, 0, "no card in waiting status");
			strictEqual(showCard(db, card.id).card.status, "working");
		} finally {
			db.close();
		}

		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n").status, "working", "reconcile keeps card working");

		// Also check agentCardAction directly: never emits waiting across any status or PR count.
		for (const status of ["open", "working", "waiting", "done", "dismissed", undefined]) {
			for (const prs of [0, 1]) {
				for (const entry of [
					undefined,
					{ name: "n", mux: "tern", host: "local", pane: "1", since: "s" },
					{ name: "n", mux: "tern", host: "local", pane: "1", since: "s", gone: { at: "t" } },
					{ name: "n", mux: "tern", host: "local", pane: "1", since: "s", closing: { at: "t", ack: "a", note: "k" } },
				]) {
					const act = agentCardAction("alfred", entry, prs, status);
					if ("upsert" in act) ok(act.upsert.status !== "waiting", `agentCardAction never upserts waiting (status=${status}, prs=${prs})`);
				}
			}
		}
	});

	await check("D: watchPr changing owner of an existing watch settles both the previous and new owner", async (store) => {
		await addAgent(store, { name: "a", mux: "tern", pane: "1", goal: "Old owner" }, async () => aliveProbe(T0));
		watchPr(store, REPO, 1, "a");
		await closeAgent(store, "a", { ack: "none", note: "closing" }, async () => aliveProbe(T0, { waiting: true }));
		strictEqual(agentCard(store, "a").status, "waiting", "open PR holds closing owner a at waiting");

		await addAgent(store, { name: "b", mux: "tern", pane: "2", goal: "New owner" }, async () => aliveProbe(T0));
		const probeAt = T0 + 60;
		await probeAgents(store, { stallMin: 30, digestMin: 30, noDigest: true, now: () => probeAt * 1000, probe: async () => deadProbe(probeAt, { rstatus: "" }) });
		strictEqual(agentCard(store, "b").status, "open", "gone owner b with 0 PRs is open");

		// Transfer PR 1 from a to b: a loses its last PR -> done; b gains an open PR -> waiting.
		watchPr(store, REPO, 1, "b");
		strictEqual(agentCard(store, "a").status, "done", "previous owner a settled to done");
		strictEqual(agentCard(store, "b").status, "waiting", "new owner b lifted to waiting");
	});

	await check("E: bound card that went done keeps its agent: watchPr lifts it and merge comment lands on it", async (store) => {
		const db = boardDb(store, true);
		let cardId;
		try {
			cardId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c1", "r1"),
				eventKey: "r1",
				title: "Bound thread",
				kind: "work",
				status: "open",
				owner: "alfred",
			}).id;
			inImmediate(db, () => bindAgentCard(db, "alfred", cardId, "alfred", "n", { activate: false }));
		} finally {
			db.close();
		}

		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Bound thread" }, async () => aliveProbe(T0));
		strictEqual(agentCard(store, "n")?.status, "working");
		strictEqual(removeAgentWatch(store, "n"), true);
		strictEqual(agentCard(store, "n")?.id, cardId, "agentCardFor still resolves the done bound card");
		strictEqual(agentCard(store, "n")?.status, "done");

		watchPr(store, REPO, 9, "n");
		const afterWatch = agentCard(store, "n");
		strictEqual(afterWatch?.id, cardId);
		strictEqual(afterWatch?.status, "waiting", "watchPr lifts done bound card to waiting");
		ok(commentsOf(store, cardId).some((c) => c.body === "watching PR o/r#9"), "watching PR comment landed on bound card");

		// Even if the bound card is done when the PR merges, the merge comment still lands on it.
		removeAgentWatch(store, "n");
		const db2 = boardDb(store, true);
		try {
			db2.prepare("UPDATE board_cards SET status = 'done' WHERE id = ?").run(cardId);
		} finally {
			db2.close();
		}
		syncPrSnapshots(store, REPO, [{ number: 9, prState: "MERGED", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "h1" }]);
		ok(commentsOf(store, cardId).some((c) => c.body === "PR o/r#9 merged"), "merge comment landed on done bound card");
	});

	await check("E: bound card + closeAgent -> done, watchPr later lifts it to waiting", async (store) => {
		const db = boardDb(store, true);
		let cardId;
		try {
			cardId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c1b", "r1b"),
				eventKey: "r1b",
				title: "Bound closing thread",
				kind: "work",
				status: "open",
				owner: "alfred",
			}).id;
		} finally {
			db.close();
		}

		await addAgent(store, { name: "n", mux: "tern", pane: "1", card: cardId }, async () => aliveProbe(T0));
		strictEqual(agentCard(store, "n")?.status, "working");
		await closeAgent(store, "n", { ack: "none", note: "done" }, async () => aliveProbe(T0, { waiting: true }));
		strictEqual(agentCard(store, "n")?.id, cardId);
		strictEqual(agentCard(store, "n")?.status, "done");

		watchPr(store, REPO, 10, "n");
		const afterWatch = agentCard(store, "n");
		strictEqual(afterWatch?.id, cardId);
		strictEqual(afterWatch?.status, "waiting", "watchPr on closing bound card lifts done -> waiting");
	});

	await check("E: agentCardFor fallback picks newest non-dismissed card (newer done beats older live)", async (store) => {
		const db = boardDb(store, true);
		let olderLiveId;
		let newerDoneId;
		try {
			olderLiveId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c1", "old"),
				eventKey: "old",
				title: "Older live",
				kind: "work",
				status: "working",
				owner: "alfred",
				agentName: "n",
			}).id;
			newerDoneId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c1", "new"),
				eventKey: "new",
				title: "Newer done",
				kind: "work",
				status: "open",
				owner: "alfred",
				agentName: "n",
			}).id;
			db.prepare("UPDATE board_cards SET updated_at = '2026-12-10T01:00:00.000Z' WHERE id = ?").run(olderLiveId);
			db.prepare("UPDATE board_cards SET status = 'done', updated_at = '2026-12-10T02:00:00.000Z' WHERE id = ?").run(newerDoneId);
			strictEqual(agentCardFor(db, "alfred", "n")?.id, newerDoneId, "newer done card must beat older live card");
		} finally {
			db.close();
		}

		watchPr(store, REPO, 12, "n");
		syncPrSnapshots(store, REPO, [{ number: 12, prState: "MERGED", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "h1" }]);
		ok(commentsOf(store, newerDoneId).some((c) => c.body === "PR o/r#12 merged"), "PR merge comment lands on newer card");
		strictEqual(commentsOf(store, olderLiveId).length, 0, "older live card gets no PR comment");
	});

	// R3-1: addAgent rewrites `since` on every call, so a live-watch upsert must never reopen a `done`
	// non-agent-keyed bound card (only explicit `--card`/`board update --agent` rebinding or keptCardStatus lifts it).
	await check("R3-1: a done bound card closed during the live session stays done across re-addAgent, watchPr+merge, markGone and reconcile", async (store) => {
		writeFileSync(store.file("rules.yaml"), "github:\n  o/r:\n    - action: ignore\n");
		const db = boardDb(store, true);
		let cardId;
		try {
			cardId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c7", "r7"),
				eventKey: "r7",
				title: "Thread",
				kind: "work",
				status: "open",
				owner: "alfred",
			}).id;
		} finally {
			db.close();
		}
		await addAgent(store, { name: "n", mux: "tern", pane: "1", card: cardId }, async () => aliveProbe(T0));
		strictEqual(agentCard(store, "n").status, "working");

		// The user closes the card by hand while the session runs (updated_at strictly before the next addAgent's since).
		const doneDb = boardDb(store, true);
		try {
			setAgentCardStatus(doneDb, "alfred", cardId, "done", new Date(Date.now() - 5000).toISOString());
		} finally {
			doneDb.close();
		}
		strictEqual(agentCard(store, "n").status, "done");

		// Calling addAgent again for the same live session stamps a newer `since`, and must NOT reopen the card.
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "Thread" }, async () => aliveProbe(T0 + 60));
		strictEqual(agentCard(store, "n").status, "done", "second addAgent for the same session must not reopen a done bound card");

		// Watching a PR and merging it must not reopen it while live either.
		watchPr(store, REPO, 21, "n");
		strictEqual(agentCard(store, "n").status, "done", "watchPr on live watch must not reopen a done bound card");
		syncPrSnapshots(store, REPO, [{ number: 21, prState: "MERGED" }]);
		strictEqual(agentCard(store, "n").status, "done", "the merge settle must not reopen a done bound card");

		// Reconcile and markGone keep the done bound card done.
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n").status, "done", "reconcile must not reopen a done bound card");

		const currentSince = listAgentWatches(store).find((a) => a.name === "n")?.since;
		deepStrictEqual(watches.markGone(store, "n", currentSince, ""), { status: "done" });
		strictEqual(agentCard(store, "n").status, "done", "markGone must not reopen a done bound card");
	});

	await check("R3-1: a new session reusing the name leaves the done bound card done; explicit --card and open->working still lift", async (store) => {
		writeFileSync(store.file("rules.yaml"), "github:\n  o/r:\n    - action: ignore\n");
		const db = boardDb(store, true);
		let cardId;
		try {
			cardId = upsertAutoCard(db, "alfred", {
				sourceKey: threadKey("c8", "r8"),
				eventKey: "r8",
				title: "Thread",
				kind: "work",
				status: "open",
				owner: "alfred",
			}).id;
			inImmediate(db, () => bindCardToAgent(db, "alfred", cardId, "alfred", "n"));
		} finally {
			db.close();
		}
		await addAgent(store, { name: "n", mux: "tern", pane: "1", goal: "First session" }, async () => aliveProbe(T0, { agent_pid: 4242, session: "/s1.jsonl" }));
		strictEqual(agentCard(store, "n").status, "working");

		// Close the bound card, then start a brand-new session reusing the same name "n".
		const doneDb = boardDb(store, true);
		try {
			setAgentCardStatus(doneDb, "alfred", cardId, "done", "2026-12-10T01:00:00.000Z");
		} finally {
			doneDb.close();
		}
		await addAgent(store, { name: "n", mux: "tern", pane: "2", goal: "Second session" }, async () => aliveProbe(T0 + 120, { agent_pid: 9999, session: "/s2.jsonl" }));
		strictEqual(agentCard(store, "n").status, "done", "a new session reusing the name must leave the done bound card done");

		putAgentWatch(store, { name: "n", mux: "tern", host: "local", pane: "2", since: "2026-12-11 09:00:00" });
		strictEqual(agentCard(store, "n").status, "done", "putAgentWatch with newer since must leave the done bound card done");

		// Explicit --card rebinding lifts a done bound card to working.
		await addAgent(store, { name: "n", mux: "tern", pane: "2", card: cardId }, async () => aliveProbe(T0 + 180, { agent_pid: 9999, session: "/s2.jsonl" }));
		strictEqual(agentCard(store, "n").status, "working", "explicit --card rebinding lifts a done bound card to working");

		// An `open` bound card still lifts to `working` on a live-watch upsert.
		const openDb = boardDb(store, true);
		let openCardId;
		try {
			openCardId = upsertAutoCard(openDb, "alfred", {
				sourceKey: threadKey("c9", "r9"),
				eventKey: "r9",
				title: "Open bound thread",
				kind: "work",
				status: "open",
				owner: "alfred",
			}).id;
			inImmediate(openDb, () => bindAgentCard(openDb, "alfred", openCardId, "alfred", "m", { activate: false }));
		} finally {
			openDb.close();
		}
		await addAgent(store, { name: "m", mux: "tern", pane: "3", goal: "Open bound" }, async () => aliveProbe(T0 + 240));
		strictEqual(agentCard(store, "m").status, "working", "open bound card lifts to working on addAgent");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
