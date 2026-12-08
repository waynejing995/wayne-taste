/**
 * U25-U28: the wake drain (`board/wake.ts`) called directly with a fake `send` on a temp store.
 *
 * The board file lives under a mkdtemp root; HOME and WAYNE_BOTS_DIR point there, nothing touches ~/.wayne,
 * and nothing reaches the network. No HomeBinding is involved.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-drain-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openBoard, createCard, updateCard, addComment, pendingWakes, markDelivered } = await jiti.import("../board/store.ts");
const { renderWake, wakeIdsInBranch, drainWakes } = await jiti.import("../board/wake.ts");

const BOTS = new Set(["alfred", "trace-dev"]);
let rootSeq = 0;
function freshBoard(busyTimeoutMs = 5000) {
	const root = join(tmp, "roots", `r${++rootSeq}`);
	const db = openBoard({ root, busyTimeoutMs, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	return { root, db };
}
const noSeen = () => new Set();

function fakeSend() {
	const calls = [];
	const send = (message, options) => calls.push({ message, options });
	return { calls, send };
}

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

try {
	await check("U25: three pending wakes drain into one board-wake message, bodies cut at 1500, rows delivered, second drain silent", () => {
		const { db } = freshBoard();
		createCard(db, BOTS, "trace-dev", { title: "Fix CI flake", owner: "alfred" });
		updateCard(db, BOTS, "trace-dev", 1, { status: "waiting" });
		const body = "x".repeat(4000);
		addComment(db, BOTS, "trace-dev", 1, body);
		const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
		strictEqual(ids.length, 3);

		const { calls, send } = fakeSend();
		const sent = new Set();
		const first = drainWakes(db, "alfred", send, sent, noSeen);
		strictEqual(calls.length, 1);
		const [{ message, options }] = calls;
		strictEqual(message.customType, "board-wake");
		strictEqual(message.display, true);
		strictEqual(options.triggerTurn, true);
		deepStrictEqual(message.details.wakeIds, ids);
		strictEqual(message.details.eventIds.length, 3);
		deepStrictEqual(message.details.cardIds, [1]);
		ok(message.content.includes("x".repeat(1500) + "… (board_show 1 for the rest)"), message.content);
		ok(!message.content.includes("x".repeat(1501)), "comment body must be cut at 1500 chars");
		ok(message.content.includes("board_show 1"));
		deepStrictEqual(first, { state: "delivered", delivered: message.details.eventIds });
		strictEqual(pendingWakes(db, "alfred").length, 0);

		const second = drainWakes(db, "alfred", send, sent, noSeen);
		strictEqual(calls.length, 1, "second drain must not send");
		deepStrictEqual(second, { state: "idle-empty", delivered: [] });
		db.close();
	});

	await check("U26: send then a failed mark leaves ids in sent; next drain with the lock released marks without a second send", () => {
		const { root, db } = freshBoard(100);
		createCard(db, BOTS, "trace-dev", { title: "Rotate token", owner: "alfred" });
		const other = openBoard({ root, busyTimeoutMs: 100, create: false });
		const { calls, send } = fakeSend();
		const sent = new Set();

		other.exec("BEGIN IMMEDIATE");
		throws(() => drainWakes(db, "alfred", send, sent, noSeen), /locked|BUSY/i);
		strictEqual(calls.length, 1, "send ran before the mark failed");
		const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
		strictEqual(ids.length, 1);
		deepStrictEqual([...sent], ids);
		other.exec("ROLLBACK");

		const res = drainWakes(db, "alfred", send, sent, noSeen);
		strictEqual(calls.length, 1, "retry must not send again");
		strictEqual(res.state, "delivered");
		strictEqual(pendingWakes(db, "alfred").length, 0);
		other.close();
		db.close();
	});

	await check("U27: wakeIdsInBranch reads only board-wake entries; drain skips ids the session holds and never reads the branch for an empty outbox", () => {
		const branch = [
			{ type: "custom_message", customType: "board-wake", details: { wakeIds: [1, 2] } },
			{ type: "message", customType: "board-wake", details: { wakeIds: [7] } },
			{ type: "custom_message", customType: "inbox", details: { wakeIds: [9] } },
			{ customType: "board-wake", details: { wakeIds: [3] } },
			"not an entry",
			null,
		];
		deepStrictEqual([...wakeIdsInBranch(branch)].sort(), [1, 2, 3]);

		const { db } = freshBoard();
		createCard(db, BOTS, "trace-dev", { title: "Review diff", owner: "alfred" });
		updateCard(db, BOTS, "trace-dev", 1, { status: "working" });
		const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
		const { calls, send } = fakeSend();
		let seenCalls = 0;
		const seen = () => {
			seenCalls++;
			return new Set(ids);
		};
		const res = drainWakes(db, "alfred", send, new Set(), seen);
		strictEqual(calls.length, 0);
		strictEqual(seenCalls, 1);
		strictEqual(res.state, "delivered");
		strictEqual(pendingWakes(db, "alfred").length, 0);

		const emptyCalls = { n: 0 };
		drainWakes(db, "alfred", send, new Set(), () => {
			emptyCalls.n++;
			return new Set();
		});
		strictEqual(emptyCalls.n, 0, "seenInSession must not be called when no rows are pending");
		db.close();
	});

	await check("U28: a pending row of an unknown kind renders as 'event <kind> by <actor>' and the drain succeeds", () => {
		const { db } = freshBoard();
		createCard(db, BOTS, "trace-dev", { title: "Future kind", owner: "alfred" });
		const cardId = 1;
		const at = new Date().toISOString();
		markDelivered(db, pendingWakes(db, "alfred").map((r) => r.wakeId), at);
		const eventId = Number(
			db.prepare("INSERT INTO board_events (card_id, kind, actor, comment_id, payload, created_at) VALUES (?, 'future', 'trace-dev', NULL, '{}', ?)").run(cardId, at).lastInsertRowid,
		);
		db.prepare("INSERT INTO wakes (event_id, target_bot, card_id, created_at) VALUES (?, 'alfred', ?, ?)").run(eventId, cardId, at);

		const rows = pendingWakes(db, "alfred");
		const text = renderWake(rows);
		ok(text.split("\n").includes(`#1 [open] "Future kind" (owner alfred): event future by trace-dev`), text);

		const { calls, send } = fakeSend();
		const res = drainWakes(db, "alfred", send, new Set(), noSeen);
		strictEqual(calls.length, 1);
		strictEqual(res.state, "delivered");
		deepStrictEqual(res.delivered, [eventId]);
		strictEqual(pendingWakes(db, "alfred").length, 0);
		db.close();
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
