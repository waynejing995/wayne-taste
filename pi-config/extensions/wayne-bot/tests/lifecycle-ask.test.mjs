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
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { rowCardSpec, reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { openBoard, listCards } = await jiti.import("../state/board.ts");

const RULES = [
	"github:",
	"  o/r:",
	"    - action: ignore",
	"agents:",
	'  "*":',
	"    - when: { event: ask }",
	"      action: do",
	"      tag: agent-ask",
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

	await check("a probe ask row converted by `done --verdict waiting-user` keeps its decision/waiting card, insert and reconcile alike", async (store) => {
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
		strictEqual(inserted[0].status, "waiting");

		deepStrictEqual(
			reconciledInbox(store),
			[{ key: `inbox-row:alfred:${id}`, kind: "decision", status: "waiting" }],
			"reconcile: the converted row keeps its decision/waiting card",
		);
	});

	await check("an explicit inbox ask still yields decision/waiting on insert and reconcile", async (store) => {
		const line = await inbox(["ask", "Ship it?", "--key", "explicit-ask"], store);
		const id = line.split(" ")[1];
		const card = cardsOf(store).find((c) => c.sourceKey === `inbox-row:alfred:${id}`);
		ok(card, `insert: an explicit ask opens a card (${line})`);
		strictEqual(card.kind, "decision");
		strictEqual(card.status, "waiting");
		ok(reconciledInbox(store).some((c) => c.key === `inbox-row:alfred:${id}` && c.kind === "decision" && c.status === "waiting"), "reconcile: the explicit ask keeps it");
	});

	await check("rowCardSpec: a probe ask key is excluded only from the agents source; the same key from another source keeps its tag card", async () => {
		strictEqual(rowCardSpec("alfred", "1", { source: "agents", key: "agents:n:ask:9", tag: "ask-wayne", subject: "Q", link: "" }), undefined);
		ok(rowCardSpec("alfred", "1", { source: "ask", key: "agents:n:ask:9", tag: "ask-wayne", subject: "Q", link: "" }), "a non-agents source keeps its card");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
