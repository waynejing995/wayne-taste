/**
 * U24 (I8): fast-check property test over the scheduled wake state machine on real SQLite.
 *
 *   WAYNE_BOTS_DIR=$(mktemp -d) node tests/board-wake.prop.test.mjs
 */
process.env.TZ = "Asia/Shanghai";

import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-wake-prop-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;
delete process.env.WAYNE_INBOX_DIR;
delete process.env.WAYNE_BOT_PEERS_DIR;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { BoardError, openBoard, createCard, updateCard, fireDueCardWakes, pendingWakes, showCard } = await jiti.import("../state/board.ts");
const { resolveWake, nextCronSlot } = await jiti.import("../board/wake-time.ts");
const { drainWakes, wakeIdsInBranch } = await jiti.import("../board/wake.ts");

const BOTS = new Set(["alfred", "trace-dev"]);
const CRONS = ["*/5 * * * *", "0 9 * * *", "30 */2 * * *"];
const SEED = Number(process.env.PROP_SEED ?? 20261215);
const NUM_RUNS = Math.max(200, Number(process.env.PROP_RUNS ?? 250));
const START_AT = Date.UTC(2026, 11, 15, 12, 0, 0); // 2026-12-15 20:00:00 Asia/Shanghai

const opArb = fc.oneof(
	fc.record({
		t: fc.constant("setOneShot"),
		offsetMin: fc.integer({ min: 1, max: 180 }),
		note: fc.option(fc.constantFrom("check", "follow up", "   "), { nil: undefined }),
	}),
	fc.record({
		t: fc.constant("setCron"),
		cron: fc.constantFrom(...CRONS),
		note: fc.option(fc.constantFrom("daily", "poll", ""), { nil: undefined }),
	}),
	fc.record({ t: fc.constant("clear") }),
	fc.record({ t: fc.constant("close"), status: fc.constantFrom("done", "dismissed") }),
	fc.record({ t: fc.constant("reopen") }),
	fc.record({
		t: fc.constant("tick"),
		advanceMs: fc.oneof(
			fc.integer({ min: 0, max: 90 }).map((m) => m * 60_000),
			fc.integer({ min: 1, max: 3 }).map((d) => d * 86_400_000),
		),
	}),
	fc.record({ t: fc.constant("drain"), persist: fc.boolean() }),
	fc.record({ t: fc.constant("restart") }),
	fc.record({ t: fc.constant("reopenDb") }),
);

function countScheduled(db, cardId) {
	return db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ? AND kind = 'scheduled_wake'").get(cardId).n;
}

function assertInvariants(db, cardId, ref, branchEntries, wasClosed, scheduledBefore) {
	const row = db.prepare("SELECT status, wake_at, wake_cron, wake_note FROM board_cards WHERE id = ?").get(cardId);
	strictEqual(row.status, ref.status);
	strictEqual(row.wake_at, ref.wakeAt);
	strictEqual(row.wake_cron, ref.wakeCron);
	strictEqual(row.wake_note, ref.wakeNote);
	if (row.status === "done" || row.status === "dismissed") {
		strictEqual(row.wake_at, null);
		strictEqual(row.wake_cron, null);
		strictEqual(row.wake_note, null);
	}

	const shown = showCard(db, cardId).card;
	strictEqual(shown.wakeAt, ref.wakeAt);
	strictEqual(shown.wakeCron, ref.wakeCron);
	strictEqual(shown.wakeNote, ref.wakeNote);

	const scheduledNow = countScheduled(db, cardId);
	strictEqual(scheduledNow, ref.scheduledWakeCount);
	if (wasClosed) {
		strictEqual(scheduledNow, scheduledBefore, "scheduled_wake event written while closed");
	}
	if (ref.mode === "oneshot") {
		ok(ref.oneShotFiredInSet <= 1, `one-shot fired ${ref.oneShotFiredInSet} times`);
		ok(scheduledNow - ref.scheduledAtSet <= 1, "one-shot wrote more than one scheduled_wake event");
	}

	let persistedTotal = 0;
	for (const entry of branchEntries) persistedTotal += entry.details.wakeIds.length;
	const uniquePersisted = wakeIdsInBranch(branchEntries);
	strictEqual(persistedTotal, uniquePersisted.size, "wakeId repeated in persisted branch");

	const eventCount = db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ?").get(cardId).n;
	const wakeCount = db.prepare("SELECT COUNT(*) AS n FROM board_wakes WHERE card_id = ?").get(cardId).n;
	strictEqual(eventCount, wakeCount);
	strictEqual(eventCount, ref.eventCount);
	strictEqual(wakeCount, ref.wakeCount);
}

