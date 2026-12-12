/**
 * U35 (I11): a PR alert on a live owning agent card. `syncPrSnapshots` and `reconcileAutoCards` absorb a failing CI
 * or a critical review into one deduplicated, waking `github-prs` comment on the owner's agent card, instead of a new
 * `open` `pr:` card. An owner whose card is not working or waiting, or no owner, opens the `pr:` card as before.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) node tests/pr-absorb.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-pr-absorb-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { agentCardFor, closeAutoCard, listCards, openBoard, pendingWakes, setAgentCardStatus, showCard, updateCard } = await jiti.import("../state/board.ts");
const { agentKey, prKey, reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { putAgentWatch, syncPrSnapshots, unwatchPr, watchPr } = await jiti.import("../state/watches.ts");

const REPO = "o/r";
const BOT = "alfred";
const OWNER = "n";
const RULES = "github:\n  o/r:\n    - action: ignore\n";

let failed = 0;
async function check(label, fn) {
	const dir = mkdtempSync(join(tmp, "case-"));
	const botsDir = join(dir, "bots");
	const inboxDir = join(dir, "inbox");
	mkdirSync(inboxDir, { recursive: true });
	process.env.WAYNE_BOTS_DIR = botsDir;
	makeBot(botsDir, BOT, { inbox: inboxDir });
	writeFileSync(join(inboxDir, "rules.yaml"), RULES);
	const store = openStore(inboxDir, BOT, botsDir);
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

const withBoard = (store, fn) => {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
	try {
		return fn(db);
	} finally {
		db.close();
	}
};
const cardsOf = (store) => withBoard(store, (db) => listCards(db, { all: true }));
const prCard = (store, n) => cardsOf(store).find((c) => c.sourceKey === prKey(REPO, n));
const agentCard = (store, name = OWNER) => cardsOf(store).find((c) => c.sourceKey === agentKey(BOT, name));
/** The bodies of the `github-prs` comments on the owner's agent card, in order. */
const absorbed = (store, name = OWNER) => {
	const card = agentCard(store, name);
	if (!card) return [];
	return withBoard(store, (db) =>
		showCard(db, card.id)
			.comments.filter((c) => c.author === "github-prs")
			.map((c) => c.body),
	);
};
/** The `github-prs` comment wakes pending for the owner bot. */
const commentWakes = (store) => withBoard(store, (db) => pendingWakes(db, BOT).filter((w) => w.actor === "github-prs" && w.kind === "comment"));
const setAgentStatus = (store, name, status) => withBoard(store, (db) => setAgentCardStatus(db, BOT, agentCardFor(db, BOT, name).id, status));
const setAgentWaiting = (store, name) =>
	withBoard(store, (db) => {
		const card = agentCardFor(db, BOT, name);
		updateCard(db, new Set([BOT]), BOT, card.id, { status: "waiting" });
	});
const liveWatch = (store, name = OWNER, since = "2026-12-11 09:00:00") =>
	putAgentWatch(store, { name, mux: "tern", host: "local", pane: "p1", since, goal: "Fix the CI" });

const snap = (number, o = {}) => ({ number, prState: "OPEN", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "h1", ...o });
const sync = (store, snaps, at) => syncPrSnapshots(store, REPO, snaps, at);

