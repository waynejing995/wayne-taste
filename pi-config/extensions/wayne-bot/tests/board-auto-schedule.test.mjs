/**
 * U28-U29 (I5): tagged schedule cards — `board: decision|routine` creates a live row card,
 * untagged / quiet / log writes no card, `inbox done` closes it, `rules.yaml` is never rewritten,
 * and an invalid `board` fails the fire into an incident row with an alert/open card.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto-schedule.test.mjs
 */
import { createHash } from "node:crypto";
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { archived, live } from "../inbox/tests/rows.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-sched-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const jobs = await jiti.import("../inbox/cli/jobs.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { scheduleBoard } = await jiti.import("../state/auto-cards.ts");
const { openBoard, listCards } = await jiti.import("../state/board.ts");
const { patchRunState, RUN_FIELDS } = await jiti.import("../state/schedule.ts");

const at = (text) => jobs.parseStamp(text);
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

const cardsOf = (store) => {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	try {
		return listCards(db, { all: true });
	} finally {
		db.close();
	}
};

function seedRulesAndState(store, _dir, list) {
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
	await check("scheduleBoard accepts undefined, decision, routine and rejects invalid values", () => {
		strictEqual(scheduleBoard({ name: "a" }), undefined);
		strictEqual(scheduleBoard({ name: "a", board: undefined }), undefined);
		strictEqual(scheduleBoard({ name: "a", board: "decision" }), "decision");
		strictEqual(scheduleBoard({ name: "a", board: "routine" }), "routine");
		for (const bad of ["bogus", "work", "", null, 123, true]) {
			throws(
				() => scheduleBoard({ name: "a", board: bad }),
				(e) => String(e?.message ?? e).includes("schedule a: board must be decision or routine"),
			);
		}
	});

	await check("U28: tagged decision/routine fires open expected cards, untagged opens none, done closes, rules.yaml sha256 unchanged", async (store, dir) => {
		seedRulesAndState(store, dir, [
			{
				name: "pick-branch",
				enabled: true,
				every: 5,
				board: "decision",
				next_fire: "2026-11-10 12:00",
				action: { kind: "shell", argv: ["echo", "need choice"] },
			},
			{
				name: "nightly-sync",
				enabled: true,
				every: 5,
				board: "routine",
				next_fire: "2026-11-10 12:00",
				action: { kind: "shell", argv: ["echo", "synced"] },
			},
			{
				name: "plain-job",
				enabled: true,
				every: 5,
				next_fire: "2026-11-10 12:00",
				action: { kind: "shell", argv: ["echo", "plain"] },
			},
		]);
		const rulesBefore = sha256(join(dir, "rules.yaml"));

		const lines = await jobs.runDue(store, { session: false }, at("2026-11-10 12:00"));
		strictEqual(lines.length, 3);
		strictEqual(sha256(join(dir, "rules.yaml")), rulesBefore, "rules.yaml sha256 unchanged after runDue");

		const liveRows = live(store);
		strictEqual(liveRows.length, 3);
		const decisionRow = liveRows.find((r) => r.key === "schedule:pick-branch:2026-11-10T1200");
		const routineRow = liveRows.find((r) => r.key === "schedule:nightly-sync:2026-11-10T1200");
		const plainRow = liveRows.find((r) => r.key === "schedule:plain-job:2026-11-10T1200");
		ok(decisionRow && routineRow && plainRow);

		const cards = cardsOf(store);
		strictEqual(cards.length, 2, "only tagged schedule fires create cards");
		const dCard = cards.find((c) => c.sourceKey === `inbox-row:alfred:${decisionRow.id}`);
		const rCard = cards.find((c) => c.sourceKey === `inbox-row:alfred:${routineRow.id}`);
		ok(dCard, "decision card exists");
		strictEqual(dCard.kind, "decision");
		strictEqual(dCard.status, "needs_you");
		strictEqual(dCard.hold, "rule");
		strictEqual(dCard.owner, "alfred");
		strictEqual(dCard.title, decisionRow.subject);

		ok(rCard, "routine card exists");
		strictEqual(rCard.kind, "routine");
		strictEqual(rCard.status, "working");
		strictEqual(rCard.owner, "alfred");
		strictEqual(rCard.title, routineRow.subject);

		strictEqual(cards.some((c) => c.sourceKey === `inbox-row:alfred:${plainRow.id}`), false);

		// Closing the live rows via `inbox done` closes both cards and leaves rules.yaml untouched.
		await inbox(["done", decisionRow.id, routineRow.id], store);
		strictEqual(sha256(join(dir, "rules.yaml")), rulesBefore);
		const afterDone = cardsOf(store);
		strictEqual(afterDone.length, 2);
		ok(afterDone.every((c) => c.status === "done"), "done closes tagged schedule cards");
	});

	await check("U28 extra: quiet success and judge SKIP log rows create no card; gap rows keep ask-wayne decision/needs_you", async (store, dir) => {
		seedRulesAndState(store, dir, [
			{
				name: "quiet-tagged",
				enabled: true,
				every: 5,
				quiet: true,
				board: "decision",
				next_fire: "2026-11-10 12:00",
				action: { kind: "shell", argv: ["echo", "ok"] },
			},
			{
				name: "judged-skip",
				enabled: true,
				every: 5,
				judge: "on",
				board: "routine",
				next_fire: "2026-11-10 12:00",
				action: { kind: "shell", argv: ["echo", "nothing"] },
			},
			{
				name: "gappy-routine",
				enabled: true,
				every: 5,
				board: "routine",
				next_fire: "2026-11-10 12:00",
				action: { kind: "shell", argv: ["echo", "ok"] },
			},
		]);
		const rulesBefore = sha256(join(dir, "rules.yaml"));

		await jobs.runDue(
			store,
			{ session: true, judge: async () => ({ verdict: "SKIP", summary: "skip" }) },
			at("2026-11-10 12:00"),
		);
		// Now settle gappy-routine with a gap row at a fresh fire.
		patchRunState(store, "gappy-routine", (s) => ({ ...s, next_fire: "2026-11-10 12:05" }));
		jobs.settle(store, "gappy-routine", "2026-11-10T1205", at("2026-11-10 12:05"), {
			action: "notify",
			status: "ok",
			detail: "partial",
			text: "partial",
			since: "2026-11-10 11:00",
			gaps: [{ chat: "eng-chat", reason: "truncated" }],
		});

		strictEqual(sha256(join(dir, "rules.yaml")), rulesBefore);
		const liveRows = live(store);
		const gapRow = liveRows.find((r) => r.tag === "ask-wayne");
		const gappyScheduleRow = liveRows.find((r) => r.key === "schedule:gappy-routine:2026-11-10T1205");
		ok(gapRow && gappyScheduleRow);
		strictEqual(liveRows.some((r) => r.key.startsWith("schedule:quiet-tagged:")), false);
		strictEqual(liveRows.some((r) => r.key.startsWith("schedule:judged-skip:")), false);
		strictEqual(archived(store).some((r) => r.key === "schedule:judged-skip:2026-11-10T1200"), true);

		const cards = cardsOf(store);
		const gapCard = cards.find((c) => c.sourceKey === `inbox-row:alfred:${gapRow.id}`);
		const schedCard = cards.find((c) => c.sourceKey === `inbox-row:alfred:${gappyScheduleRow.id}`);
		ok(gapCard && schedCard);
		strictEqual(gapCard.kind, "decision");
		strictEqual(gapCard.status, "needs_you");
		strictEqual(gapCard.hold, "rule");
		strictEqual(schedCard.kind, "routine");
		strictEqual(schedCard.status, "working");
		strictEqual(cards.length, 3, "gappy-routine first fire + gap row + gappy-routine second fire");
	});

	await check("U29: board: bogus fails the fire into an incident row with an alert/open card, no schedule row, streak advances", async (store, dir) => {
		seedRulesAndState(store, dir, [
			{
				name: "bad-board",
				enabled: true,
				every: 5,
				board: "bogus",
				next_fire: "2026-11-10 12:00",
				action: { kind: "shell", argv: ["echo", "ran fine"] },
			},
		]);
		const rulesBefore = sha256(join(dir, "rules.yaml"));

		await jobs.runDue(store, { session: false }, at("2026-11-10 12:00"));
		strictEqual(sha256(join(dir, "rules.yaml")), rulesBefore);

		const liveRows = live(store);
		const allRows = [...liveRows, ...archived(store)];
		strictEqual(allRows.some((r) => r.key.startsWith("schedule:bad-board:")), false, "no schedule:<job>:<fire> row written");

		const inc = liveRows.find((r) => r.key === "incident:bad-board");
		ok(inc, "incident row exists");
		strictEqual(inc.tag, "incident");
		ok(inc.note.includes("board must be decision or routine"), `unexpected incident note: ${inc.note}`);

		const cards = cardsOf(store);
		strictEqual(cards.length, 1);
		strictEqual(cards[0].sourceKey, `inbox-row:alfred:${inc.id}`);
		strictEqual(cards[0].kind, "alert");
		strictEqual(cards[0].status, "open");

		let job = jobs.readJobs(store)[0];
		strictEqual(job.streak, 1);
		strictEqual(job.last?.status, "fail");
		ok(job.last?.detail.includes("board must be decision or routine"));
		ok(job.next_fire && job.next_fire > "2026-11-10 12:00");

		// A second invalid fire advances streak to 2 and keeps the single incident row/card.
		patchRunState(store, "bad-board", (s) => {
			const next = { ...s, next_fire: "2026-11-10 12:10" };
			delete next.backoff_until;
			return next;
		});
		await jobs.runDue(store, { session: false }, at("2026-11-10 12:10"));
		job = jobs.readJobs(store)[0];
		strictEqual(job.streak, 2);
		strictEqual(live(store).filter((r) => r.key === "incident:bad-board").length, 1);
		strictEqual(cardsOf(store).length, 1);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
