/**
 * U17, U18: `wb board` wake flags (`--wake-at`, `--wake-cron`, `--wake-note`, `--wake-clear`), output lines, `show`, `ls`,
 * and pre-transaction validation errors via `bin/wb board`.
 *
 * State lives under a mkdtemp root that HOME and WAYNE_BOTS_DIR point at; nothing touches ~/.wayne.
 */
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = dirname(here);
const wbBin = join(pkg, "bin", "wb");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-wake-cli-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
process.env.TZ = "Asia/Shanghai";
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });

const root = process.env.WAYNE_BOTS_DIR;
makeBot(root, "alfred");
makeBot(root, "trace-dev");

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openBoard } = await jiti.import("../state/board.ts");
const { localStamp } = await jiti.import("../board/wake-time.ts");

let failed = 0;
function check(label, fn) {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

function wbBoard(args) {
	const env = { ...process.env };
	delete env.WAYNE_BOT;
	return spawnSync(wbBin, ["board", ...args], { encoding: "utf8", env });
}

function readCardRow(id) {
	const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
	try {
		return db.prepare("SELECT id, wake_at, wake_cron, wake_note, updated_at FROM board_cards WHERE id = ?").get(id);
	} finally {
		db.close();
	}
}

function dbCounts() {
	const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
	if (!db) return { cards: 0, events: 0, wakes: 0 };
	try {
		const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
		return { cards: n("board_cards"), events: n("board_events"), wakes: n("board_wakes") };
	} finally {
		db.close();
	}
}

try {
	check("U18: invalid wake inputs fail before any write on create and update", () => {
		const pastCreate = wbBoard(["create", "bad past", "--wake-at", "2020-01-01 00:00"]);
		strictEqual(pastCreate.status, 1, pastCreate.stdout);
		strictEqual(pastCreate.stderr.trim(), "Error: 2020-01-01 00:00 is in the past");

		const badCronCreate = wbBoard(["create", "bad cron", "--wake-cron", "0 9 *"]);
		strictEqual(badCronCreate.status, 1, badCronCreate.stdout);
		strictEqual(badCronCreate.stderr.trim(), "Error: cron needs 5 fields, got '0 9 *'");

		deepStrictEqual(dbCounts(), { cards: 0, events: 0, wakes: 0 });

		const seed = wbBoard(["create", "First card", "--owner", "alfred", "--author", "trace-dev"]);
		strictEqual(seed.status, 0, seed.stderr);
		deepStrictEqual(seed.stdout.trim().split("\n"), ["created #1", "wake alfred: queued (offline)"]);

		const beforeCounts = dbCounts();
		const beforeRow = readCardRow(1);

		const pastUpdate = wbBoard(["update", "1", "--wake-at", "2020-01-01 00:00"]);
		strictEqual(pastUpdate.status, 1, pastUpdate.stdout);
		strictEqual(pastUpdate.stderr.trim(), "Error: 2020-01-01 00:00 is in the past");

		const badCronUpdate = wbBoard(["update", "1", "--wake-cron", "0 9 *"]);
		strictEqual(badCronUpdate.status, 1, badCronUpdate.stdout);
		strictEqual(badCronUpdate.stderr.trim(), "Error: cron needs 5 fields, got '0 9 *'");

		deepStrictEqual(dbCounts(), beforeCounts);
		deepStrictEqual(readCardRow(1), beforeRow);
	});

	check("U17: update --wake-at/--wake-note/--wake-cron/--wake-clear, validation errors, show, ls, and create --wake-at", () => {
		// Unarmed show and update --wake-note on unarmed card
		const showUnarmed = wbBoard(["show", "1"]);
		strictEqual(showUnarmed.status, 0, showUnarmed.stderr);
		const unarmedLines = showUnarmed.stdout.split("\n");
		const prIdx = unarmedLines.indexOf("pr: -");
		ok(prIdx >= 0, showUnarmed.stdout);
		strictEqual(unarmedLines[prIdx + 1], "wake: -", showUnarmed.stdout);
		ok(!unarmedLines.some((l) => l.startsWith("wake note:")), showUnarmed.stdout);

		const noteUnarmed = wbBoard(["update", "1", "--wake-note", "new"]);
		strictEqual(noteUnarmed.status, 1, noteUnarmed.stdout);
		strictEqual(noteUnarmed.stderr.trim(), "Error: card #1 has no wake; give --wake-at or --wake-cron");

		// Invalid flag combinations
		for (const args of [
			["update", "1", "--wake-clear", "--wake-at", "+1h"],
			["update", "1", "--wake-clear", "--wake-cron", "0 9 * * *"],
			["update", "1", "--wake-clear", "--wake-note", "x"],
		]) {
			const combined = wbBoard(args);
			strictEqual(combined.status, 1, combined.stdout);
			strictEqual(combined.stderr.trim(), "Error: --wake-clear cannot be combined with --wake-at, --wake-cron or --wake-note");
		}

		for (const args of [
			["create", "Conflict", "--wake-at", "+1h", "--wake-cron", "0 9 * * *"],
			["update", "1", "--wake-at", "+1h", "--wake-cron", "0 9 * * *"],
		]) {
			const both = wbBoard(args);
			strictEqual(both.status, 1, both.stdout);
			strictEqual(both.stderr.trim(), "Error: give only one of --wake-at and --wake-cron");
		}

		// Arm with --wake-at +2h --wake-note x (rings nobody)
		const armed = wbBoard(["update", "1", "--wake-at", "+2h", "--wake-note", "x", "--author", "trace-dev"]);
		strictEqual(armed.status, 0, armed.stderr);
		const armedRow = readCardRow(1);
		ok(armedRow.wake_at !== null, "wake_at must be set");
		strictEqual(armedRow.wake_cron, null);
		strictEqual(armedRow.wake_note, "x");
		const armedStamp = localStamp(armedRow.wake_at);
		deepStrictEqual(armed.stdout.trim().split("\n"), ["updated #1", `wake ${armedStamp}`]);
		ok(!armed.stdout.includes("wake alfred:"), armed.stdout);

		// show & ls for one-shot armed card
		const showArmed = wbBoard(["show", "1"]);
		strictEqual(showArmed.status, 0, showArmed.stderr);
		const armedLines = showArmed.stdout.split("\n");
		const armedPrIdx = armedLines.indexOf("pr: -");
		strictEqual(armedLines[armedPrIdx + 1], `wake: ${armedStamp}`, showArmed.stdout);
		strictEqual(armedLines[armedPrIdx + 2], "wake note: x", showArmed.stdout);

		const lsArmed = wbBoard(["ls"]);
		strictEqual(lsArmed.status, 0, lsArmed.stderr);
		strictEqual(lsArmed.stdout.trim(), `#1  open  work  alfred  First card  wake ${armedStamp.slice(5)}`);

		// Update note only on armed card: wake time unchanged, note changed, prints wake <stamp>
		const noteUpdated = wbBoard(["update", "1", "--wake-note", "new", "--author", "trace-dev"]);
		strictEqual(noteUpdated.status, 0, noteUpdated.stderr);
		const afterNoteRow = readCardRow(1);
		strictEqual(afterNoteRow.wake_at, armedRow.wake_at);
		strictEqual(afterNoteRow.wake_note, "new");
		deepStrictEqual(noteUpdated.stdout.trim().split("\n"), ["updated #1", `wake ${armedStamp}`]);
		ok(wbBoard(["show", "1"]).stdout.split("\n").includes("wake note: new"));

		// Clear note with empty --wake-note ""
		const noteCleared = wbBoard(["update", "1", "--wake-note", ""]);
		strictEqual(noteCleared.status, 0, noteCleared.stderr);
		strictEqual(readCardRow(1).wake_note, null);
		strictEqual(readCardRow(1).wake_at, armedRow.wake_at);
		deepStrictEqual(noteCleared.stdout.trim().split("\n"), ["updated #1", `wake ${armedStamp}`]);
		ok(!wbBoard(["show", "1"]).stdout.split("\n").some((l) => l.startsWith("wake note:")));

		// Switch to recurring cron
		const cronRes = wbBoard(["update", "1", "--wake-cron", "0 9 * * 1-5", "--author", "trace-dev"]);
		strictEqual(cronRes.status, 0, cronRes.stderr);
		const cronRow = readCardRow(1);
		ok(cronRow.wake_at !== null);
		strictEqual(cronRow.wake_cron, "0 9 * * 1-5");
		const cronStamp = localStamp(cronRow.wake_at);
		deepStrictEqual(cronRes.stdout.trim().split("\n"), ["updated #1", `wake ${cronStamp} (cron 0 9 * * 1-5)`]);
		ok(!cronRes.stdout.includes("wake alfred:"), cronRes.stdout);

		const showCron = wbBoard(["show", "1"]);
		strictEqual(showCron.status, 0, showCron.stderr);
		ok(showCron.stdout.split("\n").includes(`wake: ${cronStamp} (cron 0 9 * * 1-5)`), showCron.stdout);

		const lsCron = wbBoard(["ls"]);
		strictEqual(lsCron.status, 0, lsCron.stderr);
		strictEqual(lsCron.stdout.trim(), `#1  open  work  alfred  First card  wake ${cronStamp.slice(5)} (cron)`);

		// Clear wake
		const cleared = wbBoard(["update", "1", "--wake-clear", "--author", "trace-dev"]);
		strictEqual(cleared.status, 0, cleared.stderr);
		const clearedRow = readCardRow(1);
		strictEqual(clearedRow.wake_at, null);
		strictEqual(clearedRow.wake_cron, null);
		strictEqual(clearedRow.wake_note, null);
		deepStrictEqual(cleared.stdout.trim().split("\n"), ["updated #1", "wake cleared"]);
		ok(!cleared.stdout.includes("wake alfred:"), cleared.stdout);
		ok(wbBoard(["show", "1"]).stdout.split("\n").includes("wake: -"));
		strictEqual(wbBoard(["ls"]).stdout.trim(), "#1  open  work  alfred  First card");

		// create --wake-at +1h works
		const created = wbBoard(["create", "Second card", "--wake-at", "+1h", "--author", "trace-dev"]);
		strictEqual(created.status, 0, created.stderr);
		const createdRow = readCardRow(2);
		ok(createdRow.wake_at !== null);
		const createdStamp = localStamp(createdRow.wake_at);
		deepStrictEqual(created.stdout.trim().split("\n"), ["created #2", `wake ${createdStamp}`]);
		match(created.stdout, /^created #2\nwake \d{4}-\d{2}-\d{2} \d{2}:\d{2}\n$/);
	});

	check("U17: a wake flag prints the wake line on every update, even when the stored wake is unchanged", () => {
		// Card #1 is unarmed after the clear above: clearing it again still reports the (unchanged) state
		const clearUnarmed = wbBoard(["update", "1", "--wake-clear", "--author", "trace-dev"]);
		strictEqual(clearUnarmed.status, 0, clearUnarmed.stderr);
		deepStrictEqual(clearUnarmed.stdout.trim().split("\n"), ["updated #1", "wake cleared"]);

		// Same absolute time twice: the stored wake does not change on the second run, the line still prints
		const absolute = new Date(Date.now() + 3 * 3600_000).toISOString();
		const first = wbBoard(["update", "1", "--wake-at", absolute, "--author", "trace-dev"]);
		strictEqual(first.status, 0, first.stderr);
		const stamp = localStamp(readCardRow(1).wake_at);
		deepStrictEqual(first.stdout.trim().split("\n"), ["updated #1", `wake ${stamp}`]);

		const second = wbBoard(["update", "1", "--wake-at", absolute, "--author", "trace-dev"]);
		strictEqual(second.status, 0, second.stderr);
		deepStrictEqual(second.stdout.trim().split("\n"), ["updated #1", `wake ${stamp}`]);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