try {
	await check("U35: a working owner card absorbs a CI failure: no pr card, one github-prs comment, the owner woken", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		liveWatch(store);
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "abcdef0123" })]);

		strictEqual(prCard(store, 7), undefined, "no pr card opens while the owner card is working");
		deepStrictEqual(absorbed(store), ["PR o/r#7 CI failing @abcdef0"]);
		const [wake] = commentWakes(store);
		ok(wake, "the owner bot has a pending comment wake");
		strictEqual(wake.card.sourceKey, agentKey(BOT, OWNER));
	});

	await check("U35: the same head again adds no comment; a new head adds one more", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		liveWatch(store);
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "abcdef0123" })], new Date("2026-12-11T10:00:00Z"));
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "abcdef0123" })], new Date("2026-12-11T10:01:00Z"));
		deepStrictEqual(absorbed(store), ["PR o/r#7 CI failing @abcdef0"], "a repeated poll of one head is deduplicated");

		sync(store, [snap(7, { ciState: "FAILURE", headSha: "1234567890" })], new Date("2026-12-11T10:02:00Z"));
		deepStrictEqual(absorbed(store), ["PR o/r#7 CI failing @abcdef0", "PR o/r#7 CI failing @1234567"], "a new head is a new comment");
		strictEqual(prCard(store, 7), undefined, "still no pr card");
	});

	await check("U35: a critical review absorbs as a critical review comment", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		liveWatch(store);
		sync(store, [snap(7, { reviewVerdict: "critical", headSha: "abcdef0123" })]);
		deepStrictEqual(absorbed(store), ["PR o/r#7 critical review @abcdef0"]);
		strictEqual(prCard(store, 7), undefined);
	});

	await check("U35: a critical review and a failing CI absorb as one comment with one line each, and one wake", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		liveWatch(store);
		sync(store, [snap(7, { reviewVerdict: "critical", ciState: "FAILURE", headSha: "abcdef0123" })]);
		deepStrictEqual(absorbed(store), ["PR o/r#7 CI failing @abcdef0\nPR o/r#7 critical review @abcdef0"]);
		strictEqual(commentWakes(store).length, 1, "one combined comment wakes the owner once");
		strictEqual(prCard(store, 7), undefined);
	});

	await check("U35: a waiting owner card absorbs the same way", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		liveWatch(store);
		setAgentWaiting(store, OWNER);
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "abcdef0123" })]);
		deepStrictEqual(absorbed(store), ["PR o/r#7 CI failing @abcdef0"]);
		strictEqual(prCard(store, 7), undefined);
	});

	await check("U35: a previous pr card is not the owner's agent card, so a later PR opens its own", async (store) => {
		watchPr(store, REPO, 1, OWNER);
		sync(store, [snap(1, { reviewVerdict: "critical", headSha: "h1" })]);
		const first = prCard(store, 1);
		strictEqual(first.status, "open");

		watchPr(store, REPO, 2, OWNER);
		sync(store, [snap(2, { reviewVerdict: "critical", headSha: "h1" })]);

		strictEqual(prCard(store, 1).status, "open", "the first pr card stays open, not lifted to working");
		strictEqual(prCard(store, 2)?.status, "open", "the second PR opens its own pr card");
		deepStrictEqual(absorbed(store), [], "neither alert is absorbed onto a pr card");
	});

	await check("U35: an owner with no agent watch lets the pr card open as before", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "abcdef0123" })]);
		strictEqual(prCard(store, 7)?.kind, "alert", "no agent watch: the pr card opens");
		strictEqual(prCard(store, 7).status, "open");
	});

	await check("U35: an open owner card opens the pr card", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		liveWatch(store);
		setAgentStatus(store, OWNER, "open");
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "abcdef0123" })]);
		strictEqual(prCard(store, 7)?.kind, "alert", "an open card is not live working or waiting");
		deepStrictEqual(absorbed(store), [], "no comment on the open card");
	});

	await check("U35: a done owner card opens the pr card", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		liveWatch(store);
		setAgentStatus(store, OWNER, "done");
		sync(store, [snap(7, { reviewVerdict: "critical", headSha: "abcdef0123" })]);
		strictEqual(prCard(store, 7)?.kind, "review", "a done card is not live working or waiting");
		deepStrictEqual(absorbed(store), [], "no comment on the done card");
	});

	await check("U35: an existing live pr card keeps the Wave 2 rule: a new head refreshes it, no comment", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "h1" })]);
		const opened = prCard(store, 7);
		strictEqual(opened.status, "open");

		liveWatch(store);
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "h2" })]);
		const after = prCard(store, 7);
		strictEqual(after.id, opened.id, "the same pr card row is kept");
		strictEqual(after.sourceEventKey, "failing@h2", "the live pr card takes the new head");
		deepStrictEqual(absorbed(store), [], "a live pr card gets no comment");
	});

	await check("U35: reconcile absorbs a live owner's blocker when the pr card is done, and leaves the card done", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "abcdef0123" })]);
		withBoard(store, (db) => closeAutoCard(db, BOT, prKey(REPO, 7)));
		strictEqual(prCard(store, 7).status, "done");

		liveWatch(store);
		const lines = reconcileAutoCards(store.root, { dryRun: false });
		ok(!lines.some((l) => l.includes(`upsert ${prKey(REPO, 7)}`) && l.includes("reopened")), lines.join("\n"));
		strictEqual(prCard(store, 7).status, "done", "reconcile must not reopen the pr card");
		deepStrictEqual(absorbed(store), ["PR o/r#7 CI failing @abcdef0"]);
	});

	await check("U35: reconcile with a live pr card and a live owner keeps the Wave 2 rule", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		sync(store, [snap(7, { reviewVerdict: "critical", headSha: "abcdef0123" })]);
		const opened = prCard(store, 7);
		liveWatch(store);
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(prCard(store, 7).id, opened.id, "the live pr card row is kept");
		deepStrictEqual(absorbed(store), [], "the live pr card takes the update, no comment");
	});

	await check("C: after unwatchPr closes the pr: card, a later failing snapshot on a new head or reconcile never reopens or absorbs it", async (store) => {
		watchPr(store, REPO, 7, OWNER);
		sync(store, [snap(7, { ciState: "FAILURE", headSha: "h1" })]);
		strictEqual(prCard(store, 7)?.status, "open");

		unwatchPr(store, REPO, 7);
		strictEqual(prCard(store, 7)?.status, "done");

		sync(store, [snap(7, { ciState: "FAILURE", headSha: "h2" })]);
		strictEqual(prCard(store, 7)?.status, "done", "later failing snapshot on new head must not reopen unwatched PR card");

		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(prCard(store, 7)?.status, "done", "reconcile must not reopen unwatched PR card");

		// Even with a live owner card, an unwatched PR must not absorb alerts either.
		liveWatch(store);
		sync(store, [snap(7, { reviewVerdict: "critical", ciState: "FAILURE", headSha: "h3" })]);
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(prCard(store, 7)?.status, "done");
		deepStrictEqual(absorbed(store), [], "unwatched PR must not absorb onto owner card");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
