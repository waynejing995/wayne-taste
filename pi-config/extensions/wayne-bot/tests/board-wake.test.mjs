/**
 * U13-U18, U23, U29: HomeBinding's wake drain. A bound home holds its doorbell and drains its board wakes on
 * bind, ring, turn end and tick, only when idle and not compacting. Real abstract sockets (`unshare -rn`), the
 * board file under $WAYNE_BOTS_DIR, and a fake session whose `send` is recorded.
 *
 *   unshare -rn node tests/board-wake.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as net from "node:net";
import { spawnSync } from "node:child_process";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
/** Run the real `bin/board` against this test's bots root; returns its stdout, failing loud on a non-zero exit. */
function board(...args) {
	const r = spawnSync(join(PKG, "bin", "board"), args, { encoding: "utf8", env: process.env });
	if (r.status !== 0) throw new Error(`bin/board ${args.join(" ")} exited ${r.status}: ${r.stderr}`);
	return r.stdout;
}
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-wake-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });
globalThis.fetch = async (url) => {
	throw new Error(`a test reached the network: ${url}`);
};

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { configureHome, syncHome, homeBot, homeError, refresh, onAgentEnd, releaseHome, setCompacting } = await jiti.import("../bots/home.ts");
const { settleBoardAuto } = await jiti.import("../bots/board-auto-child.ts");
const { createBot, findBot, leaseIds } = await jiti.import("../bots/registry.ts");
const { ringBell, listenBell } = await jiti.import("../board/bell.ts");
const { drainWakes, renderWake, wakeIdsInBranch } = await jiti.import("../board/wake.ts");
const { localStamp } = await jiti.import("../board/wake-time.ts");
const { openBoard, createCard, updateCard, addComment, pendingWakes, fireDueCardWakes } = await jiti.import("../state/board.ts");
const { listOwners } = await jiti.import("pi-ext-m365/lease");

