/**
 * U5, U6, U7, U8, U9, U34 (I1): auto-card store state machine, savepoint helper, and CLI compatibility.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(dirname(here), "bin", "board");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-auto-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const {
	BoardError,
	openBoard,
	createCard,
	updateCard,
	showCard,
	pendingWakes,
	upsertAutoCard,
	closeAutoCard,
	withCardSavepoint,
} = await jiti.import("../state/board.ts");

const BOTS = new Set(["alfred", "trace-dev", "engai"]);
let rootSeq = 0;
function freshBoard() {
	const root = join(tmp, "roots", `r${++rootSeq}`);
	const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	return { root, db };
}

function boardCli(args, botsDir) {
	const childEnv = { ...process.env, WAYNE_BOTS_DIR: botsDir };
	delete childEnv.WAYNE_BOT;
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { env: childEnv });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
		child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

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

try {
	await check("U5: upsertAutoCard creates once, keeps on same event, updates event key without updated_at, and refreshes kind/summary when requested", () => {
		const { db } = freshBoard();
		const spec = {
			sourceKey: "inbox-row:alfred:17",
			eventKey: "ev-1",
			title: "Approve release?",
			kind: "decision",
			status: "waiting",
			owner: "alfred",
			summary: "waiting on choice",
			links: ["https://example.com/1"],
			agentName: "a1",
			prRef: "o/r#17",
		};
		const r1 = upsertAutoCard(db, "alfred", spec, "2026-01-01T00:00:00.000Z");
		deepStrictEqual(r1, { id: 1, outcome: "created" });

		const c1 = showCard(db, 1).card;
		strictEqual(c1.title, "Approve release?");
		strictEqual(c1.kind, "decision");
		strictEqual(c1.status, "waiting");
		strictEqual(c1.owner, "alfred");
		strictEqual(c1.createdBy, "alfred");
		deepStrictEqual(c1.watchers, []);
		deepStrictEqual(c1.links, ["https://example.com/1"]);
		strictEqual(c1.summary, "waiting on choice");
		strictEqual(c1.agentName, "a1");
		strictEqual(c1.prRef, "o/r#17");
		strictEqual(c1.sourceKey, "inbox-row:alfred:17");
		strictEqual(c1.sourceEventKey, "ev-1");
		strictEqual(c1.updatedAt, "2026-01-01T00:00:00.000Z");
		// owner == author -> no event/wake by default
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, 0);

		const r2 = upsertAutoCard(db, "alfred", spec, "2026-01-02T00:00:00.000Z");
		deepStrictEqual(r2, { id: 1, outcome: "kept" });
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_cards").get().n, 1);
		strictEqual(showCard(db, 1).card.updatedAt, "2026-01-01T00:00:00.000Z");

		// Different eventKey on live card without refresh: updates source_event_key only, no updated_at bump.
		const r3 = upsertAutoCard(db, "alfred", { ...spec, eventKey: "ev-2", summary: "ignored without refresh" }, "2026-01-03T00:00:00.000Z");
		deepStrictEqual(r3, { id: 1, outcome: "kept" });
		const c3 = showCard(db, 1).card;
		strictEqual(c3.sourceEventKey, "ev-2");
		strictEqual(c3.summary, "waiting on choice");
		strictEqual(c3.updatedAt, "2026-01-01T00:00:00.000Z");

		// Refresh with identical kind and summary and new eventKey -> kept, no updated_at bump.
		const r4 = upsertAutoCard(db, "alfred", { ...spec, eventKey: "ev-3", refresh: true }, "2026-01-04T00:00:00.000Z");
		deepStrictEqual(r4, { id: 1, outcome: "kept" });
		const c4 = showCard(db, 1).card;
		strictEqual(c4.sourceEventKey, "ev-3");
		strictEqual(c4.updatedAt, "2026-01-01T00:00:00.000Z");

		// Refresh with changed summary/kind -> refreshed, updates kind/summary/source_event_key/updated_at.
		const r5 = upsertAutoCard(
			db,
			"alfred",
			{ ...spec, eventKey: "ev-4", kind: "alert", summary: "ci failing", refresh: true },
			"2026-01-05T00:00:00.000Z",
		);
		deepStrictEqual(r5, { id: 1, outcome: "refreshed" });
		const c5 = showCard(db, 1).card;
		strictEqual(c5.kind, "alert");
		strictEqual(c5.summary, "ci failing");
		strictEqual(c5.sourceEventKey, "ev-4");
		strictEqual(c5.updatedAt, "2026-01-05T00:00:00.000Z");
		db.close();
	});

	await check("U6: dismissed or done card with same eventKey is ignored and stays unchanged", () => {
		const { db } = freshBoard();
		const spec = {
			sourceKey: "pr:o/r#42",
			eventKey: "critical/SUCCESS@sha1",
			title: "PR #42",
			kind: "review",
			status: "open",
			owner: "alfred",
			prRef: "o/r#42",
			refresh: true,
		};
		const { id } = upsertAutoCard(db, "alfred", spec, "2026-01-01T00:00:00.000Z");
		updateCard(db, BOTS, "trace-dev", id, { status: "dismissed" });
		const before = showCard(db, id).card;
		const evBefore = db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n;

		const res = upsertAutoCard(db, "alfred", { ...spec, kind: "alert", summary: "new summary" }, "2026-01-02T00:00:00.000Z");
		deepStrictEqual(res, { id, outcome: "ignored" });
		deepStrictEqual(showCard(db, id).card, before);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, evBefore);

		updateCard(db, BOTS, "trace-dev", id, { status: "done" });
		const doneBefore = showCard(db, id).card;
		const resDone = upsertAutoCard(db, "alfred", spec, "2026-01-03T00:00:00.000Z");
		deepStrictEqual(resDone, { id, outcome: "ignored" });
		deepStrictEqual(showCard(db, id).card, doneBefore);
		db.close();
	});

	await check("U7: done/dismissed card with new eventKey reopens with same id and spec status and wakes watchers", () => {
		const { db } = freshBoard();
		const spec = {
			sourceKey: "agent:alfred:worker1",
			eventKey: "since-1",
			title: "worker1",
			kind: "work",
			status: "working",
			owner: "alfred",
			agentName: "worker1",
		};
		const { id } = upsertAutoCard(db, "alfred", spec, "2026-01-01T00:00:00.000Z");
		updateCard(db, BOTS, "trace-dev", id, { watchers: ["engai"], status: "dismissed" });
		const wakesBefore = pendingWakes(db, "engai").length;

		const r1 = upsertAutoCard(db, "alfred", { ...spec, eventKey: "since-2" }, "2026-01-02T00:00:00.000Z");
		deepStrictEqual(r1, { id, outcome: "reopened" });
		const card1 = showCard(db, id).card;
		strictEqual(card1.status, "working");
		strictEqual(card1.sourceEventKey, "since-2");
		strictEqual(card1.updatedAt, "2026-01-02T00:00:00.000Z");
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_cards").get().n, 1);
		strictEqual(pendingWakes(db, "engai").length, wakesBefore + 1);

		// Also done + new eventKey + refresh updates kind/summary
		updateCard(db, BOTS, "alfred", id, { status: "done" });
		const r2 = upsertAutoCard(
			db,
			"alfred",
			{ ...spec, eventKey: "since-3", status: "open", kind: "alert", summary: "reopened alert", refresh: true },
			"2026-01-03T00:00:00.000Z",
		);
		deepStrictEqual(r2, { id, outcome: "reopened" });
		const card2 = showCard(db, id).card;
		strictEqual(card2.status, "open");
		strictEqual(card2.kind, "alert");
		strictEqual(card2.summary, "reopened alert");
		strictEqual(card2.sourceEventKey, "since-3");
		db.close();
	});

	await check("U8: live card with human owner, status, title, watchers, and links survives upsert", () => {
		const { db } = freshBoard();
		const spec = {
			sourceKey: "pr:o/r#8",
			eventKey: "ev-1",
			title: "Auto title",
			kind: "alert",
			status: "open",
			owner: "alfred",
			summary: "ci failed",
			links: ["https://ci.example/1"],
		};
		const { id } = upsertAutoCard(db, "alfred", spec, "2026-01-01T00:00:00.000Z");
		updateCard(db, BOTS, "trace-dev", id, {
			owner: "engai",
			status: "waiting",
			title: "Human title",
			watchers: ["trace-dev"],
			links: ["https://human.example/1"],
		});

		const r = upsertAutoCard(db, "alfred", { ...spec, eventKey: "ev-2" }, "2026-01-02T00:00:00.000Z");
		deepStrictEqual(r, { id, outcome: "kept" });
		const card = showCard(db, id).card;
		strictEqual(card.owner, "engai");
		strictEqual(card.status, "waiting");
		strictEqual(card.title, "Human title");
		deepStrictEqual(card.watchers, ["trace-dev"]);
		deepStrictEqual(card.links, ["https://human.example/1"]);
		strictEqual(card.sourceEventKey, "ev-2");
		db.close();
	});

	await check("U9: closeAutoCard closes live card with status event to human watcher; done/dismissed/missing return false", () => {
		const { db } = freshBoard();
		const { id } = upsertAutoCard(
			db,
			"alfred",
			{ sourceKey: "inbox-row:alfred:9", eventKey: "inbox-row:alfred:9", title: "Ask", kind: "decision", status: "waiting", owner: "alfred" },
			"2026-01-01T00:00:00.000Z",
		);
		updateCard(db, BOTS, "alfred", id, { watchers: ["engai"] });

		strictEqual(closeAutoCard(db, "alfred", "inbox-row:alfred:9", "2026-01-02T00:00:00.000Z"), true);
		const closed = showCard(db, id).card;
		strictEqual(closed.status, "done");
		strictEqual(closed.updatedAt, "2026-01-02T00:00:00.000Z");
		const wakes = pendingWakes(db, "engai");
		strictEqual(wakes.length, 1);
		strictEqual(wakes[0].kind, "status");
		deepStrictEqual(wakes[0].payload, { status: ["waiting", "done"] });
		strictEqual(wakes[0].card.sourceKey, "inbox-row:alfred:9");
		strictEqual(wakes[0].card.sourceEventKey, "inbox-row:alfred:9");

		const evBefore = db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n;
		strictEqual(closeAutoCard(db, "alfred", "inbox-row:alfred:9", "2026-01-03T00:00:00.000Z"), false);
		strictEqual(showCard(db, id).card.updatedAt, "2026-01-02T00:00:00.000Z");

		updateCard(db, BOTS, "alfred", id, { status: "dismissed" });
		const evDismissed = db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n;
		strictEqual(closeAutoCard(db, "alfred", "inbox-row:alfred:9", "2026-01-04T00:00:00.000Z"), false);
		strictEqual(showCard(db, id).card.status, "dismissed");
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, evDismissed);

		strictEqual(closeAutoCard(db, "alfred", "missing-key", "2026-01-05T00:00:00.000Z"), false);
		ok(evBefore > 0);
		db.close();
	});

	await check("Amendment: closeAutoCard with eventKey handles reopen after clear, dismissed update, and idempotency", () => {
		const { db } = freshBoard();
		const spec = {
			sourceKey: "pr:o/r#100",
			eventKey: "none/FAILURE@sha1",
			title: "PR #100",
			kind: "alert",
			status: "open",
			owner: "alfred",
			prRef: "o/r#100",
		};
		const { id } = upsertAutoCard(db, "alfred", spec, "2026-01-01T00:00:00.000Z");

		// Live card -> done with eventKey "clear-1"
		strictEqual(closeAutoCard(db, "alfred", spec.sourceKey, "2026-01-02T00:00:00.000Z", "clear-1"), true);
		const afterClose = showCard(db, id).card;
		strictEqual(afterClose.status, "done");
		strictEqual(afterClose.sourceEventKey, "clear-1");
		strictEqual(afterClose.updatedAt, "2026-01-02T00:00:00.000Z");

		// Same failure event A arrives again after clear-1 -> reopened
		const reopened = upsertAutoCard(db, "alfred", spec, "2026-01-03T00:00:00.000Z");
		deepStrictEqual(reopened, { id, outcome: "reopened" });
		strictEqual(showCard(db, id).card.status, "open");
		strictEqual(showCard(db, id).card.sourceEventKey, spec.eventKey);

		// Dismissed card + closeAutoCard with new eventKey: stays dismissed, no event, no updated_at bump, source_event_key untouched
		updateCard(db, BOTS, "trace-dev", id, { status: "dismissed" });
		const dismissedAt = showCard(db, id).card.updatedAt;
		const eventsBefore = db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n;
		strictEqual(closeAutoCard(db, "alfred", spec.sourceKey, "2026-01-05T00:00:00.000Z", "clear-2"), false);
		const afterDismissedClose = showCard(db, id).card;
		strictEqual(afterDismissedClose.status, "dismissed");
		strictEqual(afterDismissedClose.sourceEventKey, spec.eventKey, "a benign clear must not touch a dismissed card's event key");
		strictEqual(afterDismissedClose.updatedAt, dismissedAt);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, eventsBefore);

		// Second identical closeAutoCard with same eventKey is a no-op
		strictEqual(closeAutoCard(db, "alfred", spec.sourceKey, "2026-01-06T00:00:00.000Z", "clear-2"), false);
		deepStrictEqual(showCard(db, id).card, afterDismissedClose);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, eventsBefore);
		db.close();
	});

	await check("F3: closeAutoCard with an event key leaves a dismissed card's source_event_key unchanged", () => {
		const { db } = freshBoard();
		const spec = {
			sourceKey: "pr:o/r#200",
			eventKey: "blocker@sha200",
			title: "PR #200",
			kind: "review",
			status: "open",
			owner: "alfred",
			prRef: "o/r#200",
		};
		const { id } = upsertAutoCard(db, "alfred", spec, "2026-01-01T00:00:00.000Z");
		updateCard(db, BOTS, "trace-dev", id, { status: "dismissed" });
		const before = showCard(db, id).card;
		const eventsBefore = db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n;

		// A benign same-head close (CI went green, verdict cleared) must not rewrite the dismissed card's event key:
		// the key it keeps is what keeps the card dismissed instead of reopened by later same-head progress.
		strictEqual(closeAutoCard(db, "alfred", spec.sourceKey, "2026-01-02T00:00:00.000Z", "cleared@sha200"), false);
		const after = showCard(db, id).card;
		strictEqual(after.status, "dismissed");
		strictEqual(after.sourceEventKey, before.sourceEventKey);
		strictEqual(after.updatedAt, before.updatedAt);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, eventsBefore, "no event for a non-live card");

		// A done card still records the close key: the F3 guard must not stop the done path.
		const doneSpec = { ...spec, sourceKey: "pr:o/r#201" };
		const doneId = upsertAutoCard(db, "alfred", doneSpec, "2026-01-01T00:00:00.000Z").id;
		strictEqual(closeAutoCard(db, "alfred", doneSpec.sourceKey, "2026-01-02T00:00:00.000Z", "blocker@sha201"), true);
		strictEqual(showCard(db, doneId).card.status, "done");
		strictEqual(closeAutoCard(db, "alfred", doneSpec.sourceKey, "2026-01-03T00:00:00.000Z", "cleared@sha201"), false);
		strictEqual(showCard(db, doneId).card.sourceEventKey, "cleared@sha201", "a done card records the close key");
		db.close();
	});

	await check("upsertAutoCard validation and withCardSavepoint rollback + logging", () => {
		const { db } = freshBoard();
		const base = { sourceKey: "k1", eventKey: "e1", title: "Valid", kind: "work", status: "open", owner: "alfred" };
		throws(() => upsertAutoCard(db, "alfred", { ...base, kind: "bogus" }), BoardError);
		throws(() => upsertAutoCard(db, "alfred", { ...base, status: "done" }), BoardError);
		throws(() => upsertAutoCard(db, "alfred", { ...base, status: "dismissed" }), BoardError);
		throws(() => upsertAutoCard(db, "alfred", { ...base, prRef: "not-a-pr" }), BoardError);
		throws(() => upsertAutoCard(db, "alfred", { ...base, title: "   " }), BoardError);
		throws(() => upsertAutoCard(db, "alfred", { ...base, sourceKey: "  " }), BoardError);
		throws(() => upsertAutoCard(db, "alfred", { ...base, eventKey: "" }), BoardError);

		// Manual card exists outside savepoint, savepoint rolls back only failing work
		const manual = createCard(db, BOTS, "alfred", { title: "keep me" });
		const errors = [];
		const origErr = console.error;
		console.error = (...args) => errors.push(args.join(" "));
		try {
			db.exec("BEGIN IMMEDIATE");
			const okRes = withCardSavepoint(db, "ok-case", () => upsertAutoCard(db, "alfred", base, "2026-01-01T00:00:00.000Z"));
			deepStrictEqual(okRes, { id: manual.result.id + 1, outcome: "created" });

			const failRes = withCardSavepoint(db, "bad-pr", () => {
				upsertAutoCard(db, "alfred", { ...base, sourceKey: "k2", eventKey: "e2" }, "2026-01-01T00:00:00.000Z");
				throw new Error("boom inside savepoint");
			});
			strictEqual(failRes, undefined);
			db.exec("COMMIT");
		} finally {
			console.error = origErr;
		}
		strictEqual(errors.length, 1);
		strictEqual(errors[0], "wayne-bot: auto card bad-pr failed: boom inside savepoint");
		// k1 survived, k2 rolled back
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_cards").get().n, 2);
		strictEqual(db.prepare("SELECT 1 FROM board_cards WHERE source_key = 'k2'").get(), undefined);
		db.close();
	});

	await check("U34: board CLI update and comment succeed on an auto card, and show prints source:", async () => {
		const botsDir = join(tmp, "cli-bots");
		for (const slug of ["alfred", "engai"]) {
			mkdirSync(join(botsDir, slug), { recursive: true });
			writeFileSync(join(botsDir, slug, "bot.yaml"), `id: ${slug}-id\nname: ${slug}\n`);
		}
		const db = openBoard({ root: botsDir, busyTimeoutMs: 5000, create: true });
		const { id: autoId } = upsertAutoCard(
			db,
			"alfred",
			{ sourceKey: "inbox-row:alfred:42", eventKey: "inbox-row:alfred:42", title: "CLI auto", kind: "decision", status: "waiting", owner: "alfred" },
			"2026-01-01T00:00:00.000Z",
		);
		const manual = createCard(db, new Set(["alfred", "engai"]), "alfred", { title: "CLI manual" });
		db.close();

		const upd = await boardCli(["update", String(autoId), "--status", "working", "--author", "engai"], botsDir);
		strictEqual(upd.status, 0, upd.stderr);
		ok(upd.stdout.startsWith(`updated #${autoId}`), upd.stdout);

		const cmt = await boardCli(["comment", String(autoId), "--author", "engai", "--", "looks good"], botsDir);
		strictEqual(cmt.status, 0, cmt.stderr);
		ok(cmt.stdout.includes(`on #${autoId}`), cmt.stdout);

		const showAuto = await boardCli(["show", String(autoId)], botsDir);
		strictEqual(showAuto.status, 0, showAuto.stderr);
		const autoLines = showAuto.stdout.split("\n");
		ok(autoLines.includes("source: inbox-row:alfred:42"), showAuto.stdout);
		ok(autoLines.includes("status: working"), showAuto.stdout);
		ok(autoLines.some((l) => l.includes(": looks good")), showAuto.stdout);

		const showManual = await boardCli(["show", String(manual.result.id)], botsDir);
		strictEqual(showManual.status, 0, showManual.stderr);
		ok(!showManual.stdout.split("\n").some((l) => l.startsWith("source:")), showManual.stdout);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
