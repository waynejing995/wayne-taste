/**
 * U11-U17 (I2): row cards — `ask` and `incident` rows open their card, waiting-user promotes one, every archive
 * path closes it, the tags that get no card get none, and a card failure rolls back alone inside `inbox ask`.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto-rows.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";
import { archived, live } from "../inbox/tests/rows.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-rows-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const jobs = await jiti.import("../inbox/cli/jobs.ts");
const { recordAgentRow } = await jiti.import("../inbox/cli/agents.ts");
const { recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { rowCardSpec } = await jiti.import("../state/auto-cards.ts");
const { withRows } = await jiti.import("../state/rows.ts");
const { openBoard, listCards } = await jiti.import("../state/board.ts");
const { patchRunState, RUN_FIELDS } = await jiti.import("../state/schedule.ts");

const RULES = `agents:
  "*":
    - when: { event: result }
      tag: agent-result
      action: do
    - when: { event: idle }
      tag: agent-no-result
      action: do
`;

/** Every card of the store's board, done and dismissed included. */
const cardsOf = (store) => {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	try {
		return listCards(db, { all: true });
	} finally {
		db.close();
	}
};

function seedJobs(store, list) {
	jobs.writeJobs(store, list.map(jobs.jobDefinition));
	for (const j of list) {
		const state = {};
		for (const k of RUN_FIELDS) if (j[k] !== undefined) state[k] = j[k];
		patchRunState(store, j.name, () => state);
	}
}

