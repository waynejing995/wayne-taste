/**
 * U10 (I1): fast-check property test over random upsert, close, dismiss, and manual update streams.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto.prop.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-auto-prop-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const {
	openBoard,
	createCard,
	updateCard,
	upsertAutoCard,
	closeAutoCard,
} = await jiti.import("../state/board.ts");

const BOTS = new Set(["alfred", "trace-dev", "engai"]);
const KEYS = ["k1", "k2", "k3"];
const EVENTS = ["e1", "e2", "e3", "clear"];
const KINDS = ["work", "decision", "alert", "review", "routine"];
const LIVE_STATUSES = ["open", "working", "waiting"];

const opArb = fc.oneof(
	fc.record({
		type: fc.constant("upsert"),
		key: fc.constantFrom(...KEYS),
		eventKey: fc.constantFrom(...EVENTS),
		kind: fc.constantFrom(...KINDS),
		status: fc.constantFrom(...LIVE_STATUSES),
		refresh: fc.boolean(),
		summary: fc.constantFrom("s1", "s2"),
	}),
	fc.record({
		type: fc.constant("close"),
		key: fc.constantFrom(...KEYS),
		eventKey: fc.option(fc.constantFrom(...EVENTS), { nil: undefined }),
	}),
	fc.record({
		type: fc.constant("dismiss"),
		key: fc.constantFrom(...KEYS),
	}),
	fc.record({
		type: fc.constant("manual"),
		key: fc.constantFrom(...KEYS),
		owner: fc.constantFrom("alfred", "engai"),
		status: fc.constantFrom("open", "working", "waiting", "done"),
	}),
);

function snapshotRows(db) {
	return db
		.prepare("SELECT id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key FROM board_cards ORDER BY id")
		.all()
		.map((r) => ({ ...r }));
}

function snapshotEvents(db) {
	return db
		.prepare("SELECT id, card_id, kind, actor, comment_id, payload, created_at FROM board_events ORDER BY id")
		.all()
		.map((r) => ({ ...r }));
}

function snapshotWakes(db) {
	return db
		.prepare("SELECT id, event_id, target_bot, card_id, created_at, delivered_at FROM board_wakes ORDER BY id")
		.all()
		.map((r) => ({ ...r }));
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

let seq = 0;
try {
	await check("U10: auto-card invariants hold across random operation streams (60 runs)", () => {
		fc.assert(
			fc.property(fc.array(opArb, { minLength: 5, maxLength: 35 }), (ops) => {
				const root = join(tmp, `r${seq++}`);
				const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
				try {
					createCard(db, BOTS, "alfred", { title: "manual 1", owner: "alfred" });
					createCard(db, BOTS, "trace-dev", { title: "manual 2", owner: "engai", status: "waiting" });

					let prevCount = snapshotRows(db).length;
					let step = 0;

					for (const op of ops) {
						const at = `2026-01-01T00:00:${String(step++).padStart(2, "0")}.000Z`;
						const before = snapshotRows(db);
						const manualBefore = before.filter((r) => r.source_key === null);
						const targetBefore = before.find((r) => r.source_key === op.key);

						if (op.type === "upsert") {
							const spec = {
								sourceKey: op.key,
								eventKey: op.eventKey,
								title: `Card ${op.key}`,
								kind: op.kind,
								status: op.status,
								owner: "alfred",
								summary: op.summary,
								refresh: op.refresh,
							};
							const res = upsertAutoCard(db, "alfred", spec, at);
							const after = snapshotRows(db);
							const afterEvents = snapshotEvents(db);
							const afterWakes = snapshotWakes(db);

							// Same-event upsert never changes a terminal card.
							if (targetBefore && (targetBefore.status === "done" || targetBefore.status === "dismissed") && targetBefore.source_event_key === op.eventKey) {
								strictEqual(res.outcome, "ignored");
								deepStrictEqual(after, before);
							}

							// Double application is idempotent.
							const res2 = upsertAutoCard(db, "alfred", spec, at);
							ok(res2.outcome === "kept" || res2.outcome === "ignored", `unexpected second outcome ${res2.outcome}`);
							deepStrictEqual(snapshotRows(db), after);
							deepStrictEqual(snapshotEvents(db), afterEvents);
							deepStrictEqual(snapshotWakes(db), afterWakes);
						} else if (op.type === "close") {
							const closed = closeAutoCard(db, "alfred", op.key, at, op.eventKey);
							const after = snapshotRows(db);
							const afterEvents = snapshotEvents(db);
							const afterWakes = snapshotWakes(db);

							if (
								targetBefore &&
								(targetBefore.status === "done" || targetBefore.status === "dismissed") &&
								(op.eventKey === undefined || op.eventKey === targetBefore.source_event_key)
							) {
								strictEqual(closed, false);
								deepStrictEqual(after, before);
							}

							// Double application is idempotent.
							strictEqual(closeAutoCard(db, "alfred", op.key, at, op.eventKey), false);
							deepStrictEqual(snapshotRows(db), after);
							deepStrictEqual(snapshotEvents(db), afterEvents);
							deepStrictEqual(snapshotWakes(db), afterWakes);
						} else if (op.type === "dismiss") {
							if (targetBefore) updateCard(db, BOTS, "trace-dev", targetBefore.id, { status: "dismissed" });
						} else if (op.type === "manual") {
							if (targetBefore) updateCard(db, BOTS, "trace-dev", targetBefore.id, { owner: op.owner, status: op.status });
						}

						const afterAll = snapshotRows(db);
						// Count never decreases.
						ok(afterAll.length >= prevCount, `count shrank from ${prevCount} to ${afterAll.length}`);
						prevCount = afterAll.length;

						// <= 1 row per key.
						const counts = new Map();
						for (const row of afterAll) {
							if (row.source_key !== null) counts.set(row.source_key, (counts.get(row.source_key) ?? 0) + 1);
						}
						for (const [k, n] of counts) strictEqual(n, 1, `duplicate key ${k}: ${n}`);

						// NULL-key rows untouched.
						deepStrictEqual(afterAll.filter((r) => r.source_key === null), manualBefore);
					}
				} finally {
					db.close();
				}
			}),
			{ numRuns: 60 },
		);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
