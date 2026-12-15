/**
 * I2 regression: a probe ask row yields no card even when a rule retags it `ask-wayne`; an explicit
 * `done --verdict waiting-user` conversion of the same probe row keeps its decision/waiting card; and the
 * insert path and `reconcileAutoCards` agree on every case.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/lifecycle-ask.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";
import { live } from "../inbox/tests/rows.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-lifecycle-ask-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const { addEvent, recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { recordAgentRow } = await jiti.import("../inbox/cli/agents.ts");
const { putCursor } = await jiti.import("../state/cursors.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { rowCardSpec, reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { bindAgentCard, openBoard, listCards, pendingWakes, showCard, updateCard } = await jiti.import("../state/board.ts");
const { putAgentWatch, removeAgentWatch } = await jiti.import("../state/watches.ts");

const RULES = [
	"github:",
	"  o/r:",
	"    - action: ignore",
	"agents:",
	'  "*":',
	"    - when: { event: ask }",
	"      action: do",
	"      tag: agent-ask",
	"    - when: { event: idle }",
	"      action: do",
	"      tag: agent-no-result",
	"",
].join("\n");

let failed = 0;
async function check(label, fn) {
	const dir = mkdtempSync(join(tmp, "case-"));
	const botsDir = join(dir, "bots");
	const inboxDir = join(dir, "inbox");
	mkdirSync(inboxDir, { recursive: true });
	process.env.WAYNE_BOTS_DIR = botsDir;
	makeBot(botsDir, "alfred", { inbox: inboxDir });
	writeFileSync(join(inboxDir, "rules.yaml"), RULES);
	const store = openStore(inboxDir, "alfred", botsDir);
	try {
		await fn(store);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? (e.stack ?? e.message) : e}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const cardsOf = (store) => {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
	if (!db) return [];
	try {
		return listCards(db, { all: true });
	} finally {
		db.close();
	}
};

/** The card rows a reconcile would hold for the store's live rows: the set the insert path must agree with. */
const reconciledInbox = (store) => {
	reconcileAutoCards(store.root, { dryRun: false });
	return cardsOf(store).filter((c) => c.sourceKey?.startsWith("inbox-row:")).map((c) => ({ key: c.sourceKey, kind: c.kind, status: c.status }));
};

const probeAsk = (store, id) =>
	recordAgentRow(store, { source: "agents", place: "n", key: `agents:n:ask:${id}`, subject: "Which branch?", fields: ["event=ask", "state=ask"], note: "waiting on ask: Which branch?" }).split(" ")[1];