let failed = 0;
async function check(label, fn) {
	const dir = mkdtempSync(join(tmp, "case-"));
	process.env.WAYNE_BOTS_DIR = dir;
	const store = openStore(dir, "alfred", dir);
	writeFileSync(join(dir, "rules.yaml"), RULES);
	try {
		await fn(store, dir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

try {
	await check("U12: `inbox ask` opens one decision/needs_you card with hold rule owned by the bot; a repeated ask is `seen` and changes nothing", async (store) => {
		const first = await inbox(["ask", "Ship #42?", "--key", "q1", "--link", "https://example.com/q1"], store);
		strictEqual(first, "notify 1 ask-wayne");
		const cards = cardsOf(store);
		strictEqual(cards.length, 1);
		const card = cards[0];
		strictEqual(card.title, "Ship #42?");
		strictEqual(card.kind, "decision");
		strictEqual(card.status, "needs_you");
		strictEqual(card.hold, "rule");
		strictEqual(card.owner, "alfred");
		strictEqual(card.createdBy, "alfred");
		strictEqual(card.sourceKey, "inbox-row:alfred:1");
		strictEqual(card.sourceEventKey, "inbox-row:alfred:1");
		deepStrictEqual(card.links, ["https://example.com/q1"]);

		const again = await inbox(["ask", "Ship #42?", "--key", "q1", "--link", "https://example.com/q1"], store);
		strictEqual(again, "seen 1 ask-wayne");
		strictEqual(cardsOf(store).length, 1);
	});

	await check("U13/U14: `inbox done` on a rule-held ask row archives the row, sets its card done, and clears hold", async (store) => {
		await inbox(["ask", "Ship #42?", "--key", "q1"], store);
		strictEqual(cardsOf(store)[0].hold, "rule");
		strictEqual(await inbox(["done", "1"], store), "done 1");
		strictEqual(archived(store).length, 1);
		const cards = cardsOf(store);
		strictEqual(cards.length, 1);
		strictEqual(cards[0].status, "done");
		strictEqual(cards[0].hold, null);
		strictEqual(cards[0].sourceKey, "inbox-row:alfred:1");
	});

	await check("U14: `done --verdict waiting-user` promotes a stopped agent row to ask-wayne and opens its decision/needs_you card", async (store) => {
		const id = recordAgentRow(store, { source: "agents", place: "build", key: "sess-1", subject: "build idle", fields: ["event=idle", "state=no-result"], note: "turn ended with no new RESULT. Last output: which branch?" }).split(" ")[1];
		strictEqual(cardsOf(store).length, 0, "an agent-no-result row opens no card");
		const out = await inbox(["done", id, "--verdict", "waiting-user", "--note", "merge to main?"], store);
		strictEqual(out, `waiting-user ${id} (now ask-wayne, still live)`);
		const cards = cardsOf(store);
		strictEqual(cards.length, 1);
		strictEqual(cards[0].kind, "decision");
		strictEqual(cards[0].status, "needs_you");
		strictEqual(cards[0].hold, "rule");
		strictEqual(cards[0].owner, "alfred");
		strictEqual(cards[0].sourceKey, `inbox-row:alfred:${id}`);
		deepStrictEqual(cards[0].links, []);
	});

	await check("U15: an incident row opens an alert/open card; recovery archives the row and the card is done", async (store, dir) => {
		seedJobs(store, [
			{
				name: "probe",
				enabled: true,
				every: 1,
				owner: "wayne",
				quiet: true,
				fires: 0,
				next_fire: "2026-11-10 12:00",
				action: { kind: "shell", argv: ["sh", "-c", `if [ -f "${join(dir, "fail")}" ]; then echo boom >&2; exit 1; fi; echo ok`] },
			},
		]);
		writeFileSync(join(dir, "fail"), "1");
		await jobs.runDue(store, { session: false }, jobs.parseStamp("2026-11-10 12:00"));
		const row = live(store).find((r) => r.key === "incident:probe");
		ok(row, "incident row is live");
		const opened = cardsOf(store);
		strictEqual(opened.length, 1);
		strictEqual(opened[0].kind, "alert");
		strictEqual(opened[0].status, "open");
		strictEqual(opened[0].title, "probe failing");
		strictEqual(opened[0].sourceKey, `inbox-row:alfred:${row.id}`);

		rmSync(join(dir, "fail"), { force: true });
		await jobs.runDue(store, { session: false }, jobs.parseStamp("2026-11-10 12:01"));
		strictEqual(archived(store).length, 1);
		strictEqual(archived(store)[0].key, "incident:probe");
		const cards = cardsOf(store);
		strictEqual(cards.length, 1, "the recovered notify row opens no second card");
		strictEqual(cards[0].status, "done");
	});

	await check("U16: a direct `tx.archive` call — the path supersede, then-done, compact and recovery share — closes the row's card and clears hold", async (store) => {
		const id = (await inbox(["ask", "Ship #42?", "--key", "q1"], store)).split(" ")[1];
		strictEqual(cardsOf(store)[0].status, "needs_you");
		strictEqual(cardsOf(store)[0].hold, "rule");
		withRows(store, (tx) => tx.archive([id]));
		strictEqual(archived(store).length, 1);
		const cards = cardsOf(store);
		strictEqual(cards.length, 1);
		strictEqual(cards[0].status, "done");
		strictEqual(cards[0].hold, null);
	});

	await check("U17: dispatch, pr-review, ci-failed, agent-result and untagged schedule rows open no card; an explicit spec wins over the tag", async (store) => {
		recordDirect(store, "dispatch", "do", "d1", "launch alfred", "dispatch", "the brief");
		recordDirect(store, "pr-review", "do", "r1", "critical review", "github", "");
		recordDirect(store, "ci-failed", "notify", "c1", "ci red", "github", "");
		recordDirect(store, "agent-result", "do", "a1", "result came", "agents", "");
		recordDirect(store, "schedule", "do", "s1", "nightly digest ran", "schedule", "");
		recordDirect(store, "recovered", "notify", "v1", "probe recovered", "schedule", "");
		strictEqual(live(store).length, 6);
		strictEqual(cardsOf(store).length, 0);

		strictEqual(rowCardSpec("alfred", "9", { tag: "dispatch", subject: "x", link: "" }), undefined);
		strictEqual(rowCardSpec("alfred", "9", { tag: "pr-review", subject: "x", link: "" }), undefined);
		strictEqual(rowCardSpec("alfred", "9", { tag: "ci-failed", subject: "x", link: "" }), undefined);
		strictEqual(rowCardSpec("alfred", "9", { tag: "agent-no-result", subject: "x", link: "" }), undefined);
		strictEqual(rowCardSpec("alfred", "9", { tag: "schedule", subject: "x", link: "" }), undefined);
		deepStrictEqual(rowCardSpec("alfred", "9", { tag: "ask-wayne", subject: "Ship #42?", link: "https://e/1" }), {
			sourceKey: "inbox-row:alfred:9", eventKey: "inbox-row:alfred:9", title: "Ship #42?", kind: "decision", status: "needs_you", owner: "alfred", links: ["https://e/1"],
		});
		deepStrictEqual(rowCardSpec("alfred", "9", { tag: "incident", subject: "probe failing", link: "" }), {
			sourceKey: "inbox-row:alfred:9", eventKey: "inbox-row:alfred:9", title: "probe failing", kind: "alert", status: "open", owner: "alfred", links: [],
		});
		deepStrictEqual(rowCardSpec("alfred", "9", { tag: "schedule", subject: "nightly digest", link: "" }, { kind: "routine", status: "working" }), {
			sourceKey: "inbox-row:alfred:9", eventKey: "inbox-row:alfred:9", title: "nightly digest", kind: "routine", status: "working", owner: "alfred", links: [],
		});

		// The explicit card flows through recordDirect into the row's card.
		recordDirect(store, "schedule", "do", "s2", "tagged digest", "schedule", "", "", "wayne", { kind: "routine", status: "working" });
		const cards = cardsOf(store);
		strictEqual(cards.length, 1);
		strictEqual(cards[0].kind, "routine");
		strictEqual(cards[0].status, "working");
	});

	await check("U11: a card write failure inside `inbox ask` rolls back alone — the row commits, no card exists, and the warning goes to stderr", async (store) => {
		const errors = [];
		const origErr = console.error;
		console.error = (...args) => errors.push(args.join(" "));
		let line;
		try {
			// A whitespace subject cleans to an empty title, which the card write refuses: the forced failure.
			line = await inbox(["ask", "   ", "--key", "blank"], store);
		} finally {
			console.error = origErr;
		}
		strictEqual(line, "notify 1 ask-wayne");
		strictEqual(live(store).length, 1);
		strictEqual(live(store)[0].tag, "ask-wayne");
		strictEqual(cardsOf(store).length, 0);
		ok(errors.some((e) => e.includes("wayne-bot: auto card row failed: title is empty")), JSON.stringify(errors));
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
