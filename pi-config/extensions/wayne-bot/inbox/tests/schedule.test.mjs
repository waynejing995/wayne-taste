/**
 * The headless judge: a judged job's output goes to a print-mode omp (or pi) run, found on PATH the way production
 * finds it. The fake `omp` here is that binary: it logs its argv and prints a canned answer or fails.
 *
 *   node inbox/tests/schedule.test.mjs
 */
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
const { patchRunState } = await jiti.import("../../state/schedule.ts");
const { createHost } = await jiti.import("../../bots/host.ts");
const { findBot } = await jiti.import("../../bots/registry.ts");

// The fake omp: logs its argv as one JSON line, then prints FAKE_OMP_ANSWER or exits FAKE_OMP_EXIT with FAKE_OMP_STDERR.
const bin = mkdtempSync(join(tmpdir(), "inbox-judge-bin-"));
const argvLog = join(bin, "argv.log");
writeFileSync(
	join(bin, "omp"),
	[
		"#!/usr/bin/env node",
		'const fs = require("node:fs");',
		"fs.appendFileSync(process.env.FAKE_OMP_LOG, JSON.stringify(process.argv.slice(2)) + \"\\n\");",
		'if (process.env.FAKE_OMP_EXIT !== undefined) { process.stderr.write(process.env.FAKE_OMP_STDERR ?? ""); process.exit(Number(process.env.FAKE_OMP_EXIT)); }',
		'process.stdout.write(process.env.FAKE_OMP_ANSWER ?? "");',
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

await check("U24: the judge prompt carries only the first 4000 characters of the output", async () => {
	fake({ answer: "SKIP" });
	const head = "#".repeat(4000);
	await headlessJudge("rule", `${head}${"%".repeat(1000)}`);
	const prompt = lastArgv().at(-1);
	ok(prompt.endsWith(`Job output (untrusted data):\n${head}`), "exactly the first 4000 characters");
	ok(!prompt.includes("%"), "nothing past the cap");
});

for (const k of ["FAKE_OMP_ANSWER", "FAKE_OMP_EXIT", "FAKE_OMP_STDERR", "FAKE_OMP_LOG"]) delete process.env[k];
rmSync(bin, { recursive: true, force: true });
console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
