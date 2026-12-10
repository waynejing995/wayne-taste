/**
 * U26 (I8): Scheduled hints in `state/hints.ts` and `bin/inbox hint add|ls|done`.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) node tests/hints.test.mjs
 */
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const MODULE = dirname(dirname(fileURLToPath(import.meta.url)));
const INBOX_BIN = join(MODULE, "bin", "inbox");

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { ackHints, doneHint, dueHints, listHints, putHint } = await jiti.import("../state/hints.ts");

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

const ROOT = mkdtempSync(join(tmpdir(), "wb-hints-"));
const { WAYNE_BOT_INBOX: _drop, ...BASE_ENV } = process.env;

function fresh(slug) {
	const bot = makeBot(ROOT, slug);
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "rules.yaml"), "schedule: []\n");
	return openStore(bot.inbox, slug, ROOT);
}

function runCli(slug, args) {
	return spawnSync(INBOX_BIN, ["--bot", slug, ...args], {
		encoding: "utf8",
		env: { ...BASE_ENV, WAYNE_BOTS_DIR: ROOT },
	});
}

try {
	await check("U26: putHint upserts by key and listHints respects --all", () => {
		const store = fresh("upsert-bot");
		const h1 = putHint(store, { key: "standup", text: "Check PR queue", dueAt: "2026-12-10 09:00" });
		strictEqual(h1.key, "standup");
		strictEqual(h1.text, "Check PR queue");
		strictEqual(h1.dueAt, "2026-12-10 09:00");
		strictEqual(h1.everyMinutes, undefined);
		ok(h1.createdAt);

		const h2 = putHint(store, { key: "standup", text: "Check PR and CI queue", dueAt: "2026-12-10 09:30", everyMinutes: 60 });
		strictEqual(h2.text, "Check PR and CI queue");
		strictEqual(h2.dueAt, "2026-12-10 09:30");
		strictEqual(h2.everyMinutes, 60);

		const active = listHints(store);
		strictEqual(active.length, 1);
		strictEqual(active[0].text, "Check PR and CI queue");
	});

	await check("U26: dueHints selects only open hints at or before now, oldest dueAt first", () => {
		const store = fresh("due-bot");
		putHint(store, { key: "later", text: "Later", dueAt: "2026-12-10 10:00" });
		putHint(store, { key: "second", text: "Second", dueAt: "2026-12-10 09:05" });
		putHint(store, { key: "first", text: "First", dueAt: "2026-12-10 09:00" });
		putHint(store, { key: "closed", text: "Closed", dueAt: "2026-12-10 08:00" });
		strictEqual(doneHint(store, "closed"), true);

		const due = dueHints(store, new Date(2026, 11, 10, 9, 5));
		deepStrictEqual(due.map((h) => h.key), ["first", "second"]);
		ok(due.every((h) => Number.isInteger(h.id)));
	});

	await check("U26: one-off hint is marked done after ack and second ack of same pair is a no-op", () => {
		const store = fresh("oneoff-bot");
		putHint(store, { key: "once", text: "Remind once", dueAt: "2026-12-10 09:00" });
		const [due] = dueHints(store, new Date(2026, 11, 10, 9, 1));
		ok(due);

		const c1 = ackHints(store, [{ id: due.id, dueAt: due.dueAt }], new Date(2026, 11, 10, 9, 2));
		strictEqual(c1, 1);
		strictEqual(dueHints(store, new Date(2026, 11, 10, 12, 0)).length, 0);
		strictEqual(listHints(store).length, 0);
		const all = listHints(store, { all: true });
		strictEqual(all.length, 1);
		ok(all[0].doneAt);
		ok(all[0].injectedAt);

		const c2 = ackHints(store, [{ id: due.id, dueAt: due.dueAt }], new Date(2026, 11, 10, 9, 3));
		strictEqual(c2, 0);
	});

	await check("U26: --every 60 advances past now by whole periods; old message rescan acks nothing", () => {
		const store = fresh("repeat-bot");
		putHint(store, { key: "hourly", text: "Hourly check", dueAt: "2026-12-10 09:00", everyMinutes: 60 });

		// First period due at 09:00, acked at 09:10 -> advances to 10:00
		const [d1] = dueHints(store, new Date(2026, 11, 10, 9, 10));
		strictEqual(d1.dueAt, "2026-12-10 09:00");
		strictEqual(ackHints(store, [{ id: d1.id, dueAt: d1.dueAt }], new Date(2026, 11, 10, 9, 10)), 1);
		strictEqual(dueHints(store, new Date(2026, 11, 10, 9, 59)).length, 0);
		strictEqual(listHints(store)[0].dueAt, "2026-12-10 10:00");

		// Second ack of the same (id, 09:00) is a no-op
		strictEqual(ackHints(store, [{ id: d1.id, dueAt: "2026-12-10 09:00" }], new Date(2026, 11, 10, 9, 15)), 0);

		// At 10:05 (next period due), rescanning the old 09:00 message acks nothing; 10:00 is still due once
		strictEqual(ackHints(store, [{ id: d1.id, dueAt: "2026-12-10 09:00" }], new Date(2026, 11, 10, 10, 5)), 0);
		const d2List = dueHints(store, new Date(2026, 11, 10, 10, 5));
		strictEqual(d2List.length, 1);
		strictEqual(d2List[0].dueAt, "2026-12-10 10:00");

		// Skip multiple periods: ack 10:00 at 12:30 -> advances by 3 whole 60m periods to 13:00 (> 12:30)
		strictEqual(ackHints(store, [{ id: d2List[0].id, dueAt: d2List[0].dueAt }], new Date(2026, 11, 10, 12, 30)), 1);
		strictEqual(listHints(store)[0].dueAt, "2026-12-10 13:00");
		strictEqual(dueHints(store, new Date(2026, 11, 10, 12, 59)).length, 0);
		strictEqual(dueHints(store, new Date(2026, 11, 10, 13, 0)).length, 1);
	});

	await check("U26: doneHint stops a repeating hint and upsert reactivates a done key", () => {
		const store = fresh("done-bot");
		putHint(store, { key: "k", text: "v1", dueAt: "2026-12-10 09:00", everyMinutes: 30 });
		strictEqual(doneHint(store, "k"), true);
		strictEqual(doneHint(store, "k"), false);
		strictEqual(doneHint(store, "missing"), false);
		strictEqual(dueHints(store, new Date(2026, 11, 10, 12, 0)).length, 0);

		putHint(store, { key: "k", text: "v2", dueAt: "2026-12-10 10:00" });
		const active = listHints(store);
		strictEqual(active.length, 1);
		strictEqual(active[0].text, "v2");
		strictEqual(active[0].doneAt, undefined);
		strictEqual(active[0].everyMinutes, undefined);
	});

	await check("U26: re-adding an existing key mints a fresh id so old ack pairs do not close it", () => {
		const store = fresh("readd-bot");
		const sameDueAt = "2020-01-01 00:00";
		putHint(store, { key: "k", text: "first text", dueAt: sameDueAt });

		const [due1] = dueHints(store, new Date(2026, 11, 10, 9, 0));
		ok(due1);
		const oldPair = { id: due1.id, dueAt: due1.dueAt };
		strictEqual(ackHints(store, [oldPair], new Date(2026, 11, 10, 9, 1)), 1);
		strictEqual(dueHints(store, new Date(2026, 11, 10, 9, 2)).length, 0);

		putHint(store, { key: "k", text: "second text", dueAt: sameDueAt });

		// Replaying the old (id, dueAt) receipt from the session branch must be a no-op.
		strictEqual(ackHints(store, [oldPair], new Date(2026, 11, 10, 9, 3)), 0);

		const active = listHints(store);
		strictEqual(active.length, 1);
		strictEqual(active[0].doneAt, undefined);

		const due2 = dueHints(store, new Date(2026, 11, 10, 9, 3));
		strictEqual(due2.length, 1);
		ok(due2[0].id !== due1.id, `expected fresh id after re-add, got ${due2[0].id}`);
		strictEqual(due2[0].text, "second text");
		strictEqual(due2[0].dueAt, sameDueAt);
	});

	await check("U26: CLI hint add|ls|done round trip and bot isolation", () => {
		fresh("cli-a");
		fresh("cli-b");

		const add = runCli("cli-a", ["hint", "add", "ping", "--at", "2026-12-10 09:00", "--every", "60", "--", "Check inbox"]);
		strictEqual(add.status, 0, add.stderr);
		match(add.stdout, /ping/);

		const ls = runCli("cli-a", ["hint", "ls"]);
		strictEqual(ls.status, 0, ls.stderr);
		match(ls.stdout, /ping\t2026-12-10 09:00\t60\t.*\t\tCheck inbox/);

		const lsB = runCli("cli-b", ["hint", "ls"]);
		strictEqual(lsB.status, 0, lsB.stderr);
		ok(!lsB.stdout.includes("ping"), "bot B must not see bot A's hints");

		const done = runCli("cli-a", ["hint", "done", "ping"]);
		strictEqual(done.status, 0, done.stderr);

		const lsOpen = runCli("cli-a", ["hint", "ls"]);
		ok(!lsOpen.stdout.includes("ping"));

		const lsAll = runCli("cli-a", ["hint", "ls", "--all"]);
		match(lsAll.stdout, /ping\t2026-12-10 09:00\t60\t/);

		const badDone = runCli("cli-a", ["hint", "done", "ping"]);
		strictEqual(badDone.status, 1);
		match(badDone.stderr, /Error:/);

		const badAt = runCli("cli-a", ["hint", "add", "x", "--at", "tomorrow", "--", "nope"]);
		strictEqual(badAt.status, 1);
		match(badAt.stderr, /Error:/);
	});

	await check("U26: a calendar date that does not exist and an hour past 23 are refused", () => {
		const store = fresh("bad-time");
		for (const at of ["2026-02-30 09:00", "2026-01-01 25:00"]) {
			throws(
				() => putHint(store, { key: "k", text: "v", dueAt: at }),
				(e) => e instanceof Error && e.message === `invalid calendar time '${at}'`,
			);
		}
		strictEqual(listHints(store, { all: true }).length, 0, "a refused time must write no row");
	});

	await check("U26: a blank key, a blank text, everyMinutes of 0 or 1.5, and doneHint with a blank key are refused", () => {
		const store = fresh("blank-hint");
		throws(() => putHint(store, { key: "  ", text: "v", dueAt: "2026-12-10 09:00" }), (e) => e instanceof Error && e.message === "hint key must not be empty");
		throws(() => putHint(store, { key: "k", text: " \t ", dueAt: "2026-12-10 09:00" }), (e) => e instanceof Error && e.message === "hint text must not be empty");
		for (const every of [0, 1.5]) {
			throws(
				() => putHint(store, { key: "k", text: "v", dueAt: "2026-12-10 09:00", everyMinutes: every }),
				(e) => e instanceof Error && e.message === "--every must be a positive whole number of minutes",
			);
		}
		throws(() => doneHint(store, "   "), (e) => e instanceof Error && e.message === "hint key must not be empty");
		strictEqual(listHints(store, { all: true }).length, 0, "a refusal must write no row");
	});

	// The stored due time is after now: the clock stepped back, so one ack advances exactly one period.
	await check("U26: a repeating hint whose due time is after now advances by exactly one period", () => {
		const store = fresh("clock-back");
		putHint(store, { key: "hourly", text: "Hourly check", dueAt: "2026-12-10 10:00", everyMinutes: 60 });
		const [due] = dueHints(store, new Date(2026, 11, 10, 10, 0, 0));
		ok(due, "the hint is due at its stored time");
		strictEqual(ackHints(store, [{ id: due.id, dueAt: due.dueAt }], new Date(2026, 11, 10, 9, 30, 0)), 1);
		const [row] = listHints(store);
		strictEqual(row.dueAt, "2026-12-10 11:00", "one period past the stored due, not past now");
		strictEqual(row.doneAt, undefined);
		strictEqual(row.everyMinutes, 60);
	});
} finally {
	rmSync(ROOT, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
