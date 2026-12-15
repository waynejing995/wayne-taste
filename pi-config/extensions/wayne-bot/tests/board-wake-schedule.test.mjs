/**
 * U8–U16, U22, U29: scheduled wake on the board store.
 *
 * The board file lives under a mkdtemp root (HOME and WAYNE_BOTS_DIR point there); nothing
 * touches ~/.wayne and nothing reaches the network.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-wake-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const store = await jiti.import("../state/board.ts");
const { SCHEMA_V1, MIGRATE_V2, MIGRATE_V3, stateDbPath } = await jiti.import("../state/db.ts");
const { reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");
const { withRead } = await jiti.import("../state/db.ts");
const {
	BoardError,
	openBoard,
	createCard,
	updateCard,
	updateCardTx,
	inImmediate,
	upsertAutoCard,
	closeAutoCard,
	setAgentCardStatus,
	bindAgentCard,
	agentCardFor,
	fireDueCardWakes,
} = store;

const BOTS = new Set(["alfred", "trace-dev", "engai"]);
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
let rootSeq = 0;

function freshBoard() {
	const root = join(tmp, "roots", `r${++rootSeq}`);
	const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	return { root, db };
}

function wakeCols(db, id) {
	const row = db.prepare("SELECT wake_at, wake_cron, wake_note FROM board_cards WHERE id = ?").get(id);
	return { wake_at: row.wake_at, wake_cron: row.wake_cron, wake_note: row.wake_note };
}

function arm(db, id, { at, cron = null, note = null }) {
	db.prepare("UPDATE board_cards SET wake_at = ?, wake_cron = ?, wake_note = ? WHERE id = ?").run(at, cron, note, id);
}

/** A v3 file: SCHEMA_V1 + MIGRATE_V2 + MIGRATE_V3, user_version 3, no wake columns. */
function buildV3(root, extraSql = "") {
	mkdirSync(root, { recursive: true });
	const db = openSqlite(stateDbPath(root));
	db.exec("PRAGMA foreign_keys=OFF");
	db.exec(SCHEMA_V1);
	db.exec(MIGRATE_V2);
	db.exec(MIGRATE_V3);
	if (extraSql) db.exec(extraSql);
	db.exec("PRAGMA user_version = 3");
	db.exec("PRAGMA foreign_keys=ON");
	db.close();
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

const NOW = new Date("2026-06-15T12:00:00.000Z");
const DUE = "2026-06-15T11:59:59.000Z";
const SLOT = "2026-06-15T12:10:00.000Z";

/** Test double for nextSlot: every N minutes after `after`, not the real cron. */
function everyMinutes(n) {
	return (_cron, after) => new Date(after.getTime() + n * 60_000);
}

try {
	await check("U8: set replaces the whole wake; cron stores the given wakeAt; blank or absent note is NULL", () => {
		const { db } = freshBoard();
		const id = createCard(db, BOTS, "alfred", { title: "wake me" }).result.id;
		const one = updateCard(db, BOTS, "alfred", id, {
			wake: { set: { wakeAt: "2026-06-15T13:00:00.000Z", wakeCron: null }, note: "first" },
		});
		strictEqual(one.result.wakeAt, "2026-06-15T13:00:00.000Z");
		strictEqual(one.result.wakeCron, null);
		strictEqual(one.result.wakeNote, "first");
		deepStrictEqual(wakeCols(db, id), { wake_at: "2026-06-15T13:00:00.000Z", wake_cron: null, wake_note: "first" });

		const cron = updateCard(db, BOTS, "alfred", id, {
			wake: { set: { wakeAt: SLOT, wakeCron: "*/10 * * * *" }, note: "check prod" },
		});
		strictEqual(cron.result.wakeAt, SLOT);
		strictEqual(cron.result.wakeCron, "*/10 * * * *");
		strictEqual(cron.result.wakeNote, "check prod");

		const blank = updateCard(db, BOTS, "alfred", id, {
			wake: { set: { wakeAt: SLOT, wakeCron: "*/10 * * * *" }, note: "" },
		});
		strictEqual(blank.result.wakeNote, null);
		strictEqual(wakeCols(db, id).wake_note, null);

		updateCard(db, BOTS, "alfred", id, {
			wake: { set: { wakeAt: SLOT, wakeCron: "*/10 * * * *" }, note: "kept?" },
		});
		const replaced = updateCard(db, BOTS, "alfred", id, {
			wake: { set: { wakeAt: "2026-06-15T14:00:00.000Z", wakeCron: null } },
		});
		strictEqual(replaced.result.wakeAt, "2026-06-15T14:00:00.000Z");
		strictEqual(replaced.result.wakeCron, null);
		strictEqual(replaced.result.wakeNote, null);
		strictEqual(wakeCols(db, id).wake_note, null);
		db.close();
	});

	await check("U9: note-only on unarmed, set on closed, and create refusals", () => {
		const { db } = freshBoard();
		const id = createCard(db, BOTS, "alfred", { title: "open" }).result.id;
		throws(
			() => updateCard(db, BOTS, "alfred", id, { wake: { note: "nope" } }),
			(e) => e instanceof BoardError && e.message === `card #${id} has no wake; give --wake-at or --wake-cron`,
		);

		const done = createCard(db, BOTS, "alfred", { title: "done", status: "done" }).result.id;
		throws(
			() => updateCard(db, BOTS, "alfred", done, { wake: { set: { wakeAt: SLOT, wakeCron: null } } }),
			(e) => e instanceof BoardError && e.message === `card #${done} is done; reopen it before setting a wake`,
		);
		const dismissed = createCard(db, BOTS, "alfred", { title: "dismissed", status: "dismissed" }).result.id;
		throws(
			() => updateCard(db, BOTS, "alfred", dismissed, { wake: { set: { wakeAt: SLOT, wakeCron: null }, note: "x" } }),
			(e) => e instanceof BoardError && e.message === `card #${dismissed} is dismissed; reopen it before setting a wake`,
		);

		arm(db, id, { at: SLOT, note: "armed" });
		throws(
			() => updateCard(db, BOTS, "alfred", id, { status: "done", wake: { set: { wakeAt: SLOT, wakeCron: null } } }),
			(e) => e instanceof BoardError && e.message === `card #${id} is done; reopen it before setting a wake`,
		);
		deepStrictEqual(wakeCols(db, id), { wake_at: SLOT, wake_cron: null, wake_note: "armed" });
		strictEqual(db.prepare("SELECT status FROM board_cards WHERE id = ?").get(id).status, "open");

		throws(
			() => createCard(db, BOTS, "alfred", { title: "note only", wake: { note: "later" } }),
			(e) => e instanceof BoardError && e.message === "--wake-note needs --wake-at or --wake-cron",
		);
		throws(
			() => createCard(db, BOTS, "alfred", { title: "closed", status: "done", wake: { set: { wakeAt: SLOT, wakeCron: null } } }),
			(e) => e instanceof BoardError && e.message === "a new card is done; reopen it before setting a wake",
		);
		throws(
			() => createCard(db, BOTS, "alfred", { title: "closed", status: "dismissed", wake: { set: { wakeAt: SLOT, wakeCron: "0 9 * * *" } } }),
			(e) => e instanceof BoardError && e.message === "a new card is dismissed; reopen it before setting a wake",
		);
		strictEqual(count(db, "board_cards"), 3);
		db.close();
	});

	await check("U10: wake set, note, and clear are quiet and clear NULLs three columns", () => {
		const { db } = freshBoard();
		const id = createCard(db, BOTS, "trace-dev", { title: "quiet", owner: "alfred" }).result.id;
		const events = () => count(db, "board_events");
		const wakes = () => count(db, "board_wakes");
		const beforeE = events();
		const beforeW = wakes();
		const updated = db.prepare("SELECT updated_at FROM board_cards WHERE id = ?").get(id).updated_at;

		const set = updateCard(db, BOTS, "alfred", id, {
			wake: { set: { wakeAt: SLOT, wakeCron: null }, note: "check prod" },
		});
		strictEqual(set.eventId, null);
		deepStrictEqual(set.targets, []);
		strictEqual(events(), beforeE);
		strictEqual(wakes(), beforeW);
		ok(set.result.updatedAt > updated);

		const noted = updateCard(db, BOTS, "alfred", id, { wake: { note: "   " } });
		strictEqual(noted.eventId, null);
		strictEqual(noted.result.wakeNote, null);
		strictEqual(events(), beforeE);
		strictEqual(wakes(), beforeW);
		ok(noted.result.updatedAt >= set.result.updatedAt);

		const cleared = updateCard(db, BOTS, "alfred", id, { wake: { clear: true } });
		strictEqual(cleared.eventId, null);
		deepStrictEqual(wakeCols(db, id), { wake_at: null, wake_cron: null, wake_note: null });
		strictEqual(cleared.result.wakeAt, null);
		strictEqual(events(), beforeE);
		strictEqual(wakes(), beforeW);
		ok(cleared.result.updatedAt >= noted.result.updatedAt);

		const again = updateCard(db, BOTS, "alfred", id, { wake: { set: { wakeAt: SLOT, wakeCron: "*/10 * * * *" }, note: "again" } });
		const withStatus = updateCard(db, BOTS, "trace-dev", id, { status: "waiting", wake: { note: "still" } });
		ok(withStatus.eventId);
		strictEqual(db.prepare("SELECT kind FROM board_events WHERE id = ?").get(withStatus.eventId).kind, "status");
		strictEqual(again.result.wakeCron, "*/10 * * * *");
		strictEqual(withStatus.result.wakeNote, "still");
		strictEqual(events(), beforeE + 1);
		db.close();
	});

	await check("U11: every status writer disarms an armed card; reopen keeps NULL", () => {
		const { db } = freshBoard();
		const nullWake = { wake_at: null, wake_cron: null, wake_note: null };

		const doneId = createCard(db, BOTS, "alfred", { title: "to done" }).result.id;
		arm(db, doneId, { at: SLOT, cron: "*/10 * * * *", note: "n" });
		updateCard(db, BOTS, "alfred", doneId, { status: "done" });
		deepStrictEqual(wakeCols(db, doneId), nullWake);
		updateCard(db, BOTS, "alfred", doneId, { status: "open" });
		deepStrictEqual(wakeCols(db, doneId), nullWake);

		const dismissedId = createCard(db, BOTS, "alfred", { title: "to dismissed" }).result.id;
		arm(db, dismissedId, { at: SLOT, note: "n" });
		inImmediate(db, () => updateCardTx(db, BOTS, "alfred", dismissedId, { status: "dismissed" }));
		deepStrictEqual(wakeCols(db, dismissedId), nullWake);

		const closed = inImmediate(db, () =>
			upsertAutoCard(db, "alfred", {
				sourceKey: "inbox-row:alfred:close",
				eventKey: "e1",
				title: "close me",
				kind: "work",
				status: "open",
				owner: "alfred",
			}),
		);
		arm(db, closed.id, { at: SLOT, cron: "0 9 * * *", note: "n" });
		inImmediate(db, () => closeAutoCard(db, "alfred", "inbox-row:alfred:close"));
		deepStrictEqual(wakeCols(db, closed.id), nullWake);
		strictEqual(db.prepare("SELECT status FROM board_cards WHERE id = ?").get(closed.id).status, "done");

		const agentDone = inImmediate(db, () =>
			upsertAutoCard(db, "alfred", {
				sourceKey: "agent:alfred:gone",
				eventKey: "e2",
				title: "agent done",
				kind: "work",
				status: "working",
				owner: "alfred",
				agentName: "gone",
			}),
		);
		arm(db, agentDone.id, { at: SLOT, note: "n" });
		inImmediate(db, () => setAgentCardStatus(db, "alfred", agentDone.id, "done"));
		deepStrictEqual(wakeCols(db, agentDone.id), nullWake);

		const holder = inImmediate(db, () =>
			upsertAutoCard(db, "alfred", {
				sourceKey: "agent:alfred:n",
				eventKey: "e3",
				title: "holder",
				kind: "work",
				status: "working",
				owner: "alfred",
				agentName: "n",
			}),
		);
		arm(db, holder.id, { at: SLOT, cron: "*/5 * * * *", note: "hold" });
		const next = createCard(db, BOTS, "alfred", { title: "next", owner: "alfred" }).result.id;
		inImmediate(db, () => bindAgentCard(db, "alfred", next, "alfred", "n", { activate: false }));
		strictEqual(db.prepare("SELECT status FROM board_cards WHERE id = ?").get(holder.id).status, "dismissed");
		deepStrictEqual(wakeCols(db, holder.id), nullWake);

		db.close();
	});

	await check("U12: a due one-shot fires once, writes one event and one wake, and leaves updated_at", () => {
		const { db } = freshBoard();
		const created = createCard(db, BOTS, "trace-dev", { title: "check", owner: "alfred" });
		const id = created.result.id;
		const updatedAt = created.result.updatedAt;
		arm(db, id, { at: DUE, note: "check prod" });
		const eventsBefore = count(db, "board_events");
		const wakesBefore = count(db, "board_wakes");

		const out = fireDueCardWakes(db, NOW, everyMinutes(10), "trace-dev");
		strictEqual(out.failed.length, 0);
		strictEqual(out.fired.length, 1);
		strictEqual(out.fired[0].cardId, id);
		strictEqual(out.fired[0].target, "alfred");
		strictEqual(out.fired[0].cron, null);
		strictEqual(out.fired[0].next, null);
		ok(out.fired[0].eventId);

		strictEqual(count(db, "board_events"), eventsBefore + 1);
		const ev = db.prepare("SELECT kind, actor, payload FROM board_events WHERE id = ?").get(out.fired[0].eventId);
		strictEqual(ev.kind, "scheduled_wake");
		strictEqual(ev.actor, "wayne-botd");
		deepStrictEqual(JSON.parse(ev.payload), { due: DUE, cron: null, note: "check prod" });
		strictEqual(count(db, "board_wakes"), wakesBefore + 1);
		const wake = db.prepare("SELECT target_bot, card_id, event_id FROM board_wakes WHERE event_id = ?").get(out.fired[0].eventId);
		strictEqual(wake.target_bot, "alfred");
		strictEqual(wake.card_id, id);
		strictEqual(wake.event_id, out.fired[0].eventId);
		deepStrictEqual(wakeCols(db, id), { wake_at: null, wake_cron: null, wake_note: null });
		strictEqual(db.prepare("SELECT updated_at FROM board_cards WHERE id = ?").get(id).updated_at, updatedAt);

		const again = fireDueCardWakes(db, NOW, everyMinutes(10), "trace-dev");
		deepStrictEqual(again, { fired: [], failed: [] });
		strictEqual(count(db, "board_events"), eventsBefore + 1);
		db.close();
	});

	await check("U13: done and dismissed cards with a due wake, trigger dropped, fire nothing", () => {
		const { db } = freshBoard();
		db.exec("DROP TRIGGER board_cards_wake_disarm");
		const done = createCard(db, BOTS, "alfred", { title: "done", status: "done", owner: "alfred" }).result.id;
		const dismissed = createCard(db, BOTS, "alfred", { title: "dismissed", status: "dismissed", owner: "alfred" }).result.id;
		arm(db, done, { at: DUE, note: "late" });
		arm(db, dismissed, { at: DUE, cron: "*/10 * * * *", note: "late" });
		const eventsBefore = count(db, "board_events");
		const wakesBefore = count(db, "board_wakes");

		const out = fireDueCardWakes(db, NOW, everyMinutes(10), "alfred");
		deepStrictEqual(out, { fired: [], failed: [] });
		strictEqual(count(db, "board_events"), eventsBefore);
		strictEqual(count(db, "board_wakes"), wakesBefore);
		deepStrictEqual(wakeCols(db, done), { wake_at: DUE, wake_cron: null, wake_note: "late" });
		db.close();
	});

	await check("U14: a row cleared or closed after the id scan and before its transaction writes no event", () => {
		const { db } = freshBoard();
		const a = createCard(db, BOTS, "alfred", { title: "A", owner: "alfred" }).result.id;
		const b = createCard(db, BOTS, "alfred", { title: "B", owner: "alfred" }).result.id;
		arm(db, a, { at: "2026-06-15T11:00:00.000Z", cron: "*/10 * * * *" });
		arm(db, b, { at: "2026-06-15T11:30:00.000Z" });

		let sawB = false;
		const clearing = (cron, after) => {
			const row = db.prepare("SELECT id, wake_at FROM board_cards WHERE id = ?").get(b);
			if (row && row.wake_at !== null) {
				db.prepare("UPDATE board_cards SET wake_at = NULL, wake_cron = NULL, wake_note = NULL WHERE id = ?").run(b);
				sawB = true;
			}
			return everyMinutes(10)(cron, after);
		};
		const cleared = fireDueCardWakes(db, NOW, clearing, "alfred");
		ok(sawB, "nextSlot ran inside A's transaction and saw B");
		strictEqual(cleared.failed.length, 0);
		strictEqual(cleared.fired.length, 1);
		strictEqual(cleared.fired[0].cardId, a);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ? AND kind = 'scheduled_wake'").get(b).n, 0);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ? AND kind = 'scheduled_wake'").get(a).n, 1);

		const a2 = createCard(db, BOTS, "alfred", { title: "A2", owner: "alfred" }).result.id;
		const b2 = createCard(db, BOTS, "alfred", { title: "B2", owner: "alfred" }).result.id;
		arm(db, a2, { at: "2026-06-15T11:00:00.000Z", cron: "*/10 * * * *" });
		arm(db, b2, { at: "2026-06-15T11:30:00.000Z", note: "close me" });
		const closing = (cron, after) => {
			db.prepare("UPDATE board_cards SET status = 'done' WHERE id = ?").run(b2);
			return everyMinutes(10)(cron, after);
		};
		const closed = fireDueCardWakes(db, NOW, closing, "alfred");
		strictEqual(closed.fired.filter((f) => f.cardId === b2).length, 0);
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ? AND kind = 'scheduled_wake'").get(b2).n, 0);
		ok(closed.fired.some((f) => f.cardId === a2));
		db.close();
	});

	await check("U15: an unowned due card wakes the fallback, or stays armed when fallback is null", () => {
		const { db } = freshBoard();
		const id = createCard(db, BOTS, "alfred", { title: "unowned" }).result.id;
		arm(db, id, { at: DUE, note: "who" });
		const hit = fireDueCardWakes(db, NOW, everyMinutes(10), "alfred");
		strictEqual(hit.failed.length, 0);
		strictEqual(hit.fired.length, 1);
		strictEqual(hit.fired[0].target, "alfred");
		const wake = db.prepare("SELECT target_bot FROM board_wakes WHERE event_id = ?").get(hit.fired[0].eventId);
		strictEqual(wake.target_bot, "alfred");
		deepStrictEqual(wakeCols(db, id), { wake_at: null, wake_cron: null, wake_note: null });

		const other = createCard(db, BOTS, "alfred", { title: "still unowned" }).result.id;
		arm(db, other, { at: DUE, cron: "*/10 * * * *", note: "stay" });
		const miss = fireDueCardWakes(db, NOW, everyMinutes(10), null);
		deepStrictEqual(miss.fired, []);
		deepStrictEqual(miss.failed, [{ cardId: other, message: "no enabled bot to wake" }]);
		deepStrictEqual(wakeCols(db, other), { wake_at: DUE, wake_cron: "*/10 * * * *", wake_note: "stay" });
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ? AND kind = 'scheduled_wake'").get(other).n, 0);
		db.close();
	});

	await check("U16: a cron due 24h ago fires once at now and advances; a second call at the same now fires nothing", () => {
		const { db } = freshBoard();
		const id = createCard(db, BOTS, "alfred", { title: "cron", owner: "alfred" }).result.id;
		const due = new Date(NOW.getTime() - 24 * 60 * 60 * 1000).toISOString();
		arm(db, id, { at: due, cron: "*/10 * * * *", note: "daily" });
		const out = fireDueCardWakes(db, NOW, everyMinutes(10), null);
		strictEqual(out.failed.length, 0);
		strictEqual(out.fired.length, 1);
		strictEqual(out.fired[0].cron, "*/10 * * * *");
		strictEqual(out.fired[0].next, new Date(NOW.getTime() + 10 * 60_000).toISOString());
		const ev = db.prepare("SELECT created_at, payload FROM board_events WHERE id = ?").get(out.fired[0].eventId);
		strictEqual(ev.created_at, NOW.toISOString());
		deepStrictEqual(JSON.parse(ev.payload), { due, cron: "*/10 * * * *", note: "daily" });
		const next = wakeCols(db, id).wake_at;
		ok(next > NOW.toISOString(), `${next} should be after now`);
		ok(next <= new Date(NOW.getTime() + 10 * 60_000).toISOString(), `${next} should be within 10 min`);
		strictEqual(wakeCols(db, id).wake_cron, "*/10 * * * *");
		strictEqual(wakeCols(db, id).wake_note, "daily");
		strictEqual(db.prepare("SELECT updated_at FROM board_cards WHERE id = ?").get(id).updated_at, db.prepare("SELECT created_at FROM board_cards WHERE id = ?").get(id).created_at);

		const again = fireDueCardWakes(db, NOW, everyMinutes(10), null);
		deepStrictEqual(again, { fired: [], failed: [] });
		strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ? AND kind = 'scheduled_wake'").get(id).n, 1);
		db.close();
	});

	await check("U22: a v4 file accepts the base column list and a base-style status write disarms", () => {
		const { db } = freshBoard();
		const id = createCard(db, BOTS, "alfred", { title: "v4", owner: "alfred" }).result.id;
		arm(db, id, { at: SLOT, cron: "0 9 * * *", note: "n" });
		const base =
			"id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key";
		const row = db.prepare(`SELECT ${base} FROM board_cards WHERE id = ?`).get(id);
		strictEqual(row.id, id);
		strictEqual(row.title, "v4");
		strictEqual(row.source_event_key, null);
		db.prepare("UPDATE board_cards SET status = 'done', updated_at = ? WHERE id = ?").run("2026-06-15T12:00:00.000Z", id);
		deepStrictEqual(wakeCols(db, id), { wake_at: null, wake_cron: null, wake_note: null });
		strictEqual(db.prepare("PRAGMA user_version").get().user_version >= 3, true);
		db.close();
	});

	await check("U29: a v3 file read through withRead returns null wakes; a v4 file returns the stored wake", () => {
		const v3 = join(tmp, "v3");
		buildV3(
			v3,
			`
			INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key)
			VALUES (1, 'v3 agent', 'working', 'alfred', '[]', '[]', '', 'alfred', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', 'work', 'n', NULL, 'agent:alfred:n', 'e1');
			`,
		);
		const lines = reconcileAutoCards(v3, { dryRun: true });
		ok(Array.isArray(lines));
		const v3card = withRead(v3, undefined, (db) => agentCardFor(db, "alfred", "n"));
		ok(v3card, "agentCardFor on v3");
		strictEqual(v3card.wakeAt, null);
		strictEqual(v3card.wakeCron, null);
		strictEqual(v3card.wakeNote, null);
		strictEqual(withRead(v3, -1, (db) => Number(db.prepare("PRAGMA user_version").get().user_version)), 3);

		const { root, db } = freshBoard();
		inImmediate(db, () =>
			upsertAutoCard(db, "alfred", {
				sourceKey: "agent:alfred:n",
				eventKey: "e1",
				title: "v4 agent",
				kind: "work",
				status: "working",
				owner: "alfred",
				agentName: "n",
			}),
		);
		const id = agentCardFor(db, "alfred", "n").id;
		updateCard(db, BOTS, "alfred", id, { wake: { set: { wakeAt: SLOT, wakeCron: "*/10 * * * *" }, note: "stored" } });
		db.close();
		reconcileAutoCards(root, { dryRun: true });
		const v4card = withRead(root, undefined, (db) => agentCardFor(db, "alfred", "n"));
		strictEqual(v4card.wakeAt, SLOT);
		strictEqual(v4card.wakeCron, "*/10 * * * *");
		strictEqual(v4card.wakeNote, "stored");
	});

	await check("create with a set stores the wake and clear on create is a no-op", () => {
		const { db } = freshBoard();
		const set = createCard(db, BOTS, "alfred", {
			title: "armed",
			owner: "alfred",
			wake: { set: { wakeAt: SLOT, wakeCron: null }, note: "  hello  " },
		});
		strictEqual(set.result.wakeAt, SLOT);
		strictEqual(set.result.wakeCron, null);
		strictEqual(set.result.wakeNote, "hello");
		strictEqual(set.eventId, null);
		const cleared = createCard(db, BOTS, "alfred", { title: "plain", wake: { clear: true } });
		deepStrictEqual(wakeCols(db, cleared.result.id), { wake_at: null, wake_cron: null, wake_note: null });
		const spaced = createCard(db, BOTS, "alfred", {
			title: "blank note",
			wake: { set: { wakeAt: SLOT, wakeCron: "0 9 * * *" }, note: "   " },
		});
		strictEqual(spaced.result.wakeNote, null);
		strictEqual(spaced.result.wakeCron, "0 9 * * *");
		db.close();
	});

	await check("a throw inside one card's transaction is reported and the other card still fires", () => {
		const { db } = freshBoard();
		const bad = createCard(db, BOTS, "alfred", { title: "bad", owner: "alfred" }).result.id;
		const good = createCard(db, BOTS, "alfred", { title: "good", owner: "alfred" }).result.id;
		arm(db, bad, { at: "2026-06-15T10:00:00.000Z", cron: "bad" });
		arm(db, good, { at: "2026-06-15T11:00:00.000Z" });
		const out = fireDueCardWakes(db, NOW, (cron) => {
			if (cron === "bad") throw new Error("cron never matches");
			return new Date(NOW.getTime() + 60_000);
		}, null);
		strictEqual(out.fired.length, 1);
		strictEqual(out.fired[0].cardId, good);
		deepStrictEqual(out.failed, [{ cardId: bad, message: "cron never matches" }]);
		deepStrictEqual(wakeCols(db, bad), { wake_at: "2026-06-15T10:00:00.000Z", wake_cron: "bad", wake_note: null });
		deepStrictEqual(wakeCols(db, good), { wake_at: null, wake_cron: null, wake_note: null });
		db.close();
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
