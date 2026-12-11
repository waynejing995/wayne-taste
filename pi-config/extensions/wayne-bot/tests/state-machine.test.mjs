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
const { agentCardFor, createCard, openBoard, pendingWakes, showCard, upsertAutoCard } = await jiti.import("../state/board.ts");
const watches = await jiti.import("../state/watches.ts");
const { listAgentWatches, putAgentWatch, syncPrSnapshots, watchPr } = watches;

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

	await check("U39: gone + 1 open watched PR -> card stays working, comment once, wake for bot; reconcile keeps working; merging PR later reverts to open", async (store) => {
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

		strictEqual(agentCard(store, "n").status, "working", "open PR keeps card working");
		const goneComments = commentsOf(store, card.id).filter((c) => c.body === "agent n gone without RESULT done");
		deepStrictEqual(goneComments, [{ author: "agent-probe", body: "agent n gone without RESULT done" }]);
		const wakes = wakesFor(store).filter((w) => w.actor === "agent-probe");
		strictEqual(wakes.length, 1, "wake created even when card stays working");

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

		// Reconcile keeps it working while PR is open.
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(agentCard(store, "n").status, "working");

		// Once the open PR merges, the gone watch settles working -> open.
		syncPrSnapshots(store, REPO, [{ number: 1, prState: "MERGED", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "h1" }]);
		strictEqual(agentCard(store, "n").status, "open", "after last PR merges, gone watch reverts working -> open");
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
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
