/**
 * U1-U3 (I1): board primitives for agent card binding, liftOpen on upsertAutoCard,
 * openCardsFor, and deduplicated addSystemComment.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-bind-"));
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
	agentCardFor,
	bindAgentCard,
	checkBindable,
	setAgentCardStatus,
	addSystemComment,
	openCardsFor,
} = await jiti.import("../state/board.ts");
const { agentCardSpec } = await jiti.import("../state/auto-cards.ts");
const { withRead } = await jiti.import("../state/db.ts");

const BOTS = new Set(["alpha", "beta"]);
let rootSeq = 0;
function freshBoard() {
	const root = join(tmp, "roots", `r${++rootSeq}`);
	makeBot(root, "alpha");
	makeBot(root, "beta");
	const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	return { root, db };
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
	await check("U1: bindAgentCard binds manual card without/with activate, handles already, refusals, and superseding", () => {
		const { db } = freshBoard();

		// Open manual card #1 binds to agent:alpha:n without activate
		const c1 = createCard(db, BOTS, "alpha", { title: "Manual 1", owner: "alpha", watchers: ["beta"] }).result;
		strictEqual(c1.id, 1);
		strictEqual(checkBindable(db, 1, "alpha", "n"), "open");

		const r1 = bindAgentCard(db, "alpha", 1, "alpha", "n", { activate: false }, "2026-01-01T00:01:00.000Z");
		deepStrictEqual(r1, { id: 1, outcome: "bound", status: "open" });
		const after1 = showCard(db, 1).card;
		strictEqual(after1.sourceKey, "agent:alpha:n");
		strictEqual(after1.agentName, "n");
		strictEqual(after1.owner, "alpha");
		strictEqual(after1.status, "open");

		// Rebinding returns already
		const rebind = bindAgentCard(db, "alpha", 1, "alpha", "n", { activate: false }, "2026-01-01T00:02:00.000Z");
		deepStrictEqual(rebind, { id: 1, outcome: "already", status: "open" });

		// Activate open, waiting, and done cards -> each ends working with one status event
		const evBeforeOpen = db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = 1 AND kind = 'status'").get().n;
		const r1Act = bindAgentCard(db, "alpha", 1, "alpha", "n", { activate: true }, "2026-01-01T00:03:00.000Z");
		deepStrictEqual(r1Act, { id: 1, outcome: "already", status: "working" });
		strictEqual(showCard(db, 1).card.status, "working");
		const openEvs = db.prepare("SELECT payload FROM board_events WHERE card_id = 1 AND kind = 'status' ORDER BY id").all();
		strictEqual(openEvs.length, evBeforeOpen + 1);
		deepStrictEqual(JSON.parse(openEvs[openEvs.length - 1].payload), { status: ["open", "working"] });

		// Waiting card #2 -> activates to working and supersedes #1 (live holder of agent:alpha:n)
		const c2 = createCard(db, BOTS, "alpha", { title: "Waiting 2", status: "waiting", watchers: ["beta"] }).result;
		strictEqual(c2.id, 2);
		const r2 = bindAgentCard(db, "alpha", 2, "alpha", "n", { activate: true }, "2026-01-01T00:04:00.000Z");
		deepStrictEqual(r2, { id: 2, outcome: "bound", status: "working", superseded: 1 });
		strictEqual(showCard(db, 2).card.status, "working");
		strictEqual(showCard(db, 2).card.sourceKey, "agent:alpha:n");
		const w2Evs = db.prepare("SELECT payload FROM board_events WHERE card_id = 2 AND kind = 'status' ORDER BY id").all();
		strictEqual(w2Evs.length, 1);
		deepStrictEqual(JSON.parse(w2Evs[0].payload), { status: ["waiting", "working"] });

		// Superseded #1 is dismissed, has comment "superseded by #2", and lost source_key
		const old1 = showCard(db, 1);
		strictEqual(old1.card.status, "dismissed");
		strictEqual(old1.card.sourceKey, null);
		ok(old1.comments.some((c) => c.body === "superseded by #2" && c.author === "alpha"));
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_cards WHERE source_key = 'agent:alpha:n'").get().n, 1);

		// Done card #3 -> activates to working and supersedes #2
		const c3 = createCard(db, BOTS, "alpha", { title: "Done 3", status: "done", watchers: ["beta"] }).result;
		strictEqual(c3.id, 3);
		const r3 = bindAgentCard(db, "alpha", 3, "alpha", "n", { activate: true }, "2026-01-01T00:05:00.000Z");
		deepStrictEqual(r3, { id: 3, outcome: "bound", status: "working", superseded: 2 });
		strictEqual(showCard(db, 3).card.status, "working");
		const d3Evs = db.prepare("SELECT payload FROM board_events WHERE card_id = 3 AND kind = 'status' ORDER BY id").all();
		strictEqual(d3Evs.length, 1);
		deepStrictEqual(JSON.parse(d3Evs[0].payload), { status: ["done", "working"] });
		strictEqual(showCard(db, 2).card.status, "dismissed");
		strictEqual(showCard(db, 2).card.sourceKey, null);

		// Done holder of agent:alpha:m only loses its source_key (no dismissed status, no superseded comment)
		const c4 = createCard(db, BOTS, "alpha", { title: "Done holder", status: "done", watchers: ["beta"] }).result;
		bindAgentCard(db, "alpha", c4.id, "alpha", "m", { activate: false }, "2026-01-01T00:06:00.000Z");
		strictEqual(showCard(db, c4.id).card.sourceKey, "agent:alpha:m");
		const c5 = createCard(db, BOTS, "alpha", { title: "New m", status: "open" }).result;
		const r5 = bindAgentCard(db, "alpha", c5.id, "alpha", "m", { activate: false }, "2026-01-01T00:07:00.000Z");
		deepStrictEqual(r5, { id: c5.id, outcome: "bound", status: "open" });
		const old4 = showCard(db, c4.id);
		strictEqual(old4.card.status, "done");
		strictEqual(old4.card.sourceKey, null);
		strictEqual(old4.comments.length, 0);
		strictEqual(showCard(db, c5.id).card.sourceKey, "agent:alpha:m");

		// Card with another source_key keeps it; agentCardFor finds it; setAgentCardStatus transitions it
		const threadId = upsertAutoCard(
			db,
			"alpha",
			{
				sourceKey: "teams-thread:ch:9",
				eventKey: "ev-1",
				title: "Thread task",
				kind: "work",
				status: "open",
				owner: "alpha",
			},
			"2026-01-01T00:08:00.000Z",
		).id;
		updateCard(db, BOTS, "alpha", threadId, { watchers: ["beta"] });
		const rt = bindAgentCard(db, "alpha", threadId, "alpha", "th", { activate: true }, "2026-01-01T00:09:00.000Z");
		deepStrictEqual(rt, { id: threadId, outcome: "bound", status: "working" });
		const threadCard = showCard(db, threadId).card;
		strictEqual(threadCard.sourceKey, "teams-thread:ch:9");
		strictEqual(threadCard.agentName, "th");
		strictEqual(agentCardFor(db, "alpha", "th")?.id, threadId);
		strictEqual(setAgentCardStatus(db, "alpha", threadId, "working", "2026-01-01T00:09:30.000Z"), false);
		strictEqual(setAgentCardStatus(db, "alpha", threadId, "done", "2026-01-01T00:10:00.000Z"), true);
		strictEqual(showCard(db, threadId).card.status, "done");

		// Refusals throw BoardError and change nothing
		const cOther = createCard(db, BOTS, "alpha", { title: "Other" }).result;
		bindAgentCard(db, "alpha", cOther.id, "alpha", "other", { activate: false }, "2026-01-01T00:11:00.000Z");

		const cardsSnap = db.prepare("SELECT * FROM board_cards ORDER BY id").all();
		const eventsSnap = db.prepare("SELECT * FROM board_events ORDER BY id").all();
		const commentsSnap = db.prepare("SELECT * FROM board_comments ORDER BY id").all();

		throws(() => checkBindable(db, 99, "alpha", "n"), (e) => e instanceof BoardError && /no card #99/.test(e.message));
		throws(() => bindAgentCard(db, "alpha", 99, "alpha", "n", { activate: false }), (e) => e instanceof BoardError && /no card #99/.test(e.message));

		// Card 1 is dismissed
		throws(() => checkBindable(db, 1, "alpha", "n"), BoardError);
		throws(() => bindAgentCard(db, "alpha", 1, "alpha", "n", { activate: false }), BoardError);

		// cOther holds agent:alpha:other
		throws(() => checkBindable(db, cOther.id, "alpha", "n"), (e) => e instanceof BoardError && /already tracks agent:alpha:other/.test(e.message));
		throws(
			() => bindAgentCard(db, "alpha", cOther.id, "alpha", "n", { activate: false }),
			(e) => e instanceof BoardError && /already tracks agent:alpha:other/.test(e.message),
		);

		deepStrictEqual(db.prepare("SELECT * FROM board_cards ORDER BY id").all(), cardsSnap);
		deepStrictEqual(db.prepare("SELECT * FROM board_events ORDER BY id").all(), eventsSnap);
		deepStrictEqual(db.prepare("SELECT * FROM board_comments ORDER BY id").all(), commentsSnap);
		db.close();
	});

	await check("U2: upsertAutoCard liftOpen lifts open to working with status event, keeps waiting, and respects absent liftOpen", () => {
		const { db } = freshBoard();

		// 1. Bound open card + agentCardSpec (which sets liftOpen: true) -> working + one status event [open, working]
		const c1 = createCard(db, BOTS, "alpha", { title: "Bound open", owner: "alpha", watchers: ["beta"] }).result;
		bindAgentCard(db, "alpha", c1.id, "alpha", "w1", { activate: false }, "2026-01-01T00:00:00.000Z");
		const countBefore = db.prepare("SELECT COUNT(*) AS n FROM board_cards").get().n;
		const spec = agentCardSpec("alpha", { name: "w1", goal: "g1", since: "2026-01-01T00:01:00.000Z" });
		strictEqual(spec.liftOpen, true);

		const up1 = upsertAutoCard(db, "alpha", spec, "2026-01-01T00:01:00.000Z");
		deepStrictEqual(up1, { id: c1.id, outcome: "reopened" });
		strictEqual(showCard(db, c1.id).card.status, "working");
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_cards").get().n, countBefore);
		const evs = db.prepare("SELECT payload FROM board_events WHERE card_id = ? AND kind = 'status' ORDER BY id").all(c1.id);
		strictEqual(evs.length, 1);
		deepStrictEqual(JSON.parse(evs[0].payload), { status: ["open", "working"] });

		// 2. Waiting card with liftOpen stays waiting
		const c2 = createCard(db, BOTS, "alpha", { title: "Waiting", status: "waiting", owner: "alpha", watchers: ["beta"] }).result;
		bindAgentCard(db, "alpha", c2.id, "alpha", "w2", { activate: false }, "2026-01-01T00:02:00.000Z");
		const up2 = upsertAutoCard(
			db,
			"alpha",
			agentCardSpec("alpha", { name: "w2", goal: "g2", since: "2026-01-01T00:03:00.000Z" }),
			"2026-01-01T00:03:00.000Z",
		);
		deepStrictEqual(up2, { id: c2.id, outcome: "kept" });
		strictEqual(showCard(db, c2.id).card.status, "waiting");
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ? AND kind = 'status'").get(c2.id).n, 0);

		// 3. Spec without liftOpen keeps open
		const c3 = createCard(db, BOTS, "alpha", { title: "Open no lift", owner: "alpha", watchers: ["beta"] }).result;
		bindAgentCard(db, "alpha", c3.id, "alpha", "w3", { activate: false }, "2026-01-01T00:04:00.000Z");
		const { liftOpen: _omit, ...noLiftSpec } = agentCardSpec("alpha", { name: "w3", goal: "g3", since: "2026-01-01T00:05:00.000Z" });
		const up3 = upsertAutoCard(db, "alpha", noLiftSpec, "2026-01-01T00:05:00.000Z");
		deepStrictEqual(up3, { id: c3.id, outcome: "kept" });
		strictEqual(showCard(db, c3.id).card.status, "open");
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ? AND kind = 'status'").get(c3.id).n, 0);

		db.close();
	});

	await check("U3: openCardsFor lists open/waiting owned or unowned newest-first (incl read-only), and addSystemComment wakes & deduplicates", () => {
		const { root, db } = freshBoard();

		const cAlphaOpen = createCard(db, BOTS, "alpha", { title: "Alpha open", owner: "alpha", kind: "work" }).result;
		const cUnownedWait = createCard(db, BOTS, "alpha", { title: "Unowned wait", status: "waiting", kind: "decision" }).result;
		const cBetaOpen = createCard(db, BOTS, "beta", { title: "Beta open", owner: "beta" }).result;
		const cAlphaWorking = createCard(db, BOTS, "alpha", { title: "Alpha working", owner: "alpha", status: "working" }).result;
		const cAlphaDone = createCard(db, BOTS, "alpha", { title: "Alpha done", owner: "alpha", status: "done" }).result;
		const cAlphaDismissed = createCard(db, BOTS, "alpha", { title: "Alpha dismissed", owner: "alpha", status: "dismissed" }).result;

		// Set deterministic updated_at to verify updated_at DESC, id DESC ordering
		db.prepare("UPDATE board_cards SET updated_at = '2026-01-01T00:01:00.000Z' WHERE id = ?").run(cAlphaOpen.id);
		db.prepare("UPDATE board_cards SET updated_at = '2026-01-01T00:02:00.000Z' WHERE id = ?").run(cUnownedWait.id);
		const cAlphaWaitTie = createCard(db, BOTS, "alpha", { title: "Alpha wait tie", owner: "alpha", status: "waiting", kind: "alert" }).result;
		db.prepare("UPDATE board_cards SET updated_at = '2026-01-01T00:02:00.000Z' WHERE id = ?").run(cAlphaWaitTie.id);

		// Touch unused bindings so linter stays happy
		ok(cBetaOpen.id && cAlphaWorking.id && cAlphaDone.id && cAlphaDismissed.id);

		const list = openCardsFor(db, "alpha");
		deepStrictEqual(list, [
			{ id: cAlphaWaitTie.id, status: "waiting", kind: "alert", title: "Alpha wait tie", updatedAt: "2026-01-01T00:02:00.000Z" },
			{ id: cUnownedWait.id, status: "waiting", kind: "decision", title: "Unowned wait", updatedAt: "2026-01-01T00:02:00.000Z" },
			{ id: cAlphaOpen.id, status: "open", kind: "work", title: "Alpha open", updatedAt: "2026-01-01T00:01:00.000Z" },
		]);

		// Must also work on a v3 DB opened read-only
		const roList = withRead(root, [], (roDb) => openCardsFor(roDb, "alpha"));
		deepStrictEqual(roList, list);

		// addSystemComment on existing key with differing author -> 1 comment + 1 event + wake for owner
		upsertAutoCard(
			db,
			"alpha",
			{ sourceKey: "agent:alpha:sys", eventKey: "ev-1", title: "Sys card", kind: "work", status: "working", owner: "alpha" },
			"2026-01-01T00:03:00.000Z",
		);
		const wakesBefore = pendingWakes(db, "alpha").length;
		const cid1 = addSystemComment(db, "beta", "agent:alpha:sys", "agent went idle", { dedup: true }, "2026-01-01T00:04:00.000Z");
		strictEqual(typeof cid1, "number");
		const wakesAfter = pendingWakes(db, "alpha");
		strictEqual(wakesAfter.length, wakesBefore + 1);
		strictEqual(wakesAfter[wakesAfter.length - 1].kind, "comment");
		strictEqual(wakesAfter[wakesAfter.length - 1].comment?.body, "agent went idle");

		// Dedup with identical body -> undefined and writes nothing
		const cmCount = db.prepare("SELECT COUNT(*) AS n FROM board_comments").get().n;
		const evCount = db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n;
		const wakeCount = db.prepare("SELECT COUNT(*) AS n FROM board_wakes").get().n;
		const cidDup = addSystemComment(db, "beta", "agent:alpha:sys", "agent went idle", { dedup: true }, "2026-01-01T00:05:00.000Z");
		strictEqual(cidDup, undefined);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_comments").get().n, cmCount);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, evCount);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_wakes").get().n, wakeCount);

		// Missing sourceKey -> undefined and writes nothing
		const cidMissing = addSystemComment(db, "beta", "agent:alpha:missing", "hello", { dedup: false }, "2026-01-01T00:06:00.000Z");
		strictEqual(cidMissing, undefined);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_comments").get().n, cmCount);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events").get().n, evCount);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_wakes").get().n, wakeCount);

		db.close();
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
