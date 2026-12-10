/**
 * F7c: which `pr_watches` row is shown for one PR, and which bot writes its card. A newer sparse MERGED/CLOSED
 * row must not lose to an older rich OPEN row; a newer OPEN row must not lose to an older terminal row; and
 * `syncPrSnapshots` writes the card as the shown row's bot, the same bot `reconcileAutoCards` writes it as.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto-pr-shown.test.mjs
 */
import { strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-auto-pr-shown-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { openBoard, listCards, prSnapshotFor } = await jiti.import("../state/board.ts");
const { prKey, reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { syncPrSnapshots, watchPr } = await jiti.import("../state/watches.ts");

const REPO = "o/r";
const OWNER = "smoke-session";
const RULES = "github:\n  o/r:\n    - action: ignore\n";

let failed = 0;
async function check(label, fn) {
	const dir = mkdtempSync(join(tmp, "case-"));
	const botsDir = join(dir, "bots");
	const inboxA = join(dir, "inbox-a");
	const inboxB = join(dir, "inbox-b");
	mkdirSync(inboxA, { recursive: true });
	mkdirSync(inboxB, { recursive: true });
	writeFileSync(join(inboxA, "rules.yaml"), RULES);
	writeFileSync(join(inboxB, "rules.yaml"), RULES);
	makeBot(botsDir, "alfred", { inbox: inboxA });
	makeBot(botsDir, "trace-dev", { inbox: inboxB });
	process.env.WAYNE_BOTS_DIR = botsDir;
	const alfred = openStore(inboxA, "alfred", botsDir);
	const traceDev = openStore(inboxB, "trace-dev", botsDir);
	try {
		await fn(alfred, traceDev, botsDir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? (e.stack ?? e.message) : e}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Every card of the shared board, done and dismissed included. */
const cardsOf = (store) => {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
	if (!db) return [];
	try {
		return listCards(db, { all: true });
	} finally {
		db.close();
	}
};
const prCard = (store, n) => cardsOf(store).find((c) => c.sourceKey === prKey(REPO, n));
const prStatus = (store, n) => prCard(store, n)?.status ?? null;

const snap = (number, o = {}) => ({ number, prState: "OPEN", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "h1", ...o });
// Second-resolution synced_at ties resolve by row order, so every sync names its hour.
const at = (h) => new Date(`2026-01-01T${String(h).padStart(2, "0")}:00:00Z`);
const syncAt = (store, snaps, h) => syncPrSnapshots(store, REPO, snaps, at(h));

try {
	await check("F7c: a newer sparse MERGED row closes the card despite an older OPEN/FAILURE row", (alfred, traceDev) => {
		watchPr(alfred, REPO, 62, OWNER);
		watchPr(traceDev, REPO, 62, OWNER);
		syncAt(alfred, [snap(62, { ciState: "FAILURE", reviewVerdict: "clean" })], 10);
		strictEqual(prStatus(alfred, 62), "open", "the rich OPEN/FAILURE row opens the card");

		// Bot2's later poll saw the PR merged but no CI/review: sparse, but terminal and newer, so it is shown.
		syncAt(traceDev, [snap(62, { prState: "MERGED", ciState: null, reviewVerdict: null, headSha: null })], 11);
		const card = prCard(alfred, 62);
		strictEqual(card?.status, "done", "the newer sparse MERGED row closes the card");
	});

	await check("F7c: old rich CLOSED + newer sparse OPEN keeps the PR open", (alfred, traceDev) => {
		watchPr(alfred, REPO, 64, OWNER);
		watchPr(traceDev, REPO, 64, OWNER);
		syncAt(alfred, [snap(64, { prState: "CLOSED", ciState: "FAILURE", reviewVerdict: "critical" })], 11);
		strictEqual(prStatus(alfred, 64), null, "a terminal row alone writes no card");

		// The OPEN row is sparse and newer: lifecycle follows it, so the older rich CLOSED row must not be shown.
		syncAt(traceDev, [snap(64, { prState: "OPEN", ciState: null, reviewVerdict: null, headSha: null })], 12);
		strictEqual(prStatus(alfred, 64), null, "a newer sparse OPEN row writes no card");
		const db = openBoard({ root: alfred.root, busyTimeoutMs: 5000, create: false });
		try {
			const shown = prSnapshotFor(db, REPO, 64);
			strictEqual(shown?.prState, "OPEN", "the newer sparse OPEN row is the lifecycle; the older rich CLOSED row is not shown");
			strictEqual(shown.botSlug, "trace-dev");
		} finally {
			db.close();
		}
	});

	await check("F7c: rich OPEN t10 + sparse CLOSED t11 + sparse OPEN t12 shows the rich OPEN row", (alfred, traceDev, botsDir) => {
		const inboxC = join(botsDir, "..", "inbox-c");
		mkdirSync(inboxC, { recursive: true });
		writeFileSync(join(inboxC, "rules.yaml"), RULES);
		makeBot(botsDir, "engai", { inbox: inboxC });
		const engai = openStore(inboxC, "engai", botsDir);
		watchPr(alfred, REPO, 65, OWNER);
		watchPr(traceDev, REPO, 65, OWNER);
		watchPr(engai, REPO, 65, OWNER);
		syncAt(alfred, [snap(65, { ciState: "FAILURE", reviewVerdict: "critical" })], 10);
		strictEqual(prStatus(alfred, 65), "open", "the rich OPEN row opens the card");
		strictEqual(prCard(alfred, 65).owner, "alfred");

		syncAt(traceDev, [snap(65, { prState: "CLOSED", ciState: null, reviewVerdict: null, headSha: null })], 11);
		strictEqual(prStatus(alfred, 65), "done", "the newer sparse CLOSED row closes the card while it is the latest lifecycle");

		// A still-newer sparse OPEN row means the PR is open again: the rich OPEN row is shown, not CLOSED t11.
		syncAt(engai, [snap(65, { prState: "OPEN", ciState: null, reviewVerdict: null, headSha: null })], 12);
		const card = prCard(alfred, 65);
		strictEqual(card?.status, "open", "the newer OPEN row keeps the rich OPEN snapshot shown");
		strictEqual(card.owner, "alfred", "the shown row is the rich OPEN row, not the sparse CLOSED row");
		strictEqual(card.kind, "review", "the shown row keeps the rich OPEN review verdict");
	});

	await check("F7c: a newer OPEN row after an older CLOSED row keeps the PR open", (alfred, traceDev) => {
		watchPr(alfred, REPO, 63, OWNER);
		watchPr(traceDev, REPO, 63, OWNER);
		syncAt(traceDev, [snap(63, { prState: "CLOSED", ciState: null, reviewVerdict: null })], 10);
		strictEqual(prStatus(alfred, 63), null, "the terminal row alone writes no card");

		// A later rich OPEN row is newer than the terminal row, so the terminal row must not shadow it.
		syncAt(alfred, [snap(63, { ciState: "FAILURE", reviewVerdict: "clean" })], 11);
		strictEqual(prStatus(alfred, 63), "open", "the newer OPEN row keeps the PR open");
		strictEqual(prCard(alfred, 63).owner, "alfred", "the shown row's bot owns the card");
	});

	await check("F7c: syncPrSnapshots and reconcile write the card as the same bot", (alfred, traceDev) => {
		watchPr(alfred, REPO, 70, OWNER);
		watchPr(traceDev, REPO, 70, OWNER);
		// alfred's rich clean row is the newest synced row: no card yet.
		syncAt(alfred, [snap(70, { reviewVerdict: "clean" })], 12);
		// trace-dev's rich critical row is older, so it is not shown and its sync writes nothing.
		syncAt(traceDev, [snap(70, { reviewVerdict: "critical" })], 11);
		strictEqual(prStatus(alfred, 70), null, "a clean shown row writes no card");

		// alfred's next poll is sparse, so trace-dev's critical row becomes the shown row — and the card
		// that alfred's sync writes must carry trace-dev, the shown row's bot, exactly as reconcile would.
		syncAt(alfred, [snap(70, { ciState: null, reviewVerdict: null, headSha: null })], 13);
		const synced = prCard(alfred, 70);
		strictEqual(synced?.status, "open", "the shown critical row opens the card");
		strictEqual(synced.owner, "trace-dev", "syncPrSnapshots writes the card as the shown row's bot");
		strictEqual(synced.createdBy, "trace-dev", "the card's created actor is the shown row's bot");

		// The heal path: the same rows with the card missing (a failed earlier write) must write the same bot.
		const db = openBoard({ root: alfred.root, busyTimeoutMs: 5000, create: true });
		try {
			db.exec("BEGIN IMMEDIATE");
			db.prepare("DELETE FROM board_wakes WHERE card_id = ?").run(synced.id);
			db.prepare("DELETE FROM board_events WHERE card_id = ?").run(synced.id);
			db.prepare("DELETE FROM board_cards WHERE id = ?").run(synced.id);
			db.exec("COMMIT");
		} finally {
			db.close();
		}
		const lines = reconcileAutoCards(alfred.root, { dryRun: false });
		strictEqual(lines.some((l) => l.includes(`did upsert ${prKey(REPO, 70)}`)), true, lines.join("\n"));
		const reconciled = prCard(alfred, 70);
		strictEqual(reconciled?.status, "open");
		strictEqual(reconciled.owner, "trace-dev", "reconcile writes the card as the shown row's bot");
		strictEqual(reconciled.createdBy, "trace-dev", "both paths name the same created actor");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