function runDrain(db, branchEntries, sent, persist, ref, cardId) {
	const seenFn = () => wakeIdsInBranch(branchEntries);
	const findWake = db.prepare(
		"SELECT w.id AS wakeId, w.card_id AS cardId, e.kind, c.status FROM board_wakes w JOIN board_events e ON e.id = w.event_id JOIN board_cards c ON c.id = w.card_id WHERE w.id = ?",
	);
	return drainWakes(
		db,
		"alfred",
		(msg, options) => {
			strictEqual(msg.customType, "board-wake");
			strictEqual(options.triggerTurn, true);
			for (const wakeId of msg.details.wakeIds) {
				const w = findWake.get(wakeId);
				ok(w !== undefined, `missing wake row ${wakeId}`);
				if (w.kind === "scheduled_wake") {
					strictEqual(w.cardId, cardId);
					ok(ref.status !== "done" && ref.status !== "dismissed", `scheduled_wake ${wakeId} drained while ref.status is ${ref.status}`);
					ok(w.status !== "done" && w.status !== "dismissed", `scheduled_wake ${wakeId} drained while db status is ${w.status}`);
					ok(w.wakeId > ref.lastCloseWakeId, `scheduled_wake ${wakeId} created at/before last close ${ref.lastCloseWakeId}`);
				}
			}
			if (persist) {
				branchEntries.push({ type: "custom_message", customType: msg.customType, details: msg.details });
				for (const eventId of msg.details.eventIds) ref.unpersistedScheduledEvents.delete(eventId);
			}
		},
		sent,
		seenFn,
	);
}

