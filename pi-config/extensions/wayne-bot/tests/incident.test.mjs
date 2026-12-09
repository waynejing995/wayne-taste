/**
 * Incident rows, exponential backoff, recovery auto-close, and settle claim re-check (U12, U13, U14, U44).
 *
 *   node tests/incident.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const jobs = await jiti.import("../inbox/cli/jobs.ts");
const { stamp } = await jiti.import("../inbox/cli/ledger.ts");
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
	const dir = mkdtempSync(join(tmpdir(), "inbox-incident-"));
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

// U12: 6 failures -> 1 success -> 2nd failure streak
await check("U12: 6 failures keep one incident row with backoff 1,1,1,2,4m, then close and recover, and re-open on a 2nd streak", async (dir, store) => {
	seedJobs(store, [
		{
			name: "probe",
			enabled: true,
			every: 1,
			owner: "wayne",
			quiet: true,
			fires: 0,
			next_fire: "2026-11-10 12:00",
			action: { kind: "shell", argv: ["sh", "-c", `if [ -f "${dir}/fail" ]; then echo "err-$(cat ${dir}/fail)" >&2; exit 1; fi; echo ok`] },
		},
	]);

	// Simulate delivery cursor tracking so we prove fires 2-6 produce no new row / card.
	let cursor = 0;
	const newCardIds = () => {
		const fresh = live(store).filter((r) => Number(r.id) > cursor && (r.action === "notify" || r.action === "do"));
		if (fresh.length) cursor = Math.max(...fresh.map((r) => Number(r.id)));
		return fresh.map((r) => r.id);
	};

	const firedAt = [];
	const start = at("2026-11-10 12:00").getTime();
	for (let m = 0; m <= 20; m++) {
		const now = new Date(start + m * 60_000);
		if (firedAt.length < 6) {
			writeFileSync(join(dir, "fail"), String(firedAt.length + 1));
		} else {
			rmSync(join(dir, "fail"), { force: true });
		}
		const lines = await jobs.runDue(store, { session: false }, now);
		if (lines.length) {
			firedAt.push(stamp(now));
			if (firedAt.length === 1) {
				strictEqual(live(store).length, 1);
				strictEqual(live(store)[0].key, "incident:probe");
				strictEqual(live(store)[0].action, "notify");
				strictEqual(live(store)[0].first_seen, "2026-11-10 12:00");
				strictEqual(jobs.readJobs(store)[0].incident_row, live(store)[0].id);
				deepStrictEqual(newCardIds(), [live(store)[0].id]);
			} else if (firedAt.length <= 6) {
				const k = firedAt.length;
				strictEqual(live(store).length, 1, `fire ${k} creates no new row`);
				deepStrictEqual(newCardIds(), [], `fire ${k} pushes no new card`);
				const row = live(store)[0];
				strictEqual(row.key, "incident:probe");
				ok(row.note.startsWith(`failing ×${k} since 2026-11-10 12:00:`), row.note);
				ok(row.note.includes(`err-${k}`), row.note);
				const j = jobs.readJobs(store)[0];
				strictEqual(j.streak, k);
				strictEqual(j.incident_row, row.id);
				ok((await inbox(["schedule", "ls"], store)).includes(`streak ${k}`));
				ok(jobs.widgetLines(store)[0].includes(`streak ${k}`));
			}
		}
		if (firedAt.length === 7) break;
	}

	// Fire timestamps: 12:00, 12:01 (+1), 12:02 (+1), 12:03 (+1), 12:05 (+2), 12:09 (+4), then 12:17 (recovery)
	const gaps = [];
	for (let i = 1; i < 6; i++) {
		gaps.push((at(firedAt[i]).getTime() - at(firedAt[i - 1]).getTime()) / 60_000);
	}
	deepStrictEqual(gaps, [1, 1, 1, 2, 4]);
	strictEqual(firedAt[6], "2026-11-10 12:17");

	// Recovery closes incident:probe and adds one "probe recovered" notify row
	const openRows = live(store);
	const closedRows = archived(store);
	strictEqual(openRows.length, 1);
	strictEqual(openRows[0].action, "notify");
	strictEqual(openRows[0].subject, "probe recovered");
	strictEqual(openRows[0].key, "recovered:probe:2026-11-10T1217");
	strictEqual(closedRows.length, 1);
	strictEqual(closedRows[0].key, "incident:probe");
	strictEqual(closedRows[0].state, "done");
	strictEqual(closedRows[0].note, "recovered after 6 failures");

	const recoveredJob = jobs.readJobs(store)[0];
	strictEqual(recoveredJob.streak, undefined);
	strictEqual(recoveredJob.backoff_until, undefined);
	strictEqual(recoveredJob.incident_row, undefined);
	ok(!readFileSync(join(dir, "rules.yaml"), "utf8").includes("incident_row"));

	// Second failure streak opens a new incident:probe row (not deduped against archived one)
	writeFileSync(join(dir, "fail"), "again");
	const nextAt = at(recoveredJob.next_fire);
	const lines2 = await jobs.runDue(store, { session: false }, nextAt);
	ok(lines2[0].startsWith("fail probe "));
	const open2 = live(store).filter((r) => r.key === "incident:probe");
	strictEqual(open2.length, 1);
	ok(open2[0].id !== closedRows[0].id, "second streak opens a distinct row id");
	strictEqual(jobs.readJobs(store)[0].incident_row, open2[0].id);
});

// U12 / claim re-check: settle() with stale fire writes nothing
await check("settle() with stale fire returns skipped and writes nothing", (_dir, store) => {
	seedJobs(store, [
		{ name: "j", enabled: true, every: 1, next_fire: "2026-11-10 12:05", action: { kind: "shell", argv: ["true"] } },
	]);
	const out = jobs.settle(store, "j", "2026-11-10T1200", at("2026-11-10 12:00"), {
		action: "notify",
		status: "fail",
		detail: "boom",
		text: "",
		error: "boom",
	});
	strictEqual(out, "skipped: fire moved");
	strictEqual(live(store).length, 0);
	strictEqual(archived(store).length, 0);
	strictEqual(jobs.readJobs(store)[0].next_fire, "2026-11-10 12:05");
	strictEqual(jobs.readJobs(store)[0].streak, undefined);
});

// U13: property test — Invariant 1 (N >= 1 failures + 1 success => exactly 2 rows)
await check("U13 property: N>=1 failures then 1 success produces exact 2 rows (open+archive) regardless of kind/quiet", () => {
	const crons = ["*/5 * * * *", "0 * * * *", "30 9 * * *", "0 8 * * 1-5"];
	fc.assert(
		fc.property(
			fc.boolean(),
			fc.boolean(),
			fc.integer({ min: 1, max: 30 }),
			fc.constantFrom(...crons),
			fc.integer({ min: 1, max: 12 }),
			(useEvery, quiet, everyMin, cronExpr, failCount) => {
				const d = mkdtempSync(join(tmpdir(), "inbox-u13-"));
				try {
					const s = openStore(d, "alfred", d);
					writeFileSync(join(d, "rules.yaml"), "github:\n  acme:\n    - action: ignore\n");
					const base = at("2026-11-10 10:00");
					const job = {
						name: "propjob",
						enabled: true,
						quiet,
						fires: 0,
						action: { kind: "shell", argv: ["true"] },
						...(useEvery ? { every: everyMin } : { cron: cronExpr }),
					};
					job.next_fire = stamp(jobs.nextFire(job, base));
					seedJobs(s, [job]);

					for (let i = 0; i < failCount; i++) {
						const cur = jobs.readJobs(s)[0];
						const fireAt = at(cur.next_fire);
						const fire = jobs.fireId(cur);
						jobs.settle(s, "propjob", fire, fireAt, {
							action: "notify",
							status: "fail",
							detail: `fail-${i}`,
							text: "",
							error: `err-${i}`,
						});
					}
					const cur = jobs.readJobs(s)[0];
					const winAt = at(cur.next_fire);
					jobs.settle(s, "propjob", jobs.fireId(cur), winAt, {
						action: "notify",
						status: "ok",
						detail: "ok",
						text: "ok",
					});

					const all = [...live(s), ...archived(s)];
					strictEqual(all.length, 2, `expected 2 rows, got ${all.length}`);
					const inc = archived(s).filter((r) => r.key === "incident:propjob" && r.state === "done");
					const rec = live(s).filter((r) => r.subject === "propjob recovered" && r.action === "notify");
					strictEqual(inc.length, 1);
					strictEqual(rec.length, 1);
					strictEqual(inc[0].note, `recovered after ${failCount} failures`);
				} finally {
					rmSync(d, { recursive: true, force: true });
				}
			},
		),
		{ numRuns: 40 },
	);
});

