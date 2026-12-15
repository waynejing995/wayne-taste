/**
 * U4-U7: board wake input resolution. `--wake-at` / `--wake-cron` text becomes one future instant (and cron) or a
 * BoardError with the design's messages. Pure functions at a fixed `now`, local zone Asia/Shanghai.
 *
 *   node tests/board-wake-time.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

process.env.TZ = "Asia/Shanghai";
const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-wake-time-"));
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { resolveWake, nextCronSlot } = await jiti.import("../board/wake-time.ts");
const { BoardError } = await jiti.import("../state/board.ts");

// Tuesday 2026-12-15 20:10 local (Asia/Shanghai)
const NOW = new Date(2026, 11, 15, 20, 10);
const local = (...f) => new Date(...f).toISOString();

let failed = 0;
function check(label, fn) {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

/** Asserts `fn` throws a BoardError whose message is exactly `message`. */
function throwsBoard(fn, message) {
	let err;
	try {
		fn();
	} catch (e) {
		err = e;
	}
	ok(err instanceof BoardError, `expected a BoardError, got ${err}`);
	strictEqual(err.message, message);
}

check("U4: relative, clock and absolute forms resolve to exact instants", () => {
	const at = (text) => resolveWake({ at: text }, NOW);
	deepStrictEqual(at("+30m"), { wakeAt: local(2026, 11, 15, 20, 40), wakeCron: null });
	deepStrictEqual(at("+2h"), { wakeAt: local(2026, 11, 15, 22, 10), wakeCron: null });
	deepStrictEqual(at("+1d"), { wakeAt: local(2026, 11, 16, 20, 10), wakeCron: null });
	deepStrictEqual(at("21:30"), { wakeAt: local(2026, 11, 15, 21, 30), wakeCron: null });
	deepStrictEqual(at("08:00"), { wakeAt: local(2026, 11, 16, 8, 0), wakeCron: null });
	deepStrictEqual(at("2026-12-16 21:30"), { wakeAt: local(2026, 11, 16, 21, 30), wakeCron: null });
	deepStrictEqual(at("2026-12-16T21:30:05"), { wakeAt: local(2026, 11, 16, 21, 30, 5), wakeCron: null });
	deepStrictEqual(at("2026-12-16T13:30:00Z"), { wakeAt: "2026-12-16T13:30:00.000Z", wakeCron: null });
	deepStrictEqual(at("2026-12-16T21:30:00+08:00"), { wakeAt: "2026-12-16T13:30:00.000Z", wakeCron: null });
});

check("U5: unreadable text, impossible dates, past instant, and both-or-neither inputs fail with the design messages", () => {
	const hint = (text) => `can't read '${text}': try +30m, +2h, +1d, 21:30 or 2026-12-16 09:00`;
	for (const text of ["tomorrow", "+0h", "+2x", "25:00", ""]) {
		throwsBoard(() => resolveWake({ at: text }, NOW), hint(text));
	}
	for (const text of [
		"2027-02-31 09:00",
		"2027-12-16 25:00",
		"2027-12-16 09:60",
		"2027-02-29T09:00",
		"2027-02-31T09:00:00Z",
		"2027-02-31T09:00:00+08:00",
		"2027-02-29T09:00Z",
	]) {
		throwsBoard(() => resolveWake({ at: text }, NOW), hint(text));
	}
	deepStrictEqual(resolveWake({ at: "2028-02-29 09:00" }, NOW), {
		wakeAt: local(2028, 1, 29, 9, 0),
		wakeCron: null,
	});
	deepStrictEqual(resolveWake({ at: "2028-02-29T09:00:00+08:00" }, NOW), {
		wakeAt: "2028-02-29T01:00:00.000Z",
		wakeCron: null,
	});
	throwsBoard(() => resolveWake({ at: "2020-01-01 00:00" }, NOW), "2020-01-01 00:00 is in the past");
	throwsBoard(() => resolveWake({ at: "+30m", cron: "0 9 * * 1-5" }, NOW), "give only one of --wake-at and --wake-cron");
	throwsBoard(() => resolveWake({}, NOW), "give --wake-at or --wake-cron");
});

check("U6: cron resolves to its next local slot; malformed and never-matching cron fail", () => {
	throwsBoard(() => resolveWake({ cron: "0 9 *" }, NOW), "cron needs 5 fields, got '0 9 *'");
	throwsBoard(() => resolveWake({ cron: "0 0 31 2 *" }, NOW), "cron '0 0 31 2 *' never matches");
	// Tuesday 20:10 -> next weekday 09:00 is Wednesday 2026-12-16
	deepStrictEqual(resolveWake({ cron: "0 9 * * 1-5" }, NOW), {
		wakeAt: local(2026, 11, 16, 9, 0),
		wakeCron: "0 9 * * 1-5",
	});
	deepStrictEqual(resolveWake({ cron: "  0 9 * * 1-5 " }, NOW).wakeCron, "0 9 * * 1-5");
	deepStrictEqual(nextCronSlot("0 9 * * 1-5", NOW), new Date(2026, 11, 16, 9, 0));
	throws(() => nextCronSlot("0 9 *", NOW), (e) => e instanceof BoardError && e.message === "cron needs 5 fields, got '0 9 *'");
});

check("U7: HH:MM equal to now's minute resolves to tomorrow, strictly after now", () => {
	deepStrictEqual(resolveWake({ at: "20:10" }, NOW), { wakeAt: local(2026, 11, 16, 20, 10), wakeCron: null });
});

rmSync(tmp, { recursive: true, force: true });
console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