const BOTS = new Set(["alfred", "trace-dev"]);
const root = process.env.WAYNE_BOTS_DIR;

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 6000) => {
	const deadline = Date.now() + ms;
	while (!(await pred())) {
		if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms`);
		await sleep(25);
	}
};

/**
 * A fake main session in `cwd`: an idle flag, a settable id, and a branch the test controls. By default a sent
 * `custom_message` is appended to the branch at once. With `appends: false` it is only captured in `ctx.fake.captured`,
 * as a late persistence would leave it; the test appends it to the branch explicitly.
 */
function makeCtx({ cwd, id, idle = true, branch = [], appends = true }) {
	const fake = { branch, appends, captured: [] };
	fakeSession = fake;
	let sessionId = id;
	const ctx = {
		agent: { kind: "main" },
		cwd,
		fake,
		sessionManager: {
			getSessionId: () => sessionId,
			getCwd: () => ctx.cwd,
			getBranch: () => branch,
		},
		isIdle: () => idle,
		appendEntry: () => {},
		ui: { notify: () => {} },
		hasUI: true,
	};
	return ctx;
}

// The send log: `configureHome` is process-wide, so every home send in this file lands here. Each successful send
// reaches the branch of the latest `makeCtx` (or is captured, see `makeCtx`).
let sent = [];
let failNextSend = false;
let fakeSession;
configureHome({
	send: (message, options) => {
		if (failNextSend) {
			failNextSend = false;
			throw new Error("send exploded");
		}
		sent.push({ message, options });
		const entry = { type: "custom_message", customType: message.customType, details: message.details };
		if (fakeSession.appends) fakeSession.branch.push(entry);
		else fakeSession.captured.push(entry);
	},
	status: () => {},
});

/** Stop any binding, drop the board file, and clear the send log: each check starts with no home, no rows, no sends. */
function reset() {
	releaseHome();
	for (const suffix of ["", "-wal", "-shm"]) rmSync(join(root, "wayne-bot.sqlite" + suffix), { force: true });
	sent = [];
	failNextSend = false;
}

/** The writer handle the CLI uses: `openBoard` with create, under the bots root every home reads. */
function writer() {
	const db = openBoard({ busyTimeoutMs: 5000, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	return db;
}

/** One card owned by alfred and created by trace-dev; returns its id. */
function seedCard(db, title) {
	return createCard(db, BOTS, "trace-dev", { title, owner: "alfred" }).result.id;
}

const ownerOf = async (chatId) => (await listOwners()).find((o) => o.chatId === chatId);

createBot("alfred", { name: "Alfred" });
createBot("trace-dev", { name: "Trace Dev" });
const alfred = findBot("alfred");
const alfredHome = leaseIds(alfred).home;
const alfredFolder = join(root, "alfred");

try {
	await check("U13: three pending wakes drain into one board-wake message with all ids; the next tick sends nothing", async () => {
		reset();
		const db = writer();
		try {
			const id = seedCard(db, "Fix CI flake");
			updateCard(db, BOTS, "trace-dev", id, { status: "waiting" });
			addComment(db, BOTS, "trace-dev", id, "x".repeat(4000));
			const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
			strictEqual(ids.length, 3);

			const ctx = makeCtx({ cwd: alfredFolder, id: "u13" });
			await syncHome(ctx);
			strictEqual(homeBot()?.slug, "alfred", "alfred's home is bound");
			await until(() => sent.length === 1);
			strictEqual(sent.length, 1);
			const [{ message, options }] = sent;
			strictEqual(message.customType, "board-wake");
			strictEqual(options.triggerTurn, true);
			deepStrictEqual(message.details.wakeIds, ids);
			strictEqual(message.details.eventIds.length, 3);
			strictEqual(pendingWakes(db, "alfred").length, 3, "sent but not delivered until the branch holds the message");

			await refresh(ctx);
			strictEqual(sent.length, 1, "the next tick sends zero messages");
			strictEqual(pendingWakes(db, "alfred").length, 0, "all three rows delivered once the branch holds the message");
		} finally {
			db.close();
			releaseHome();
		}
	});

	await check("U14: busy answers busy, compacting answers compacting, rows stay pending; idle and onAgentEnd deliver once", async () => {
		reset();
		const db = writer();
		try {
			seedCard(db, "Gate");
			const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
			strictEqual(ids.length, 1);

			let idle = false;
			const ctx = makeCtx({ cwd: alfredFolder, id: "u14" });
			ctx.isIdle = () => idle;
			await syncHome(ctx);
			strictEqual(homeBot()?.slug, "alfred");

			const busy = await ringBell("alfred", root);
			strictEqual(busy.kind, "answered", JSON.stringify(busy));
			strictEqual(busy.reply.state, "busy");
			strictEqual(sent.length, 0, "no send while busy");
			strictEqual(pendingWakes(db, "alfred").length, 1, "rows pending while busy");

			setCompacting(true);
			const compacting = await ringBell("alfred", root);
			strictEqual(compacting.reply.state, "compacting");
			strictEqual(sent.length, 0, "no send while compacting");
			setCompacting(false);

			idle = true;
			onAgentEnd({ messages: [] }, ctx);
			await until(() => sent.length === 1);
			strictEqual(sent.length, 1);
			deepStrictEqual(sent[0].message.details.wakeIds, ids);
			strictEqual(pendingWakes(db, "alfred").length, 1, "sent, not yet delivered");

			onAgentEnd({ messages: [] }, ctx);
			await until(() => pendingWakes(db, "alfred").length === 0);
			strictEqual(sent.length, 1, "the next turn end marks the persisted message delivered and sends nothing");
		} finally {
			db.close();
			releaseHome();
		}
	});

	await check("U15: wakes committed through bin/board while alfred is unbound, plus a row whose writer died before ringing, all drain on bind", async () => {
		reset();
		// alfred is unbound: bin/board commits and reports the doorbell as offline, and the wakes wait in the outbox
		const first = board("create", "Offline one", "--owner", "alfred", "--author", "trace-dev");
		ok(first.includes("wake alfred: queued (offline)"), first);
		const second = board("create", "Offline two", "--owner", "alfred", "--author", "trace-dev");
		ok(second.includes("wake alfred: queued (offline)"), second);
		// a row whose writer committed and died before ringing: the store writes it, no bin/board ring follows
		const db = writer();
		try {
			createCard(db, BOTS, "trace-dev", { title: "Silent writer", owner: "alfred" });
			const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
			strictEqual(ids.length, 3, "three wakes pending, none sent");

			const ctx = makeCtx({ cwd: alfredFolder, id: "u15" });
			await syncHome(ctx);
			await until(() => sent.length === 1);
			strictEqual(sent.length, 1, "one send on bind");
			deepStrictEqual([...sent[0].message.details.wakeIds].sort((a, b) => a - b), [...ids].sort((a, b) => a - b));
			strictEqual(sent[0].message.details.eventIds.length, 3, "all three event ids in the one message");

			await refresh(ctx);
			strictEqual(sent.length, 1, "a following tick sends zero");
		} finally {
			db.close();
			releaseHome();
		}
	});

	await check("U16: a failing send leaves rows pending and homeError names it; the next tick delivers once and clears the error", async () => {
		reset();
		const db = writer();
		try {
			seedCard(db, "Send fails");
			strictEqual(pendingWakes(db, "alfred").length, 1);

			failNextSend = true;
			const ctx = makeCtx({ cwd: alfredFolder, id: "u16" });
			await syncHome(ctx);
			ok(homeError()?.includes("send exploded"), `homeError: ${homeError()}`);
			strictEqual(pendingWakes(db, "alfred").length, 1, "rows stay pending after a failing send");
			strictEqual(sent.length, 0);

			await refresh(ctx);
			strictEqual(sent.length, 1, "the next tick sends once");
			strictEqual(homeError(), undefined, "the board error is gone");
			strictEqual(pendingWakes(db, "alfred").length, 1, "sent, awaiting the branch");

			await refresh(ctx);
			strictEqual(sent.length, 1, "the following tick sends nothing more");
			strictEqual(pendingWakes(db, "alfred").length, 0, "rows delivered once the branch holds the message");
		} finally {
			db.close();
			releaseHome();
		}
	});

	await check("U17: a board locked during the acknowledging drain keeps rows pending with the busy error; releasing the lock and a tick deliver with no second send", async () => {
		reset();
		const db = writer();
		const locker = openBoard({ busyTimeoutMs: 100, create: false });
		try {
			seedCard(db, "Locked");
			strictEqual(pendingWakes(db, "alfred").length, 1);

			const ctx = makeCtx({ cwd: alfredFolder, id: "u17" });
			await syncHome(ctx);
			strictEqual(sent.length, 1, "the bind sends once; the branch now holds the message");
			strictEqual(pendingWakes(db, "alfred").length, 1, "sent, not yet acknowledged");

			locker.exec("BEGIN IMMEDIATE");
			await refresh(ctx);
			// the acknowledging drain's mark is the write that the lock refuses
			ok(/locked|busy/i.test(homeError() ?? ""), `homeError: ${homeError()}`);
			strictEqual(sent.length, 1, "no second send while the board is locked");
			strictEqual(pendingWakes(db, "alfred").length, 1, "rows still pending: the mark was refused");

			locker.exec("ROLLBACK");
			await refresh(ctx);
			strictEqual(homeError(), undefined, "the busy error is gone");
			strictEqual(pendingWakes(db, "alfred").length, 0, "rows delivered once the lock is released");
			strictEqual(sent.length, 1, "zero further sends");
		} finally {
			locker.close();
			db.close();
			releaseHome();
		}
	});

	await check("U18: a fresh binding whose session branch already holds the pending wake ids sends nothing and marks them delivered", async () => {
		reset();
		const db = writer();
		try {
			seedCard(db, "Restart");
			const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
			strictEqual(ids.length, 1);

			const branch = [{ type: "custom_message", customType: "board-wake", details: { wakeIds: ids } }];
			const ctx = makeCtx({ cwd: alfredFolder, id: "u18", branch });
			await syncHome(ctx);
			await refresh(ctx);
			strictEqual(sent.length, 0, "zero sends: the branch already holds these wakes");
			strictEqual(pendingWakes(db, "alfred").length, 0, "rows delivered");
		} finally {
			db.close();
			releaseHome();
		}
	});

	await check("U23: syncHome binds alfred and a ring is answered; releaseHome makes the bell offline and frees the lease", async () => {
		reset();
		const ctx = makeCtx({ cwd: alfredFolder, id: "u23" });
		await syncHome(ctx);
		strictEqual(homeBot()?.slug, "alfred");
		const answered = await ringBell("alfred", root);
		strictEqual(answered.kind, "answered", JSON.stringify(answered));
		releaseHome();
		const after = await ringBell("alfred", root);
		strictEqual(after.kind, "offline", JSON.stringify(after));
		strictEqual(await ownerOf(alfredHome), undefined, "home lease released");
	});

	await check("U23b: a bell bind that hits EADDRINUSE keeps the error visible after the bind's drain, and the home still binds", async () => {
		reset();
		// another process-equivalent holds alfred's doorbell name: the home's own listen must fail
		const holder = await listenBell("alfred", () => ({ state: "idle-empty", delivered: [] }), root);
		try {
			const db = writer();
			try {
				seedCard(db, "Bell clash");
				const ctx = makeCtx({ cwd: alfredFolder, id: "u23b" });
				const res = await syncHome(ctx);
				strictEqual(res.bound?.slug, "alfred", "the home still binds with the bell held");
				ok(homeError()?.includes("already in use"), `homeError: ${homeError()}`);
				// the bind's own drain runs after the failed listen: it must not clear the bell error
				strictEqual(sent.length, 1, "the bind's drain sent");
				await refresh(ctx);
				strictEqual(pendingWakes(db, "alfred").length, 0, "the drain still delivered");
				ok(homeError()?.includes("already in use"), `bell error survived the drain: ${homeError()}`);
			} finally {
				db.close();
				releaseHome();
			}
		} finally {
			holder.close();
		}
	});

	await check("U29: releaseHome during a pending bind leaves no binding and no bell; a new syncHome binds without EADDRINUSE", async () => {
		reset();
		// Hold the bell pending: the real listen runs 50 ms late, so releaseHome lands while listenBell is in flight.
		const realListen = net.Server.prototype.listen;
		net.Server.prototype.listen = function deferredListen(...args) {
			setTimeout(() => realListen.apply(this, args), 50);
			return this;
		};
		let pending;
		try {
			pending = syncHome(makeCtx({ cwd: alfredFolder, id: "u29" }));
			await until(async () => (await ownerOf(alfredHome)) !== undefined);
			releaseHome();
			deepStrictEqual(await pending, { none: true }, "the released bind returns none");
		} finally {
			net.Server.prototype.listen = realListen;
		}
		strictEqual(homeBot(), undefined, "no binding after release");
		const offline = await ringBell("alfred", root);
		strictEqual(offline.kind, "offline", JSON.stringify(offline));
		strictEqual(await ownerOf(alfredHome), undefined, "the released bind gave its lease back");

		const res = await syncHome(makeCtx({ cwd: alfredFolder, id: "u29b" }));
		strictEqual(res.bound?.slug, "alfred", JSON.stringify(res));
		const reply = await ringBell("alfred", root);
		strictEqual(reply.kind, "answered", JSON.stringify(reply));
		ok(!homeError()?.includes("already in use"), homeError());
		releaseHome();
	});

	await check("U31: a send the session never appends is re-sent once by the next binding; the late append then delivers on a tick with no further send", async () => {
		reset();
		const db = writer();
		try {
			seedCard(db, "Crash window");
			const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
			strictEqual(ids.length, 1);

			const first = makeCtx({ cwd: alfredFolder, id: "u31a", appends: false });
			await syncHome(first);
			strictEqual(sent.length, 1, "the bind sends once");
			await refresh(first);
			strictEqual(sent.length, 1, "a tick sends nothing: this binding already sent the id");
			strictEqual(pendingWakes(db, "alfred").length, 1, "rows pending: the branch never held the message");
			releaseHome();

			// the new binding starts on an empty branch; its recorder captures the send and has not appended it yet
			const second = makeCtx({ cwd: alfredFolder, id: "u31b", appends: false });
			await syncHome(second);
			strictEqual(sent.length, 2, "the new binding re-sends exactly once");
			deepStrictEqual(sent[1].message.details.wakeIds, ids);
			await refresh(second);
			strictEqual(sent.length, 2, "a tick sends nothing: the new binding already sent the id");
			strictEqual(pendingWakes(db, "alfred").length, 1, "rows pending: the branch does not hold the message yet");

			// the late persistence: the captured message joins the second branch
			second.fake.branch.push(...second.fake.captured.splice(0));
			await refresh(second);
			strictEqual(sent.length, 2, "the tick that finds the appended message sends nothing");
			strictEqual(pendingWakes(db, "alfred").length, 0, "rows delivered once the branch holds the message");
		} finally {
			db.close();
			releaseHome();
		}
	});

	await check("U32: a same-slug re-claim (/new, /resume) drops wakes the old session was sent; the new session gets them once, then a tick delivers", async () => {
		reset();
		const db = writer();
		try {
			seedCard(db, "Resume window");
			const ids = pendingWakes(db, "alfred").map((r) => r.wakeId);
			strictEqual(ids.length, 1);

			// session A is bound and was sent the wake, but the send never landed in A's branch
			const first = makeCtx({ cwd: alfredFolder, id: "u32a", appends: false });
			await syncHome(first);
			strictEqual(sent.length, 1, "session A is sent the wake once");
			deepStrictEqual(sent[0].message.details.wakeIds, ids);
			await refresh(first);
			strictEqual(sent.length, 1, "a tick of A sends nothing: A already sent this id");
			strictEqual(pendingWakes(db, "alfred").length, 1, "rows pending: A's branch never held the message");

			// same cwd, new session id, empty branch: the re-claim must not keep A's wakesSent
			const second = makeCtx({ cwd: alfredFolder, id: "u32b", appends: false });
			await syncHome(second);
			strictEqual(sent.length, 2, "the new session is sent the wake exactly once");
			deepStrictEqual(sent[1].message.details.wakeIds, ids);
			strictEqual(pendingWakes(db, "alfred").length, 1, "rows pending: B's branch does not hold the message yet");

			// B's branch now holds the wake; a tick acks it and sends nothing more
			second.fake.branch.push(...second.fake.captured.splice(0));
			await refresh(second);
			strictEqual(sent.length, 2, "the tick that finds the appended message sends nothing");
			strictEqual(pendingWakes(db, "alfred").length, 0, "rows delivered once B's branch holds the message");
		} finally {
			db.close();
			releaseHome();
		}
	});

	await check("U19: renderWake formats scheduled_wake rows with due time, optional cron, optional clipped note, and date when not today", async () => {
		reset();
		const db = writer();
		try {
			const now = new Date();
			const todayDue = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 5);
			const yesterdayDue = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 14, 30);
			const fireAt = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 23, 59);
			const todayHHMM = localStamp(todayDue.toISOString()).slice(11);
			const yesterdayStamp = localStamp(yesterdayDue.toISOString());

			const c1 = createCard(db, BOTS, "alfred", {
				title: "Health",
				owner: "alfred",
				wake: { set: { wakeAt: todayDue.toISOString(), wakeCron: null }, note: "check prod /health" },
			}).result.id;
			const c2 = createCard(db, BOTS, "alfred", { title: "Bare", owner: "alfred" }).result.id;
			updateCard(db, BOTS, "alfred", c2, {
				wake: { set: { wakeAt: todayDue.toISOString(), wakeCron: null } },
			});
			const c3 = createCard(db, BOTS, "alfred", {
				title: "Nightly",
				owner: "alfred",
				wake: { set: { wakeAt: todayDue.toISOString(), wakeCron: "0 9 * * 1-5" }, note: "nightly CI" },
			}).result.id;
			const c4 = createCard(db, BOTS, "alfred", {
				title: "Yesterday",
				owner: "alfred",
				wake: { set: { wakeAt: yesterdayDue.toISOString(), wakeCron: null }, note: "missed yesterday" },
			}).result.id;
			const longNote = "x".repeat(1600);
			const c5 = createCard(db, BOTS, "alfred", {
				title: "Long",
				owner: "alfred",
				wake: { set: { wakeAt: todayDue.toISOString(), wakeCron: null }, note: longNote },
			}).result.id;

			const res = fireDueCardWakes(db, fireAt, (_cron, after) => new Date(after.getTime() + 86_400_000), null);
			strictEqual(res.fired.length, 5, JSON.stringify(res));
			strictEqual(res.failed.length, 0, JSON.stringify(res));

			const rows = pendingWakes(db, "alfred");
			strictEqual(rows.length, 5);
			const text = renderWake(rows);
			const lines = text.split("\n");
			strictEqual(lines[0], "Board: 5 updates for alfred");
			strictEqual(lines[1], `#${c4} [open] "Yesterday" (owner alfred): scheduled wake (due ${yesterdayStamp}): "missed yesterday"`);
			strictEqual(lines[2], `#${c1} [open] "Health" (owner alfred): scheduled wake (due ${todayHHMM}): "check prod /health"`);
			strictEqual(lines[3], `#${c2} [open] "Bare" (owner alfred): scheduled wake (due ${todayHHMM})`);
			strictEqual(lines[4], `#${c3} [open] "Nightly" (owner alfred): scheduled wake (due ${todayHHMM}, cron 0 9 * * 1-5): "nightly CI"`);
			strictEqual(lines[5], `#${c5} [open] "Long" (owner alfred): scheduled wake (due ${todayHHMM}): "${"x".repeat(1500)}… (wb board show ${c5} for the rest)"`);
			strictEqual(lines[6], `Read: wb board show ${c4}, ${c1}, ${c2}, ${c3}, ${c5} · Reply: wb board comment ${c4}, ${c1}, ${c2}, ${c3}, ${c5} · Change: wb board update ${c4}, ${c1}, ${c2}, ${c3}, ${c5}`);
		} finally {
			db.close();
		}
	});

	await check("F1a: closing a card done settles any pending one-shot scheduled_wake while keeping lifecycle wakes", async () => {
		reset();
		const db = writer();
		try {
			const due = "2026-06-15T10:00:00.000Z";
			const fireAt = new Date("2026-06-15T10:05:00.000Z");
			const cardId = createCard(db, BOTS, "alfred", {
				title: "One-shot close",
				owner: "alfred",
				wake: { set: { wakeAt: due, wakeCron: null }, note: "one-shot check" },
			}).result.id;
			const fired = fireDueCardWakes(db, fireAt, (_c, after) => after, null);
			strictEqual(fired.fired.length, 1);
			const scheduledEventId = fired.fired[0].eventId;
			const commentOut = addComment(db, BOTS, "trace-dev", cardId, "please check @alfred");
			const closeOut = updateCard(db, BOTS, "trace-dev", cardId, { status: "done" });
			ok(closeOut.eventId !== null);

			const drained = [];
			const branch = [];
			const sentIds = new Set();
			const send = (message, options) => {
				drained.push({ message, options });
				branch.push({ type: "custom_message", customType: message.customType, details: message.details });
			};
			const first = drainWakes(db, "alfred", send, sentIds, () => wakeIdsInBranch(branch));
			strictEqual(first.state, "delivered");
			strictEqual(drained.length, 1);
			ok(!drained[0].message.details.eventIds.includes(scheduledEventId), `scheduled_wake leaked: ${drained[0].message.content}`);
			ok(!drained[0].message.content.includes("scheduled wake"), drained[0].message.content);
			ok(drained[0].message.details.eventIds.includes(commentOut.eventId), "comment wake delivered");
			ok(drained[0].message.details.eventIds.includes(closeOut.eventId), "close status wake delivered");

			const ack = drainWakes(db, "alfred", send, sentIds, () => wakeIdsInBranch(branch));
			strictEqual(ack.state, "idle-empty");
			strictEqual(pendingWakes(db, "alfred").length, 0);
		} finally {
			db.close();
		}
	});

	await check("F1b: dismissing a card settles any pending recurring cron scheduled_wake while keeping lifecycle wakes", async () => {
		reset();
		const db = writer();
		try {
			const due = "2026-06-15T10:00:00.000Z";
			const fireAt = new Date("2026-06-15T10:05:00.000Z");
			const cardId = createCard(db, BOTS, "alfred", {
				title: "Recurring dismiss",
				owner: "alfred",
				wake: { set: { wakeAt: due, wakeCron: "*/10 * * * *" }, note: "cron check" },
			}).result.id;
			const fired = fireDueCardWakes(db, fireAt, (_c, after) => new Date(after.getTime() + 600_000), null);
			strictEqual(fired.fired.length, 1);
			const scheduledEventId = fired.fired[0].eventId;
			const commentOut = addComment(db, BOTS, "trace-dev", cardId, "ping @alfred");
			const closeOut = updateCard(db, BOTS, "trace-dev", cardId, { status: "dismissed" });
			ok(closeOut.eventId !== null);

			const drained = [];
			const branch = [];
			const sentIds = new Set();
			const send = (message, options) => {
				drained.push({ message, options });
				branch.push({ type: "custom_message", customType: message.customType, details: message.details });
			};
			const first = drainWakes(db, "alfred", send, sentIds, () => wakeIdsInBranch(branch));
			strictEqual(first.state, "delivered");
			strictEqual(drained.length, 1);
			ok(!drained[0].message.details.eventIds.includes(scheduledEventId), `scheduled_wake leaked: ${drained[0].message.content}`);
			ok(!drained[0].message.content.includes("scheduled wake"), drained[0].message.content);
			ok(drained[0].message.details.eventIds.includes(commentOut.eventId), "comment wake delivered");
			ok(drained[0].message.details.eventIds.includes(closeOut.eventId), "dismiss status wake delivered");

			const ack = drainWakes(db, "alfred", send, sentIds, () => wakeIdsInBranch(branch));
			strictEqual(ack.state, "idle-empty");
			strictEqual(pendingWakes(db, "alfred").length, 0);
		} finally {
			db.close();
		}
	});

	await check("F1c: reopening a closed card never revives a scheduled_wake settled at close", async () => {
		reset();
		const db = writer();
		try {
			const due = "2026-06-15T10:00:00.000Z";
			const fireAt = new Date("2026-06-15T10:05:00.000Z");
			const cardId = createCard(db, BOTS, "alfred", {
				title: "Reopen after settle",
				owner: "alfred",
				wake: { set: { wakeAt: due, wakeCron: null }, note: "old wake" },
			}).result.id;
			const fired = fireDueCardWakes(db, fireAt, (_c, after) => after, null);
			strictEqual(fired.fired.length, 1);
			updateCard(db, BOTS, "alfred", cardId, { status: "done" });
			updateCard(db, BOTS, "alfred", cardId, { status: "open" });

			const drained = [];
			const branch = [];
			const sentIds = new Set();
			const reply = drainWakes(
				db,
				"alfred",
				(message, options) => {
					drained.push({ message, options });
					branch.push({ type: "custom_message", customType: message.customType, details: message.details });
				},
				sentIds,
				() => wakeIdsInBranch(branch),
			);
			strictEqual(reply.state, "idle-empty");
			strictEqual(drained.length, 0);
			strictEqual(pendingWakes(db, "alfred").length, 0);
		} finally {
			db.close();
		}
	});
} finally {
	releaseHome();
	await settleBoardAuto();
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
