/**
 * Missed-slot catch-up policy, prepareFire CAS, and schedule set (U17, U18).
 *
 *   node tests/catchup.test.mjs
 */
import { deepStrictEqual, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import YAML from "yaml";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const jobs = await jiti.import("../inbox/cli/jobs.ts");
const { stamp } = await jiti.import("../inbox/cli/ledger.ts");
const { stateDbPath } = await jiti.import("../state/db.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { patchRunState, RUN_FIELDS } = await jiti.import("../state/schedule.ts");
import { archived, live } from "../inbox/tests/rows.mjs";

function seedJobs(store, list) {
	jobs.writeJobs(store, list.map(jobs.jobDefinition));
	for (const j of list) {
		const state = {};
		for (const k of RUN_FIELDS) {
			if (j[k] !== undefined) state[k] = j[k];
		}
		patchRunState(store, j.name, () => state);
	}
}

let failed = 0;
async function check(label, fn) {
	const dir = mkdtempSync(join(tmpdir(), "inbox-catchup-"));
	process.env.WAYNE_BOTS_DIR = dir;
	const store = openStore(dir, "alfred", dir);
	writeFileSync(join(dir, "rules.yaml"), "github:\n  acme:\n    - action: ignore\n");
	try {
		await fn(dir, store);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const at = (text) => jobs.parseStamp(text);

// U17 example: 3-hour gap on every: 5 fires once and advances strictly after at
await check("U17: every: 5 across a 3-hour gap fires once and next_fire is 5m after at", async (dir, store) => {
	const countFile = join(dir, "count.txt");
	seedJobs(store, [
		{
			name: "hb",
			enabled: true,
			every: 5,
			next_fire: "2026-11-10 12:00",
			action: { kind: "shell", argv: ["sh", "-c", `echo x >> "${countFile}"`] },
		},
	]);
	const lines = await jobs.runDue(store, { session: false }, at("2026-11-10 15:00"));
	strictEqual(lines.length, 1);
	ok(lines[0].startsWith("ok hb 2026-11-10T1500"), lines[0]);
	strictEqual(readFileSync(countFile, "utf8").trim().split("\n").length, 1);
	strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-10 15:05");
	// Ticks at 15:01..15:04 do not fire
	for (const m of [1, 2, 3, 4]) {
		deepStrictEqual(await jobs.runDue(store, { session: false }, at(`2026-11-10 15:0${m}`)), []);
	}
	strictEqual(readFileSync(countFile, "utf8").trim().split("\n").length, 1);
});

// U17 property: Invariant 2 — every: P fires at most once per tick and once per gap, settled next_fire > at
await check("U17 property: every: P fires at most once per gap and next_fire > at", () => {
	fc.assert(
		fc.property(
			fc.integer({ min: 1, max: 120 }),
			fc.array(fc.integer({ min: 0, max: 300 }), { minLength: 1, maxLength: 15 }),
			(everyMin, deltas) => {
				const d = mkdtempSync(join(tmpdir(), "inbox-u17-"));
				try {
					const s = openStore(d, "alfred", d);
					writeFileSync(join(d, "rules.yaml"), "github:\n  acme:\n    - action: ignore\n");
					const baseMs = at("2026-11-10 08:00").getTime();
					seedJobs(s, [
						{ name: "ev", enabled: true, every: everyMin, next_fire: "2026-11-10 08:00", action: { kind: "shell", argv: ["true"] } },
					]);
					let cursorMs = baseMs;
					for (const delta of deltas) {
						cursorMs += delta * 60_000;
						const tickAt = new Date(cursorMs);
						const list = jobs.readJobs(s);
						const due = jobs.dueJobs(list, tickAt);
						ok(due.length <= 1);
						if (due.length === 1) {
							strictEqual(due[0].fire, "run");
							const fire = jobs.prepareFire(s, "ev", list[0].next_fire, "run", tickAt);
							ok(fire !== undefined);
							jobs.settle(s, "ev", fire, tickAt, { action: "notify", status: "ok", detail: "ok", text: "ok" });
							const settled = jobs.readJobs(s)[0];
							ok(at(settled.next_fire).getTime() > tickAt.getTime(), `next_fire ${settled.next_fire} <= ${stamp(tickAt)}`);
						}
					}
				} finally {
					rmSync(d, { recursive: true, force: true });
				}
			},
		),
		{ numRuns: 50 },
	);
});

// U18 concrete examples + prepareFire CAS + schedule add/set
await check("U18: cron catch-up examples (90m, 4h, skip, hourly latest slot, CAS, schedule set)", async (dir, store) => {
	// 1. Fresh host, missed by 90 min -> runs once with fire id = that slot, settle() accepts it
	seedJobs(store, [
		{ name: "daily", enabled: true, cron: "0 10 * * *", next_fire: "2026-11-10 10:00", action: { kind: "shell", argv: ["true"] } },
	]);
	const t90 = at("2026-11-10 11:30");
	deepStrictEqual(jobs.dueJobs(jobs.readJobs(store), t90).map((d) => d.fire), ["run"]);
	const fire90 = jobs.prepareFire(store, "daily", "2026-11-10 10:00", "run", t90);
	strictEqual(fire90, "2026-11-10T1000");
	strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-10 10:00");
	ok(!jobs.settle(store, "daily", fire90, t90, { action: "notify", status: "ok", detail: "ok", text: "ok" }).startsWith("skipped:"));
	strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-11 10:00");

	// 2. Hourly cron missed by 3.5h -> prepares latest missed slot (11:00), and second runner with old expected returns undefined
	seedJobs(store, [
		{ name: "hourly", enabled: true, cron: "0 * * * *", next_fire: "2026-11-10 08:00", action: { kind: "shell", argv: ["true"] } },
	]);
	const tHourly = at("2026-11-10 11:30");
	const f1 = jobs.prepareFire(store, "hourly", "2026-11-10 08:00", "run", tHourly);
	strictEqual(f1, "2026-11-10T1100");
	strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-10 11:00");
	const f2 = jobs.prepareFire(store, "hourly", "2026-11-10 08:00", "run", tHourly);
	strictEqual(f2, undefined, "second runner with stale expected gets undefined");
	ok(!jobs.settle(store, "hourly", f1, tHourly, { action: "notify", status: "ok", detail: "ok", text: "ok" }).startsWith("skipped:"));
	strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-10 12:00");

	// 3. Missed by 4h, not quiet -> one live notify row "late missed <slot>", last = missed <slot>, no run
	const ranFile = join(dir, "ran4h.txt");
	seedJobs(store, [
		{ name: "late", enabled: true, cron: "0 10 * * *", next_fire: "2026-11-10 10:00", action: { kind: "shell", argv: ["sh", "-c", `echo ran > "${ranFile}"`] } },
	]);
	const res4h = await jobs.runDue(store, { session: false }, at("2026-11-10 14:00"));
	deepStrictEqual(res4h, ["missed late"]);
	strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-11 10:00");
	strictEqual(jobs.readJobs(store)[0].last.status, "missed");
	strictEqual(jobs.readJobs(store)[0].last.detail, "missed 2026-11-10 10:00");
	const missedRows = live(store).filter((r) => r.key === "schedule:late:missed:2026-11-10 10:00");
	strictEqual(missedRows.length, 1);
	strictEqual(missedRows[0].action, "notify");
	strictEqual(missedRows[0].subject, "late missed 2026-11-10 10:00");
	strictEqual(archived(store).filter((r) => r.key === "schedule:late:missed:2026-11-10 10:00").length, 0);

	// 3b. Failure writing the missed log row keeps next_fire unadvanced so a retry records it
	const prevWait = process.env.INBOX_LOCK_WAIT_MS;
	process.env.INBOX_LOCK_WAIT_MS = "50";
	let locker;
	try {
		seedJobs(store, [
			{ name: "late-retry", enabled: true, cron: "0 10 * * *", next_fire: "2026-11-10 10:00", action: { kind: "shell", argv: ["true"] } },
		]);
		locker = openSqlite(stateDbPath(store.root));
		locker.exec("BEGIN IMMEDIATE");
		throws(() => jobs.prepareFire(store, "late-retry", "2026-11-10 10:00", "missed", at("2026-11-10 14:00")), /database is locked/);
		strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-10 10:00");
		locker.exec("ROLLBACK");
		locker.close();
		locker = undefined;
		strictEqual(jobs.prepareFire(store, "late-retry", "2026-11-10 10:00", "missed", at("2026-11-10 14:00")), undefined);
		strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-11 10:00");
		const retryRows = live(store).filter((r) => r.key === "schedule:late-retry:missed:2026-11-10 10:00");
		strictEqual(retryRows.length, 1);
		strictEqual(retryRows[0].action, "notify");
		strictEqual(retryRows[0].subject, "late-retry missed 2026-11-10 10:00");
	} finally {
		if (locker) {
			try {
				locker.exec("ROLLBACK");
			} catch {}
			locker.close();
		}
		if (prevWait === undefined) delete process.env.INBOX_LOCK_WAIT_MS;
		else process.env.INBOX_LOCK_WAIT_MS = prevWait;
	}

	// 4. catch_up: skip -> advance only, no run, no row
	const skipRowsBefore = archived(store).length;
	seedJobs(store, [
		{ name: "skippy", enabled: true, cron: "0 10 * * *", catch_up: "skip", next_fire: "2026-11-10 10:00", action: { kind: "shell", argv: ["false"] } },
	]);
	const resSkip = await jobs.runDue(store, { session: false }, at("2026-11-10 10:30"));
	deepStrictEqual(resSkip, ["advance skippy"]);
	strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-11 10:00");
	strictEqual(archived(store).length, skipRowsBefore);

	// 5. schedule add --catch-up/--catch-up-window and schedule set preserving other keys and runtime state
	await inbox(
		["schedule", "add", "weekly-status-report", "--cron", "0 17 * * 5", "--kind", "prompt", "--action", "draft weekly report", "--owner", "wayne", "--catch-up", "one", "--catch-up-window", "60"],
		store,
	);
	// Add another job and runtime state on weekly-status-report to verify byte-equal preservation of everything else
	await inbox(["schedule", "add", "other-job", "--every", "5", "--kind", "shell", "--action", '["true"]'], store);
	const listWithState = jobs.readJobs(store);
	const wsr = jobs.findJob(listWithState, "weekly-status-report");
	wsr.last = { status: "ok", at: "2026-11-06 17:00", detail: "sent" };
	wsr.last_ok = "2026-11-06 17:00";
	wsr.fires = 4;
	seedJobs(store, listWithState);
	const beforeJobs = structuredClone(jobs.readJobs(store));
	const beforeYaml = readFileSync(join(dir, "rules.yaml"), "utf8");

	await inbox(["schedule", "set", "weekly-status-report", "--catch-up-window", "180"], store);
	const afterJobs = jobs.readJobs(store);
	const afterWsr = jobs.findJob(afterJobs, "weekly-status-report");
	strictEqual(afterWsr.catch_up_window, 180);
	jobs.findJob(beforeJobs, "weekly-status-report").catch_up_window = 180;
	deepStrictEqual(afterJobs, beforeJobs);

	const afterYaml = readFileSync(join(dir, "rules.yaml"), "utf8");
	strictEqual(afterYaml, beforeYaml.replace("catch_up_window: 60", "catch_up_window: 180"));
	strictEqual(jobs.findJob(YAML.parse(afterYaml).schedule, "weekly-status-report").catch_up_window, 180);
	// Reject invalid schedule add / set combinations
	await rejects(() => inbox(["schedule", "add", "bad-cu", "--every", "5", "--kind", "shell", "--action", '["true"]', "--catch-up", "skip"], store), /cron jobs only/);
	await rejects(() => inbox(["schedule", "set", "other-job", "--catch-up-window", "30"], store), /cron jobs only/);
	await rejects(() => inbox(["schedule", "set", "weekly-status-report"], store), /nothing to set/);
});

// U18 property: Invariant 5 — cron catch-up policy over generated crons, gaps, windows
await check("U18 property: Invariant 5 over arbitrary cron, gap, catch_up, and catch_up_window", () => {
	const cronArb = fc.constantFrom("*/15 * * * *", "0 * * * *", "30 9 * * *", "0 17 * * 5", "15 */3 * * *");
	fc.assert(
		fc.property(
			cronArb,
			fc.integer({ min: 0, max: 1440 }),
			fc.integer({ min: 0, max: 600 }),
			fc.constantFrom(undefined, "one", "skip"),
			fc.constantFrom(undefined, 30, 120, 180, 300),
			(cronExpr, startOffsetMin, gapMin, catchUp, catchUpWindow) => {
				const d = mkdtempSync(join(tmpdir(), "inbox-u18-"));
				try {
					const s = openStore(d, "alfred", d);
					writeFileSync(join(d, "rules.yaml"), "github:\n  acme:\n    - action: ignore\n");
					const seed = new Date(at("2026-11-10 00:00").getTime() + startOffsetMin * 60_000);
					const baseJob = {
						name: "cj",
						enabled: true,
						cron: cronExpr,
						action: { kind: "shell", argv: ["true"] },
						...(catchUp !== undefined ? { catch_up: catchUp } : {}),
						...(catchUpWindow !== undefined ? { catch_up_window: catchUpWindow } : {}),
					};
					const firstDue = jobs.nextFire(baseJob, seed);
					baseJob.next_fire = stamp(firstDue);
					seedJobs(s, [baseJob]);

					const tickAt = new Date(firstDue.getTime() + gapMin * 60_000);
					const choices = jobs.dueJobs([baseJob], tickAt);
					strictEqual(choices.length, 1);
					const choice = choices[0];

					if (gapMin <= 1) {
						strictEqual(choice.fire, "run");
					} else if (catchUp === "skip") {
						strictEqual(choice.fire, "advance");
						const fire = jobs.prepareFire(s, "cj", baseJob.next_fire, "advance", tickAt);
						strictEqual(fire, undefined);
						strictEqual(archived(s).length, 0);
						ok(at(jobs.readJobs(s)[0].next_fire).getTime() > tickAt.getTime());
					} else {
						const slot = jobs.latestCronMatch(cronExpr, tickAt);
						const win = catchUpWindow ?? 120;
						const ageMin = (tickAt.getTime() - slot.getTime()) / 60_000;
						if (ageMin <= win) {
							strictEqual(choice.fire, "run");
							const fire = jobs.prepareFire(s, "cj", baseJob.next_fire, "run", tickAt);
							strictEqual(fire, stamp(slot).replace(" ", "T").replaceAll(":", ""));
							const res = jobs.settle(s, "cj", fire, tickAt, { action: "notify", status: "ok", detail: "ok", text: "ok" });
							ok(!res.startsWith("skipped:"));
							ok(at(jobs.readJobs(s)[0].next_fire).getTime() > tickAt.getTime());
						} else {
							strictEqual(choice.fire, "missed");
							const fire = jobs.prepareFire(s, "cj", baseJob.next_fire, "missed", tickAt);
							strictEqual(fire, undefined);
							// baseJob is not quiet: the miss is one live notify row, and no silent archived log row
							const notices = live(s).filter((r) => r.key === `schedule:cj:missed:${stamp(slot)}`);
							strictEqual(notices.length, 1);
							strictEqual(notices[0].action, "notify");
							strictEqual(notices[0].subject, `cj missed ${stamp(slot)}`);
							strictEqual(archived(s).length, 0);
							strictEqual(jobs.readJobs(s)[0].last.status, "missed");
							ok(at(jobs.readJobs(s)[0].next_fire).getTime() > tickAt.getTime());
						}
					}
				} finally {
					rmSync(d, { recursive: true, force: true });
				}
			},
		),
		{ numRuns: 80 },
	);
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