// U14: property test — Invariant 6 (backoff_until - fire <= 60 min, enabled stays true)
await check("U14 property: backoffUntil - fire <= 60 min for any period P>=1 and streak 1-50, and job stays enabled", () => {
	const crons = ["* * * * *", "*/5 * * * *", "*/15 * * * *", "0 * * * *", "0 */4 * * *", "0 9 * * *"];
	fc.assert(
		fc.property(
			fc.boolean(),
			fc.integer({ min: 1, max: 300 }),
			fc.constantFrom(...crons),
			fc.integer({ min: 1, max: 50 }),
			fc.integer({ min: 0, max: 1440 }),
			(useEvery, everyMin, cronExpr, streak, offsetMin) => {
				const fireAt = new Date(at("2026-11-10 00:00").getTime() + offsetMin * 60_000);
				const job = {
					name: "bjob",
					enabled: true,
					streak,
					action: { kind: "shell", argv: ["true"] },
					...(useEvery ? { every: everyMin } : { cron: cronExpr }),
				};
				const p = jobs.period(job, fireAt);
				ok(p >= 1, `period must be >= 1, got ${p}`);
				const until = jobs.backoffUntil(job, fireAt);
				if (streak < 3) {
					strictEqual(until, undefined);
				} else {
					ok(until instanceof Date);
					const diffMin = (until.getTime() - fireAt.getTime()) / 60_000;
					ok(diffMin >= 1 && diffMin <= 60, `backoff ${diffMin}m exceeded 60m`);
				}
			},
		),
		{ numRuns: 100 },
	);

	// Real 20-failure sequence never disables the job and keeps backoff <= 60 min
	const d = mkdtempSync(join(tmpdir(), "inbox-u14-seq-"));
	try {
		const s = openStore(d, "alfred", d);
		writeFileSync(join(d, "rules.yaml"), "github:\n  acme:\n    - action: ignore\n");
		seedJobs(s, [{ name: "stay-on", enabled: true, every: 1, next_fire: "2026-11-10 12:00", action: { kind: "shell", argv: ["true"] } }]);
		for (let i = 0; i < 20; i++) {
			const j = jobs.readJobs(s)[0];
			const t = at(j.backoff_until && at(j.backoff_until) > at(j.next_fire) ? j.backoff_until : j.next_fire);
			const fire = jobs.prepareFire(s, "stay-on", j.next_fire, "run", t);
			jobs.settle(s, "stay-on", fire, t, { action: "notify", status: "fail", detail: "x", text: "", error: "x" });
			const after = jobs.readJobs(s)[0];
			strictEqual(after.enabled, true);
			if (after.backoff_until) {
				const gap = (at(after.backoff_until).getTime() - t.getTime()) / 60_000;
				ok(gap <= 60, `step ${i + 1} gap ${gap}m > 60m`);
			}
		}
	} finally {
		rmSync(d, { recursive: true, force: true });
	}
});

