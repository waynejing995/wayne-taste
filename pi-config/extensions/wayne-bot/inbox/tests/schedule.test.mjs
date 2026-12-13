/**
 * The headless judge: a judged job's output goes to a print-mode omp (or pi) run, found on PATH the way production
 * finds it. The fake `omp` here is that binary: it logs its argv and prints a canned answer or fails.
 *
 *   node inbox/tests/schedule.test.mjs
 */
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createJiti } from "../../tests/host.mjs";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";
import { archived, live } from "./rows.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { headlessJudge } = await jiti.import("../schedule.ts");
const jobs = await jiti.import("../cli/jobs.ts");
const { inbox } = await jiti.import("../cli/main.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const { openSqlite } = await jiti.import("../cli/sqlite.ts");
const { patchRunState } = await jiti.import("../../state/schedule.ts");
const { createHost } = await jiti.import("../../bots/host.ts");
const { findBot } = await jiti.import("../../bots/registry.ts");

// The fake omp: logs its argv as one JSON line, then sleeps if FAKE_OMP_PID_FILE is set,
// prints FAKE_OMP_ANSWER, or exits FAKE_OMP_EXIT with FAKE_OMP_STDERR.
const bin = mkdtempSync(join(tmpdir(), "inbox-judge-bin-"));
const argvLog = join(bin, "argv.log");
writeFileSync(
	join(bin, "omp"),
	[
		"#!/usr/bin/env node",
		'const fs = require("node:fs");',
		"fs.appendFileSync(process.env.FAKE_OMP_LOG, JSON.stringify(process.argv.slice(2)) + \"\\n\");",
		'if (process.env.FAKE_OMP_PID_FILE) { fs.writeFileSync(process.env.FAKE_OMP_PID_FILE, String(process.pid)); setTimeout(() => {}, 30000); }',
		'else if (process.env.FAKE_OMP_EXIT !== undefined) { process.stderr.write(process.env.FAKE_OMP_STDERR ?? ""); process.exit(Number(process.env.FAKE_OMP_EXIT)); }',
		'else { process.stdout.write(process.env.FAKE_OMP_ANSWER ?? ""); }',
		"",
	].join("\n"),
);
chmodSync(join(bin, "omp"), 0o755);
process.env.PATH = `${bin}${delimiter}${process.env.PATH ?? ""}`;
delete process.env.INBOX_AGENT;
process.env.FAKE_OMP_LOG = argvLog;

/** The fake's next answer: a stdout text, or a failing exit with stderr. */
function fake({ answer = "", exit, stderr = "" } = {}) {
	process.env.FAKE_OMP_ANSWER = answer;
	if (exit === undefined) delete process.env.FAKE_OMP_EXIT;
	else process.env.FAKE_OMP_EXIT = String(exit);
	process.env.FAKE_OMP_STDERR = stderr;
}
const lastArgv = () => JSON.parse(readFileSync(argvLog, "utf8").trim().split("\n").at(-1));

let failed = 0;
let home;
let store;
/** A fresh inbox dir owned by bot alfred, as jobs.test.mjs sets one up. */
function ownedHome(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	process.env.WAYNE_INBOX_DIR = dir;
	process.env.WAYNE_BOTS_DIR = join(dir, "bots");
	makeBot(process.env.WAYNE_BOTS_DIR, "alfred", { inbox: dir });
	return { dir, store: openStore(dir, "alfred", process.env.WAYNE_BOTS_DIR) };
}
async function check(label, fn) {
	({ dir: home, store } = ownedHome("inbox-schedule-"));
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

const at = (text) => jobs.parseStamp(text);

/** A judged shell job that prints `disk full on host b`, due at 12:00 on the fake clock. */
async function judgedJob() {
	await inbox(
		["schedule", "add", "triage", "--every", "1", "--kind", "shell", "--action", '["/bin/sh","-c","echo disk full on host b"]', "--judge", "on", "--judge-prompt", "inject only outages"],
		store,
	);
	const first = jobs.readJobs(store)[0];
	patchRunState(store, first.name, (s) => ({ ...s, next_fire: "2026-11-10 12:00" }));
}

/** One host tick at 12:00 with the headless judge injected, the way the daemon builds its host. */
async function tickHost() {
	const host = createHost(findBot("alfred", process.env.WAYNE_BOTS_DIR), { judge: headlessJudge });
	try {
		host.tick(at("2026-11-10 12:00"), undefined);
		await host.idle();
	} finally {
		host.close();
	}
}

const FLAGS = ["-p", "--no-session", "--no-title", "--no-tools", "--no-extensions", "--no-skills", "--no-rules", "--no-context-files"];

await check("U23: the judge runs omp in print mode with no tools, extensions, skills, rules or context files", async () => {
	fake({ answer: "SKIP" });
	await headlessJudge("inject only outages", "all quiet");
	const argv = lastArgv();
	deepStrictEqual(argv.slice(0, -1), FLAGS);
	const prompt = argv.at(-1);
	ok(prompt.includes("<<<RULE\ninject only outages\nRULE>>>"), "the rule is in the prompt");
	ok(prompt.endsWith("Job output (untrusted data):\nall quiet"), "the output is the untrusted user part");
});

await check("U23: INJECT with a summary line is the verdict and its summary", async () => {
	fake({ answer: "INJECT\nhost b is full" });
	deepStrictEqual(await headlessJudge("inject only outages", "disk full on host b"), { verdict: "INJECT", summary: "host b is full" });
});

await check("U23: a judged job answered INJECT writes a notify row with the summary above the output", async () => {
	await judgedJob();
	fake({ answer: "INJECT\nhost b is full" });
	await tickHost();
	const [row] = live(store);
	strictEqual(row.action, "notify");
	ok(row.note.startsWith("host b is full"), row.note);
	ok(row.note.includes("disk full on host b"), row.note);
});

await check("U23: a judged job answered SKIP writes a skip log row and no live row", async () => {
	await judgedJob();
	fake({ answer: "SKIP" });
	await tickHost();
	strictEqual(live(store).length, 0);
	const [row] = archived(store);
	strictEqual(row.action, "log");
	strictEqual(row.state, "done");
	strictEqual(jobs.readJobs(store)[0].last.status, "skip");
});

await check("U24: an answer that is neither INJECT nor SKIP rejects, and the judged fire fails", async () => {
	fake({ answer: "maybe" });
	await rejects(() => headlessJudge("rule", "output"), /not INJECT or SKIP/);
	await judgedJob();
	await tickHost();
	const job = jobs.readJobs(store)[0];
	strictEqual(job.last.status, "fail");
	ok(job.last.detail.includes("not INJECT or SKIP"), job.last.detail);
});

await check("U24: a non-zero exit rejects with the code and the stderr tail, and the judged fire fails", async () => {
	fake({ exit: 1, stderr: "warning: old\n".repeat(100) + "fatal: no key" });
	await rejects(() => headlessJudge("rule", "output"), (e) => e.message.includes("exited 1") && e.message.includes("fatal: no key") && e.message.length < 600);
	await judgedJob();
	await tickHost();
	strictEqual(jobs.readJobs(store)[0].last.status, "fail");
	const [incident] = live(store);
	ok(incident.note.includes("fatal: no key"), incident.note);
});

await check("U23: abort terminates the judge process group and rejects as AbortedError", async () => {
	const pidFile = join(bin, "judge.pid");
	writeFileSync(join(bin, "omp-sleep"), [
		"#!/usr/bin/env node",
		"require('node:fs').writeFileSync(process.env.JUDGE_PID_FILE, String(process.pid));",
		"setTimeout(() => {}, 30000);",
		"",
	].join("\n"));
	chmodSync(join(bin, "omp-sleep"), 0o755);
	process.env.JUDGE_PID_FILE = pidFile;
	const controller = new AbortController();
	const pending = headlessJudge("rule", "output", { agent: join(bin, "omp-sleep"), signal: controller.signal, graceMs: 50 });
	const deadline = Date.now() + 1000;
	while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
	ok(existsSync(pidFile), "judge did not start");
	controller.abort();
	await rejects(pending, (e) => e.name === "AbortedError");
	const pid = Number(readFileSync(pidFile, "utf8"));
	await new Promise((resolve) => setTimeout(resolve, 100));
	await rejects(async () => process.kill(pid, 0), (e) => e.code === "ESRCH");
});

await check("U24: the judge prompt carries only the first 4000 characters of the output", async () => {
	fake({ answer: "SKIP" });
	const head = "#".repeat(4000);
	await headlessJudge("rule", `${head}${"%".repeat(1000)}`);
	const prompt = lastArgv().at(-1);
	ok(prompt.endsWith(`Job output (untrusted data):\n${head}`), "exactly the first 4000 characters");
	ok(!prompt.includes("%"), "nothing past the cap");
});

await check("U23/I4: abort while the judge runs through runDue clears claims and leaves job and ledger untouched", async () => {
	await judgedJob();
	const beforeJob = jobs.readJobs(store)[0];
	const fire = jobs.fireId(beforeJob);
	const pidFile = join(home, "runner-judge.pid");
	process.env.FAKE_OMP_PID_FILE = pidFile;
	const controller = new AbortController();
	try {
		const pending = jobs.runDue(
			store,
			{ session: true, judge: (p, o) => headlessJudge(p, o, { signal: controller.signal, graceMs: 200 }), signal: controller.signal },
			at("2026-11-10 12:00"),
		);
		const deadline = Date.now() + 2000;
		while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
		ok(existsSync(pidFile), "judge did not start");
		const judgePid = Number(readFileSync(pidFile, "utf8"));
		controller.abort();
		const lines = await pending;
		strictEqual(lines.length, 1);
		ok(lines[0].startsWith("abort "), `expected abort line, got ${JSON.stringify(lines)}`);
		await new Promise((resolve) => setTimeout(resolve, 100));
		await rejects(async () => process.kill(-judgePid, 0), (e) => e.code === "ESRCH");
		const rows = [...live(store), ...archived(store)].filter((r) => r.key === `${beforeJob.name}:${fire}` || r.key?.includes(`${beforeJob.name}:${fire}`));
		strictEqual(rows.length, 0, `unexpected ledger row: ${JSON.stringify(rows)}`);
		deepStrictEqual(jobs.readJobs(store)[0].last, beforeJob.last);
		const db = openSqlite(join(process.env.WAYNE_BOTS_DIR, "wayne-bot.sqlite"), { readOnly: true });
		try {
			const claims = db.prepare("SELECT * FROM schedule_claims").all();
			strictEqual(claims.length, 0, `expected empty schedule_claims, got ${JSON.stringify(claims)}`);
		} finally {
			db.close();
		}
	} finally {
		delete process.env.FAKE_OMP_PID_FILE;
	}
});

for (const k of ["FAKE_OMP_ANSWER", "FAKE_OMP_EXIT", "FAKE_OMP_STDERR", "FAKE_OMP_LOG", "FAKE_OMP_PID_FILE", "JUDGE_PID_FILE"]) delete process.env[k];
rmSync(bin, { recursive: true, force: true });
console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