let seq = 0;
const startedAt = Date.now();
try {
	try {
		fc.assert(
			fc.property(fc.array(opArb, { minLength: 5, maxLength: 40 }), (ops) => {
				const root = join(tmp, `r${seq++}`);
				let db = openBoard({ root, busyTimeoutMs: 5000, create: true });
				try {
					const cardId = createCard(db, BOTS, "trace-dev", { title: "wake prop", owner: "alfred" }).result.id;
					let now = new Date(START_AT);
					let sent = new Set();
					const branchEntries = [];
					const ref = {
						status: "open",
						wakeAt: null,
						wakeCron: null,
						wakeNote: null,
						eventCount: 1,
						wakeCount: 1,
						scheduledWakeCount: 0,
						mode: null,
						oneShotFiredInSet: 0,
						scheduledAtSet: 0,
						lastCloseWakeId: 0,
						unpersistedScheduledEvents: new Set(),
						settledWithoutSend: 0,
					};

					assertInvariants(db, cardId, ref, branchEntries, false, 0);

					for (const op of ops) {
						const wasClosed = ref.status === "done" || ref.status === "dismissed";
						const scheduledBefore = countScheduled(db, cardId);

						if (op.t === "setOneShot") {
							const resolved = resolveWake({ at: `+${op.offsetMin}m` }, now);
							const expectedNote = op.note !== undefined && op.note.trim() !== "" ? op.note.trim() : null;
							if (wasClosed) {
								throws(
									() => updateCard(db, BOTS, "trace-dev", cardId, { wake: { set: resolved, note: op.note } }),
									(e) => e instanceof BoardError,
								);
							} else {
								const out = updateCard(db, BOTS, "trace-dev", cardId, { wake: { set: resolved, note: op.note } });
								strictEqual(out.eventId, null);
								ref.wakeAt = resolved.wakeAt;
								ref.wakeCron = null;
								ref.wakeNote = expectedNote;
								ref.mode = "oneshot";
								ref.oneShotFiredInSet = 0;
								ref.scheduledAtSet = ref.scheduledWakeCount;
							}
						} else if (op.t === "setCron") {
							const resolved = resolveWake({ cron: op.cron }, now);
							const expectedNote = op.note !== undefined && op.note.trim() !== "" ? op.note.trim() : null;
							if (wasClosed) {
								throws(
									() => updateCard(db, BOTS, "trace-dev", cardId, { wake: { set: resolved, note: op.note } }),
									(e) => e instanceof BoardError,
								);
							} else {
								const out = updateCard(db, BOTS, "trace-dev", cardId, { wake: { set: resolved, note: op.note } });
								strictEqual(out.eventId, null);
								ref.wakeAt = resolved.wakeAt;
								ref.wakeCron = op.cron;
								ref.wakeNote = expectedNote;
								ref.mode = "cron";
								ref.oneShotFiredInSet = 0;
								ref.scheduledAtSet = ref.scheduledWakeCount;
							}
						} else if (op.t === "clear") {
							const out = updateCard(db, BOTS, "trace-dev", cardId, { wake: { clear: true } });
							strictEqual(out.eventId, null);
							ref.wakeAt = null;
							ref.wakeCron = null;
							ref.wakeNote = null;
							ref.mode = null;
						} else if (op.t === "close") {
							const out = updateCard(db, BOTS, "trace-dev", cardId, { status: op.status });
							if (op.status !== ref.status) {
								ok(out.eventId !== null);
								ref.status = op.status;
								ref.wakeAt = null;
								ref.wakeCron = null;
								ref.wakeNote = null;
								ref.mode = null;
								ref.eventCount += 1;
								ref.wakeCount += 1;
								if (!wasClosed) {
									ref.settledWithoutSend += ref.unpersistedScheduledEvents.size;
									ref.unpersistedScheduledEvents.clear();
								}
								ref.lastCloseWakeId = db.prepare("SELECT COALESCE(MAX(id), 0) AS m FROM board_wakes WHERE card_id = ?").get(cardId).m;
							} else {
								strictEqual(out.eventId, null);
							}
						} else if (op.t === "reopen") {
							const out = updateCard(db, BOTS, "trace-dev", cardId, { status: "open" });
							if (ref.status !== "open") {
								ok(out.eventId !== null);
								ref.status = "open";
								ref.eventCount += 1;
								ref.wakeCount += 1;
							} else {
								strictEqual(out.eventId, null);
							}
						} else if (op.t === "tick") {
							now = new Date(now.getTime() + op.advanceMs);
							const due = now.toISOString();
							const out = fireDueCardWakes(db, now, nextCronSlot, "alfred");
							deepStrictEqual(out.failed, []);
							if (!wasClosed && ref.wakeAt !== null && ref.wakeAt <= due) {
								strictEqual(out.fired.length, 1);
								const fired = out.fired[0];
								strictEqual(fired.cardId, cardId);
								strictEqual(fired.target, "alfred");
								strictEqual(fired.cron, ref.wakeCron);
								ref.eventCount += 1;
								ref.wakeCount += 1;
								ref.scheduledWakeCount += 1;
								ref.unpersistedScheduledEvents.add(fired.eventId);
								if (ref.wakeCron === null) {
									strictEqual(fired.next, null);
									ref.oneShotFiredInSet += 1;
									ref.wakeAt = null;
									ref.wakeCron = null;
									ref.wakeNote = null;
								} else {
									const next = nextCronSlot(ref.wakeCron, now).toISOString();
									ok(next > due, `cron next ${next} should be > tick ${due}`);
									strictEqual(fired.next, next);
									ref.wakeAt = next;
									const afterRow = db.prepare("SELECT wake_at FROM board_cards WHERE id = ?").get(cardId);
									ok(afterRow.wake_at > due, `stored wake_at ${afterRow.wake_at} should be > tick ${due}`);
								}
							} else {
								strictEqual(out.fired.length, 0);
							}
						} else if (op.t === "drain") {
							runDrain(db, branchEntries, sent, op.persist, ref, cardId);
						} else if (op.t === "restart") {
							sent = new Set();
						} else if (op.t === "reopenDb") {
							db.close();
							db = openBoard({ root, busyTimeoutMs: 5000, create: true });
						}

						assertInvariants(db, cardId, ref, branchEntries, wasClosed, scheduledBefore);
					}

					// Final recovery drain: restarting and draining twice persists and acknowledges every non-settled wake once.
					sent = new Set();
					runDrain(db, branchEntries, sent, true, ref, cardId);
					runDrain(db, branchEntries, sent, true, ref, cardId);
					strictEqual(pendingWakes(db, "alfred").length, 0);
					strictEqual(wakeIdsInBranch(branchEntries).size, ref.wakeCount - ref.settledWithoutSend);
					assertInvariants(db, cardId, ref, branchEntries, ref.status === "done" || ref.status === "dismissed", countScheduled(db, cardId));
				} finally {
					db?.close();
					rmSync(root, { recursive: true, force: true });
				}
			}),
			{ numRuns: NUM_RUNS, seed: SEED },
		);
	} catch (e) {
		console.error(`fast-check failed; seed ${SEED}, run ${seq}`);
		throw e;
	}
	console.log(`PASS U24: board wake property (${NUM_RUNS} runs, seed ${SEED}) in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