// U44: only a confirmed completed run (ok, or judge SKIP after the job ran) closes an incident; DISPATCHED does not
const seedIncident = (store, name) => {
	seedJobs(store, [
		{ name, enabled: true, every: 1, owner: "wayne", next_fire: "2026-11-10 12:00", action: { kind: "shell", argv: ["true"] } },
	]);
	for (let i = 1; i <= 2; i++) {
		const j = jobs.readJobs(store)[0];
		jobs.settle(store, name, jobs.fireId(j), at(j.next_fire), { action: "notify", status: "fail", detail: `e${i}`, text: "", error: `e${i}` });
	}
};
// `schedule finish` reads the real clock, so make the job due one minute before now before each finish.
const pastDue = (store, name) => {
	const j = jobs.readJobs(store).find((r) => r.name === name);
	j.next_fire = stamp(new Date(jobs.parseStamp(stamp(new Date())).getTime() - 60_000));
	seedJobs(store, jobs.readJobs(store).map((r) => (r.name === name ? j : r)));
};

await check("U44: DISPATCHED leaves an open incident untouched; a following ok run closes it", async (dir, store) => {
	seedIncident(store, "u44a");
	const seeded = jobs.readJobs(store)[0];
	strictEqual(seeded.streak, 2);
	strictEqual(seeded.backoff_until, undefined);
	const incident = live(store).find((r) => r.key === "incident:u44a");
	ok(incident, "seeded an open incident row");
	strictEqual(seeded.incident_row, incident.id);
	ok(incident.note.startsWith("failing ×2 since 2026-11-10 12:00:"), incident.note);

	// DISPATCHED: a prompt card was sent, nothing ran — the incident stays exactly as it was
	pastDue(store, "u44a");
	const dispatchLine = await inbox(["schedule", "finish", "u44a", "--verdict", "DISPATCHED", "--output", "prompt card sent"], store);
	ok(dispatchLine.startsWith("dispatched u44a "), dispatchLine);
	const afterDispatch = jobs.readJobs(store)[0];
	strictEqual(afterDispatch.streak, 2, "streak unchanged by DISPATCHED");
	strictEqual(afterDispatch.backoff_until, undefined, "backoff_until unchanged by DISPATCHED");
	strictEqual(afterDispatch.incident_row, incident.id, "incident_row unchanged by DISPATCHED");
	const rowsAfterDispatch = live(store);
	const stillOpen = rowsAfterDispatch.find((r) => r.id === incident.id);
	ok(stillOpen, "incident row still open after DISPATCHED");
	strictEqual(stillOpen.note, incident.note, "incident note unchanged by DISPATCHED");
	strictEqual(archived(store).filter((r) => r.key === "incident:u44a").length, 0, "nothing archived by DISPATCHED");
	ok(!rowsAfterDispatch.some((r) => r.subject === "u44a recovered"), "no recovered row after DISPATCHED");

	// ok on a completed run closes the row and writes one recovered row
	pastDue(store, "u44a");
	const okLine = await inbox(["schedule", "finish", "u44a", "--output", "ok"], store);
	ok(okLine.startsWith("ok u44a "), okLine);
	const afterOk = jobs.readJobs(store)[0];
	strictEqual(afterOk.streak, undefined);
	strictEqual(afterOk.backoff_until, undefined);
	strictEqual(afterOk.incident_row, undefined);
	strictEqual(live(store).filter((r) => r.subject === "u44a recovered").length, 1, "exactly one recovered row");
	const closed = archived(store).filter((r) => r.key === "incident:u44a");
	strictEqual(closed.length, 1);
	strictEqual(closed[0].state, "done");
	strictEqual(closed[0].note, "recovered after 2 failures");
});

await check("U44: a judge SKIP on a completed run also recovers", async (dir, store) => {
	seedIncident(store, "u44b");
	const seeded = jobs.readJobs(store)[0];
	strictEqual(seeded.streak, 2);
	const incident = live(store).find((r) => r.key === "incident:u44b");
	strictEqual(seeded.incident_row, incident.id);

	pastDue(store, "u44b");
	const skipLine = await inbox(["schedule", "finish", "u44b", "--verdict", "SKIP", "--output", "nothing to do"], store);
	ok(skipLine.startsWith("skip u44b "), skipLine);
	const afterSkip = jobs.readJobs(store)[0];
	strictEqual(afterSkip.streak, undefined);
	strictEqual(afterSkip.backoff_until, undefined);
	strictEqual(afterSkip.incident_row, undefined);
	strictEqual(live(store).filter((r) => r.subject === "u44b recovered").length, 1, "one recovered row");
	const closed = archived(store).filter((r) => r.key === "incident:u44b");
	strictEqual(closed.length, 1, "incident closed by the judge SKIP");
	strictEqual(closed[0].state, "done");
	strictEqual(closed[0].note, "recovered after 2 failures");
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