try {
	await check("a probe ask row (agent-ask): insert opens no card, and reconcile agrees", async (store) => {
		const out = addEvent(store, { source: "agents", place: "n", key: "agents:n:ask:42", subject: "Which branch?", fields: ["event=ask"] });
		strictEqual(out.split(" ")[0], "do", out);
		const id = out.split(" ")[1];
		strictEqual(live(store).find((r) => r.id === id).tag, "agent-ask");
		strictEqual(cardsOf(store).length, 0, "insert: an agent ask row opens no card");
		deepStrictEqual(reconciledInbox(store), [], "reconcile: the same row opens no card");
	});

	await check("a probe ask row a rule retags ask-wayne: insert and reconcile both open no card", async (store) => {
		writeFileSync(join(store.dir, "rules.yaml"), RULES.replace("tag: agent-ask", "tag: ask-wayne"));
		const out = addEvent(store, { source: "agents", place: "n", key: "agents:n:ask:43", subject: "Which branch?", fields: ["event=ask"] });
		const id = out.split(" ")[1];
		strictEqual(live(store).find((r) => r.id === id).tag, "ask-wayne", "the rule made it an ask-wayne row");
		strictEqual(cardsOf(store).length, 0, "insert: a rule-tagged agent ask opens no card");
		deepStrictEqual(reconciledInbox(store), [], "reconcile: the same rule-tagged agent ask opens no card");
	});

	await check("a probe ask row converted by `done --verdict waiting-user` keeps its decision/needs_you card, insert and reconcile alike", async (store) => {
		const id = probeAsk(store, 7);
		strictEqual(cardsOf(store).length, 0, "insert: the probe ask opens no card");
		const { doneRows } = await jiti.import("../inbox/cli/ledger.ts");
		const verdict = doneRows(store, [id], "which branch to merge?", "waiting-user");
		strictEqual(verdict, `waiting-user ${id} (now ask-wayne, still live)`, verdict);
		const row = live(store).find((r) => r.id === id);
		strictEqual(row.tag, "ask-wayne");
		strictEqual(row.key, "agents:n:ask:7", "the conversion keeps the probe's key");

		const inserted = cardsOf(store).filter((c) => c.sourceKey === `inbox-row:alfred:${id}`);
		strictEqual(inserted.length, 1, "insert: the conversion opens the card");
		strictEqual(inserted[0].kind, "decision");
		strictEqual(inserted[0].status, "needs_you");
		strictEqual(inserted[0].hold, "rule");

		deepStrictEqual(
			reconciledInbox(store),
			[{ key: `inbox-row:alfred:${id}`, kind: "decision", status: "needs_you" }],
			"reconcile: the converted row keeps its decision/needs_you card",
		);
	});

	await check("U15: an explicit inbox ask with no agent yields decision/needs_you hold rule on insert and reconcile", async (store) => {
		const line = await inbox(["ask", "Ship it?", "--key", "explicit-ask"], store);
		const id = line.split(" ")[1];
		const card = cardsOf(store).find((c) => c.sourceKey === `inbox-row:alfred:${id}`);
		ok(card, `insert: an explicit ask opens a card (${line})`);
		strictEqual(card.kind, "decision");
		strictEqual(card.status, "needs_you");
		strictEqual(card.hold, "rule");
		ok(reconciledInbox(store).some((c) => c.key === `inbox-row:alfred:${id}` && c.kind === "decision" && c.status === "needs_you"), "reconcile: the explicit ask keeps it");
	});

	await check("rowCardSpec: a probe ask key is excluded only from the agents source; the same key from another source keeps its tag card", async () => {
		strictEqual(rowCardSpec("alfred", "1", { source: "agents", key: "agents:n:ask:9", tag: "ask-wayne", subject: "Q", link: "" }), undefined);
		ok(rowCardSpec("alfred", "1", { source: "ask", key: "agents:n:ask:9", tag: "ask-wayne", subject: "Q", link: "" }), "a non-agents source keeps its card");
	});

	await check("R16: a bound inbox decision keeps its rule hold until its own ask row closes", async (store) => {
		const since = "2026-12-15 08:00:00";
		putAgentWatch(store, { name: "decision-owner", mux: "tern", host: "local", pane: "1", goal: "answer the decision", since });
		putCursor(store, "observed", { watches: { "decision-owner": { phase: "working", at: Date.parse(since) + 1000, by: "event" } } });
		const askLine = await inbox(["ask", "Choose the release train?", "--key", "release-decision"], store);
		const decisionId = askLine.split(" ")[1];
		const agentCard = cardsOf(store).find((c) => c.sourceKey === "agent:alfred:decision-owner");
		ok(agentCard, "watch opens its agent card");
		const decisionCard = cardsOf(store).find((c) => c.sourceKey === `inbox-row:alfred:${decisionId}`);
		ok(decisionCard, "explicit ask opens its decision card");
		const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
		try {
			bindAgentCard(db, "alfred", decisionCard.id, "alfred", "decision-owner", { activate: false });
		} finally {
			db.close();
		}

		const convertedId = recordAgentRow(store, {
			source: "agents",
			place: "decision-owner",
			key: "agents:decision-owner:s1:idle:decision",
			subject: "agent decision-owner",
			fields: ["event=idle", "state=no-result"],
			note: "turn ended with no new RESULT. Last output: deploy where?",
		}).split(" ")[1];
		await inbox(["done", convertedId, "--verdict", "waiting-user", "--note", "Deploy where?"], store);
		await inbox(["done", convertedId, "--verdict", "nothing-pending", "--note", "answered agent ask"], store);

		const stillDecision = cardsOf(store).find((c) => c.id === decisionCard.id);
		strictEqual(stillDecision.status, "needs_you", "the card's own live decision still needs Wayne");
		strictEqual(stillDecision.hold, "rule");

		await inbox(["done", decisionId, "--verdict", "nothing-pending", "--note", "decision answered"], store);
		strictEqual(cardsOf(store).find((c) => c.id === decisionCard.id).status, "done", "closing the source row closes the card");
	});

	await check("R16: a bound cross-bot inbox decision keeps its rule hold until its source ask closes", async (store) => {
		const engaiBot = makeBot(process.env.WAYNE_BOTS_DIR, "engai");
		mkdirSync(engaiBot.inbox, { recursive: true });
		writeFileSync(join(engaiBot.inbox, "rules.yaml"), RULES);
		const engaiStore = openStore(engaiBot.inbox, "engai", process.env.WAYNE_BOTS_DIR);
		const since = "2026-12-15 08:00:00";
		putAgentWatch(engaiStore, { name: "cross-bot-owner", mux: "tern", host: "local", pane: "2", goal: "answer the decision", since });
		putCursor(engaiStore, "observed", { watches: { "cross-bot-owner": { phase: "working", at: Date.parse(since) + 1000, by: "event" } } });
		const askLine = await inbox(["ask", "Choose the cross-bot release?", "--key", "cross-bot-decision"], store);
		const decisionId = askLine.split(" ")[1];
		const decisionCard = cardsOf(store).find((c) => c.sourceKey === `inbox-row:alfred:${decisionId}`);
		ok(decisionCard, "alfred ask opens its decision card");
		const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
		try {
			bindAgentCard(db, "wayne", decisionCard.id, "engai", "cross-bot-owner", { activate: false });
		} finally {
			db.close();
		}

		const convertedId = recordAgentRow(engaiStore, {
			source: "agents",
			place: "cross-bot-owner",
			key: "agents:cross-bot-owner:s1:idle:cross",
			subject: "agent cross-bot-owner",
			fields: ["event=idle", "state=no-result"],
			note: "turn ended with no new RESULT. Last output: deploy where?",
		}).split(" ")[1];
		await inbox(["done", convertedId, "--verdict", "waiting-user", "--note", "Deploy where?"], engaiStore);
		await inbox(["done", convertedId, "--verdict", "nothing-pending", "--note", "answered agent ask"], engaiStore);

		const stillDecision = cardsOf(store).find((c) => c.id === decisionCard.id);
		strictEqual(stillDecision.status, "needs_you", "the live source-bot decision still needs Wayne");
		strictEqual(stillDecision.hold, "rule");
	});

	await check("R16: a fold onto an agent_name card with NULL source_key posts its ask comment and wakes the owner", async (store) => {
		const since = "2026-12-15 08:00:00";
		putAgentWatch(store, { name: "legacy-bound", mux: "tern", host: "local", pane: "1", goal: "legacy binding", since });
		const card = cardsOf(store)[0];
		ok(card, "watch creates the agent card");
		const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
		try {
			db.prepare("UPDATE board_cards SET source_key = NULL WHERE id = ?").run(card.id);
		} finally {
			db.close();
		}

		const id = recordAgentRow(store, {
			source: "agents",
			place: "legacy-bound",
			key: "agents:legacy-bound:s1:idle:legacy",
			subject: "agent legacy-bound",
			fields: ["event=idle", "state=no-result"],
			note: "turn ended with no new RESULT. Last output: pick one",
		}).split(" ")[1];
		await inbox(["done", id, "--verdict", "waiting-user", "--note", "Pick one?"], store);

		const db2 = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
		try {
			const shown = showCard(db2, card.id);
			ok(shown.comments.some((c) => c.author === "agent-ask" && c.body.startsWith(`ask #${id}:`)), "fold comment is stored on the id-bound card");
			ok(pendingWakes(db2, "alfred").some((w) => w.cardId === card.id && w.actor === "agent-ask" && w.kind === "comment"), "fold comment wakes the owner");
		} finally {
			db2.close();
		}
	});

	await check("U30: three waiting-user conversions fold into bound live card, archive 2 keeps hold, 3rd releases; person hold stays; unbound mints", async (store) => {
		// Seed live agent watch feat-x and bound live card #1
		const since = "2026-12-15 08:00:00";
		putAgentWatch(store, { name: "feat-x", mux: "tern", host: "local", pane: "1", goal: "feat-x work", since });
		putCursor(store, "observed", { watches: { "feat-x": { phase: "idle", at: Date.parse(since) + 1000, by: "event" } } });
		const [card1] = cardsOf(store);
		strictEqual(card1.status, "working");

		// Three no-result rows for feat-x converted via done --verdict waiting-user (each converted before the next arrives, as supersedeSession preserves ask-wayne rows)
		const ids = [];
		for (const n of [1, 2, 3]) {
			const id = recordAgentRow(store, {
				source: "agents",
				place: "feat-x",
				key: `agents:feat-x:s1:idle:${n}`,
				subject: `agent feat-x`,
				fields: ["event=idle", "state=no-result"],
				note: `turn ended with no new RESULT. Last output: Q${n}`,
			}).split(" ")[1];
			await inbox(["done", id, "--verdict", "waiting-user", "--note", `Question ${n}?`], store);
			ids.push(id);
		}

		const afterFold = cardsOf(store);
		strictEqual(afterFold.length, 1, "no new decision card minted");
		strictEqual(afterFold[0].id, card1.id);
		strictEqual(afterFold[0].status, "needs_you");
		strictEqual(afterFold[0].hold, "rule");

		const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
		try {
			const shown = showCard(db, card1.id);
			const askComments = shown.comments.filter((c) => c.author === "agent-ask");
			strictEqual(askComments.length, 3, "three comments by agent-ask");
			for (const [i, id] of ids.entries()) {
				ok(askComments[i].body.startsWith(`ask #${id}: agent feat-x — `), askComments[i].body);
			}
			const wakes = pendingWakes(db, "alfred").filter((w) => w.actor === "agent-ask" && w.kind === "comment");
			strictEqual(wakes.length, 3, "each ask comment wakes owner");
		} finally {
			db.close();
		}

		// Archive 2 -> hold rule remains
		await inbox(["done", ids[0], ids[1], "--verdict", "nothing-pending", "--note", "answered 1-2"], store);
		strictEqual(cardsOf(store)[0].status, "needs_you");
		strictEqual(cardsOf(store)[0].hold, "rule");

		// Archive 3rd -> hold released and re-projected from stored observed (idle -> waiting)
		await inbox(["done", ids[2], "--verdict", "nothing-pending", "--note", "answered 3"], store);
		strictEqual(cardsOf(store)[0].hold, null);
		strictEqual(cardsOf(store)[0].status, "waiting");

		// Fold again, then explicit person hold (board wait / update --status needs_you), then archive all -> stays needs_you with person hold
		const id4 = recordAgentRow(store, {
			source: "agents",
			place: "feat-x",
			key: "agents:feat-x:s1:idle:4",
			subject: "agent feat-x",
			fields: ["event=idle", "state=no-result"],
			note: "turn ended with no new RESULT. Last output: Q4",
		}).split(" ")[1];
		await inbox(["done", id4, "--verdict", "waiting-user", "--note", "Question 4?"], store);
		const db2 = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
		try {
			updateCard(db2, new Set(["alfred", "wayne"]), "wayne", card1.id, { status: "needs_you" });
		} finally {
			db2.close();
		}
		strictEqual(cardsOf(store)[0].hold, "wayne");
		await inbox(["done", id4, "--verdict", "nothing-pending", "--note", "answered 4"], store);
		strictEqual(cardsOf(store)[0].status, "needs_you");
		strictEqual(cardsOf(store)[0].hold, "wayne", "person hold preserved when last ask archived");

		// Unbound agent still mints its own decision card
		const unboundId = recordAgentRow(store, {
			source: "agents",
			place: "unbound-agent",
			key: "agents:unbound-agent:s1:idle:1",
			subject: "agent unbound-agent",
			fields: ["event=idle", "state=no-result"],
			note: "turn ended with no new RESULT. Last output: Q?",
		}).split(" ")[1];
		await inbox(["done", unboundId, "--verdict", "waiting-user", "--note", "Need answer?"], store);
		const minted = cardsOf(store).find((c) => c.sourceKey === `inbox-row:alfred:${unboundId}`);
		ok(minted, "unbound agent mints its own card");
		strictEqual(minted.kind, "decision");
		strictEqual(minted.status, "needs_you");
		strictEqual(minted.hold, "rule");
	});

	await check("R16: archiving the last ask of an agent whose watch was removed releases its rule hold and re-projects the card", async (store) => {
		const since = "2026-12-15 08:00:00";
		putAgentWatch(store, { name: "feat-y", mux: "tern", host: "local", pane: "1", goal: "feat-y work", since });
		putCursor(store, "observed", { watches: { "feat-y": { phase: "idle", at: Date.parse(since) + 1000, by: "event" } } });
		const id = recordAgentRow(store, {
			source: "agents",
			place: "feat-y",
			key: "agents:feat-y:s1:idle:1",
			subject: "agent feat-y",
			fields: ["event=idle", "state=no-result"],
			note: "turn ended with no new RESULT. Last output: Q1",
		}).split(" ")[1];
		await inbox(["done", id, "--verdict", "waiting-user", "--note", "Question 1?"], store);
		strictEqual(cardsOf(store)[0].status, "needs_you");
		strictEqual(cardsOf(store)[0].hold, "rule");

		ok(removeAgentWatch(store, "feat-y"), "the watch is removed");
		strictEqual(cardsOf(store)[0].status, "needs_you", "removing the watch keeps the held card");
		strictEqual(cardsOf(store)[0].hold, "rule", "removing the watch keeps the rule hold");

		await inbox(["done", id, "--verdict", "nothing-pending", "--note", "answered 1"], store);
		strictEqual(cardsOf(store)[0].hold, null, "archiving the last ask releases the rule hold");
		strictEqual(cardsOf(store)[0].status, "done", "no PR and an absent watch: the card moves off needs_you to done");
	});

	/** A watched agent `feat-z` whose bound card is live, and one no-result row of it ready to convert. */
	const watchedNoResult = (store) => {
		const since = "2026-12-15 08:00:00";
		putAgentWatch(store, { name: "feat-z", mux: "tern", host: "local", pane: "1", goal: "feat-z work", since });
		putCursor(store, "observed", { watches: { "feat-z": { phase: "idle", at: Date.parse(since) + 1000, by: "event" } } });
		return recordAgentRow(store, {
			source: "agents",
			place: "feat-z",
			key: "agents:feat-z:s1:idle:1",
			subject: "agent feat-z",
			fields: ["event=idle", "state=no-result"],
			note: "turn ended with no new RESULT. Last output: Q1",
		}).split(" ")[1];
	};

	await check("control: a watched agent's waiting-user conversion folds into its bound card when nothing fails", async (store) => {
		const id = watchedNoResult(store);
		await inbox(["done", id, "--verdict", "waiting-user", "--note", "Question 1?"], store);
		strictEqual(cardsOf(store).filter((c) => c.sourceKey?.startsWith("inbox-row:")).length, 0, "no row card minted");
		strictEqual(cardsOf(store)[0].hold, "rule", "the bound card is held by the fold");
	});

	await check("R-fold: a fold that throws mints no inbox-row card; the row stays ask-wayne and the failure is logged", async (store) => {
		const id = watchedNoResult(store);
		const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
		try {
			db.exec("CREATE TRIGGER fold_boom BEFORE UPDATE OF hold ON board_cards WHEN NEW.hold IS NOT NULL BEGIN SELECT RAISE(ABORT, 'boom'); END");
		} finally {
			db.close();
		}
		const logged = [];
		const realError = console.error;
		console.error = (...args) => logged.push(args.join(" "));
		try {
			await inbox(["done", id, "--verdict", "waiting-user", "--note", "Question 1?"], store);
		} finally {
			console.error = realError;
		}
		strictEqual(live(store).find((r) => r.id === id).tag, "ask-wayne", "the row conversion is committed");
		ok(logged.some((line) => line.includes("auto card row-fold failed")), `logged: ${JSON.stringify(logged)}`);
		deepStrictEqual(cardsOf(store).filter((c) => c.sourceKey === `inbox-row:alfred:${id}`), [], "no inbox-row card is minted");
		strictEqual(cardsOf(store)[0].hold, null, "the rolled-back fold leaves the bound card unheld");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
