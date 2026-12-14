/**
 * Scheduled jobs through the TS CLI: register, fire into the ledger, judge, remove. Ported from test_schedule.py.
 *
 *   node inbox/tests/jobs.test.mjs
 */
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti, PI } from "../../tests/host.mjs";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";
import { archived, live } from "./rows.mjs";
import YAML from "yaml";

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});
const { inbox } = await jiti.import("../cli/main.ts");
const jobs = await jiti.import("../cli/jobs.ts");
const { stamp } = await jiti.import("../cli/ledger.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const { getCursor } = await jiti.import("../../state/cursors.ts");
const { patchRunState, RUN_FIELDS } = await jiti.import("../../state/schedule.ts");
const { receiptInstructions } = await jiti.import("../cli/digest.ts");
const { createHost } = await jiti.import("../../bots/host.ts");
const { findBot } = await jiti.import("../../bots/registry.ts");

// A prompt job's agent: prints its prompt, so the job's output is the prompt text.
const bin = mkdtempSync(join(tmpdir(), "inbox-agent-"));
const agent = join(bin, "echo-agent");
writeFileSync(agent, '#!/usr/bin/env bash\nprintf "%s\\n" "${@: -1}"\n');
chmodSync(agent, 0o755);
process.env.INBOX_AGENT = agent;

let failed = 0;
let home;
let store;
/** A fresh inbox dir owned by bot alfred: its profile sits under `<dir>/bots`, the root the CLI and the children read. */
function ownedHome(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	process.env.WAYNE_INBOX_DIR = dir;
	process.env.WAYNE_BOTS_DIR = join(dir, "bots");
	makeBot(process.env.WAYNE_BOTS_DIR, "alfred", { inbox: dir });
	return { dir, store: openStore(dir, "alfred", process.env.WAYNE_BOTS_DIR) };
}
async function check(label, fn) {
	({ dir: home, store } = ownedHome("inbox-jobs-"));
	writeFileSync(join(home, "rules.yaml"), "github:\n  acme:\n    - when: {review: requested}\n      action: notify\n      tag: pr\n");
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

const at = (text) => jobs.parseStamp(text);
const rows = () => live(store);
const run = (...args) => inbox(args, store);
function seedJobs(target, list) {
	jobs.writeJobs(target, list.map(jobs.jobDefinition));
	for (const j of list) {
		const state = {};
		for (const k of RUN_FIELDS) {
			if (j[k] !== undefined) state[k] = j[k];
		}
		patchRunState(target, j.name, () => state);
	}
}
function dueAt(next) {
	const first = jobs.readJobs(store)[0];
	patchRunState(store, first.name, (s) => ({ ...s, next_fire: next }));
}

await check("register, list, remove", async () => {
	ok((await run("schedule", "add", "minute", "--every", "1", "--kind", "prompt", "--action", "hello")).startsWith("added minute next "));
	const listed = await run("schedule", "ls");
	ok(listed.includes("minute  every 1m") && listed.includes("last never") && listed.includes("prompt hello"), listed);
	const rules = readFileSync(join(home, "rules.yaml"), "utf8");
	ok(rules.startsWith("github:\n") && rules.includes("acme"), "the schedule block does not disturb the rules above it");
	await run("schedule", "rm", "minute");
	strictEqual((await run("schedule", "ls")).trim(), "(no scheduled jobs)");
});

await check("a shell job writes one ledger row per fire", async () => {
	await run("schedule", "add", "echo", "--every", "1", "--kind", "shell", "--action", '["echo", "pong"]');
	deepStrictEqual(await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")), [], "not due: the first fire is one interval after registration");
	dueAt("2026-11-10 12:00");
	const lines = await jobs.runDue(store, { session: false }, at("2026-11-10 12:00"));
	ok(lines[0].startsWith("ok echo 2026-11-10T1200"), lines[0]);
	strictEqual(rows().length, 1);
	strictEqual(rows()[0].key, "schedule:echo:2026-11-10T1200");
	strictEqual(rows()[0].action, "notify");
	ok(rows()[0].note.includes("pong"));
	deepStrictEqual(await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")), [], "the fire advanced next_fire");
	strictEqual(rows().length, 1);
});

await check("a quiet job writes no row on success and one on failure", async () => {
	await run("schedule", "add", "hush", "--every", "1", "--kind", "shell", "--action", '["echo", "fine"]', "--quiet");
	dueAt("2026-11-10 12:00");
	ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0].startsWith("ok hush"));
	strictEqual(rows().length, 0);
	strictEqual(jobs.readJobs(store)[0].last_ok, "2026-11-10 12:00");
	const all = jobs.readJobs(store);
	all[0].action = { kind: "shell", argv: ["false"] };
	jobs.writeJobs(store, all.map(jobs.jobDefinition));
	dueAt("2026-11-10 12:05");
	ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:05")))[0].startsWith("fail hush"));
	strictEqual(rows().length, 1);
	strictEqual(rows()[0].key, "incident:hush");
	strictEqual(rows()[0].subject, "hush failing");
	strictEqual(jobs.readJobs(store)[0].last_ok, "2026-11-10 12:00", "a failure does not move last_ok");
});

// A Friday 17:00 slot the bot slept through: evaluated two days late, past the 120-minute catch-up window.
const MISSED_SLOT = { cron: "0 17 * * 5", next_fire: "2026-12-11 17:00" };
const LATE_TICK = "2026-12-13 13:46";

await check("a missed cron slot of a job that is not quiet notifies with its name and slot, and advances next_fire", async () => {
	seedJobs(store, [{ name: "weekly", enabled: true, action: { kind: "shell", argv: ["echo", "x"] }, ...MISSED_SLOT }]);
	deepStrictEqual(await jobs.runDue(store, { session: false }, at(LATE_TICK)), ["missed weekly"]);
	strictEqual(rows().length, 1);
	strictEqual(rows()[0].key, "schedule:weekly:missed:2026-12-11 17:00");
	strictEqual(rows()[0].action, "notify");
	strictEqual(rows()[0].subject, "weekly missed 2026-12-11 17:00");
	const job = jobs.readJobs(store)[0];
	strictEqual(job.next_fire, "2026-12-18 17:00");
	deepStrictEqual(job.last, { status: "missed", at: LATE_TICK, detail: "missed 2026-12-11 17:00" });
});

await check("a missed cron slot of a quiet job stays a log row", async () => {
	seedJobs(store, [{ name: "hush", enabled: true, quiet: true, action: { kind: "shell", argv: ["echo", "x"] }, ...MISSED_SLOT }]);
	deepStrictEqual(await jobs.runDue(store, { session: false }, at(LATE_TICK)), ["missed hush"]);
	strictEqual(rows().length, 0, "a quiet miss is not a live row");
	const logged = archived(store).filter((r) => r.key === "schedule:hush:missed:2026-12-11 17:00");
	strictEqual(logged.length, 1);
	strictEqual(logged[0].action, "log");
	strictEqual(jobs.readJobs(store)[0].last.status, "missed");
});

await check("a missed turn slot advances without opening a turn fire", async () => {
	seedJobs(store, [{ name: "brief", enabled: true, action: { kind: "turn", text: "status" }, ...MISSED_SLOT }]);
	deepStrictEqual(await jobs.runDue(store, { session: false }, at(LATE_TICK)), ["missed brief"]);
	const job = jobs.readJobs(store)[0];
	strictEqual(job.turn_fire, undefined);
	strictEqual(job.next_fire, "2026-12-18 17:00");
	strictEqual(job.last.status, "missed");
});

await check("schedule ls shows the missed slot until the next run settles", async () => {
	seedJobs(store, [{ name: "weekly", enabled: true, action: { kind: "shell", argv: ["echo", "x"] }, ...MISSED_SLOT }]);
	await jobs.runDue(store, { session: false }, at(LATE_TICK));
	ok((await run("schedule", "ls")).includes("last missed"), await run("schedule", "ls"));
	const lines = await jobs.runDue(store, { session: false }, at("2026-12-18 17:00"));
	ok(lines[0].startsWith("ok weekly 2026-12-18T1700"), lines[0]);
	ok((await run("schedule", "ls")).includes("last ok"), await run("schedule", "ls"));
});

await check("schedule add rejects --kind tool naming shell, prompt and turn", async () => {
	await rejects(
		() => run("schedule", "add", "x", "--every", "1", "--kind", "tool", "--action", '{"name":"teams_read","args":{}}'),
		(e) => {
			const text = String(e.message ?? e);
			ok(text.includes("shell") && text.includes("prompt") && text.includes("turn"), text);
			return true;
		},
	);
});

await check("a stored tool job fails loud with unknown action and calls no tool", async () => {
	let tools = 0;
	seedJobs(store, [{ name: "peek", enabled: true, every: 1, next_fire: "2026-11-10 12:00", action: { kind: "tool", name: "teams_read", args: {} } }]);
	const lines = await jobs.runDue(store, { session: true, tool: () => { tools++; return "called"; } }, at("2026-11-10 12:00"));
	ok(lines[0].startsWith("fail peek ") && lines[0].includes("unknown action"), lines[0]);
	strictEqual(tools, 0, "no teams_read call");
	strictEqual(rows().some((r) => r.key === "incident:peek"), true);
});

await check("finish records a session's result", async () => {
	await run("schedule", "add", "peek", "--every", "1", "--kind", "prompt", "--action", "check teams");
	dueAt(stamp(new Date(Date.now() - 60_000)));
	ok((await run("schedule", "finish", "peek", "--output", "self-chat — 2 message(s)")).startsWith("ok peek "));
	strictEqual(rows()[0].action, "notify");
	ok(rows()[0].note.includes("2 message(s)"));
});

await check("judge SKIP is recorded as log, not pushed", async () => {
	await run("schedule", "add", "triage", "--every", "1", "--kind", "prompt", "--action", "noise", "--judge", "on", "--judge-prompt", "inject only outages");
	dueAt("2026-11-10 12:00");
	deepStrictEqual(await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")), ["skip triage: needs a live omp or pi session"]);
	const judge = async (prompt, output) => {
		strictEqual(prompt, "inject only outages");
		strictEqual(output, "noise");
		return { verdict: "SKIP", summary: "nothing to report" };
	};
	ok((await jobs.runDue(store, { session: true, judge }, at("2026-11-10 12:00")))[0].startsWith("skip triage"));
	deepStrictEqual(rows(), [], "a log row is not kept live");
	const arch = archived(store);
	strictEqual(arch[0].action, "log");
	strictEqual(arch[0].state, "done");
	strictEqual(jobs.readJobs(store)[0].last.status, "skip");
	ok((await run("schedule", "widget")).includes("last skip"));
});

await check("judge INJECT can summarize", async () => {
	await run("schedule", "add", "triage", "--every", "1", "--kind", "prompt", "--action", "disk full on host b", "--judge", "on", "--judge-prompt", "inject only outages");
	dueAt("2026-11-10 12:01");
	const judge = async () => ({ verdict: "INJECT", summary: "host b is full" });
	ok((await jobs.runDue(store, { session: true, judge }, at("2026-11-10 12:01")))[0].startsWith("ok triage"));
	strictEqual(rows()[0].action, "notify");
	ok(rows()[0].note.startsWith("host b is full"));
});

await check("a failed shell records an incident row", async () => {
	await run("schedule", "add", "bad", "--every", "1", "--kind", "shell", "--action", '["false"]');
	dueAt("2026-11-10 12:00");
	ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0].startsWith("fail bad"));
	strictEqual(jobs.readJobs(store)[0].last.status, "fail");
	strictEqual(rows()[0].key, "incident:bad");
	strictEqual(rows()[0].subject, "bad failing");
});

await check("a prompt job runs the agent with {{since}} filled and keeps the owner", async () => {
	await run("schedule", "add", "ping", "--every", "1", "--kind", "prompt", "--action", "since {{since}}", "--owner", "lin");
	patchRunState(store, "ping", (s) => ({ ...s, next_fire: "2026-11-10 12:00", last_ok: "2026-11-10 11:00" }));
	await jobs.runDue(store, { session: false }, at("2026-11-10 12:00"));
	strictEqual(rows()[0].owner, "lin");
	strictEqual(rows()[0].action, "notify");
	strictEqual(rows()[0].note, "since 2026-11-10 11:00");
});

// The digest tests run the shipped template prompt through a fake agent that does only what that prompt says
// (fixtures/fake-digest-agent.mjs), so they cannot pass unless the real prompt carries the real contract.
const FAKE_DIGEST = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-digest-agent.mjs");
const TEMPLATE_DIGEST = YAML.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "templates", "rules.yaml"), "utf8"), { version: "1.1" }).schedule.find((j) => j.name === "teams-digest");

/** The template digest, enabled and due at `next`, run by the fake agent in `mode`. */
function digestJob(next, extra = {}, mode = "ok") {
	process.env.INBOX_AGENT = FAKE_DIGEST;
	process.env.FAKE_DIGEST_MODE = mode;
	seedJobs(store, [{ ...structuredClone(TEMPLATE_DIGEST), enabled: true, next_fire: next, last_ok: "2026-11-10 10:00", ...extra }]);
}
const digest = () => jobs.readJobs(store)[0];
const gapRows = () => rows().filter((r) => r.action === "do" && r.tag === "ask-wayne");
function restoreAgent() {
	process.env.INBOX_AGENT = agent;
	delete process.env.FAKE_DIGEST_MODE;
}

await check("the shipped digest prompt yields a receipt the runner accepts, and the boundary moves", async () => {
	try {
		digestJob("2026-11-10 12:00");
		const line = (await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0];
		ok(line.startsWith("ok teams-digest"), line);
		strictEqual(digest().last_ok, "2026-11-10 12:00");
		ok(readFileSync(join(home, "facts.md"), "utf8").includes("[endpoint:build-server]"));
		strictEqual(gapRows().length, 0);
	} finally {
		restoreAgent();
	}
});

await check("a digest read whose middle omp elided passes once the agent reads the elided lines", async () => {
	try {
		digestJob("2026-11-10 12:00", {}, "elided");
		const line = (await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0];
		ok(line.startsWith("ok teams-digest"), `${line}\n${rows().map((r) => `${r.subject} | ${r.note}`).join("\n")}`);
		strictEqual(digest().last_ok, "2026-11-10 12:00");
	} finally {
		restoreAgent();
	}
});

for (const mode of ["listelided", "rawafter", "wholeread", "ask", "injected", "paraphrase", "selfid"])
	await check(`a digest run in mode ${mode} is complete and moves the boundary`, async () => {
		try {
			digestJob("2026-11-10 12:00", {}, mode);
			const line = (await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0];
			ok(line.startsWith("ok teams-digest"), `${line}\n${rows().map((r) => `${r.subject} | ${r.note}`).join("\n")}`);
			strictEqual(digest().last_ok, "2026-11-10 12:00");
			if (mode === "ask") ok(rows().some((r) => r.key === "ask-wayne:build-owner" && r.subject === "Who owns the build server?"));
			if (mode === "injected") ok(readFileSync(join(home, "facts.md"), "utf8").includes("$(whoami) && rm -rf /"));
			if (mode === "selfid") ok(readFileSync(join(home, "facts.md"), "utf8").includes("[info:self-note]"));
			if (mode === "paraphrase") ok(readFileSync(join(home, "facts.md"), "utf8").includes("source: teams-digest the weekly ops chat, lin, 11-10 11:00"));
		} finally {
			restoreAgent();
		}
	});

for (const [mode, chat, reason] of [
	["readfail", "Ops", /teams_read failed/],
	["lie", "Ops", /never read/],
	["unknownid", "Ghost", /record for a chat not read: 19:ghost@thread.v2/],
	["factfail", "Ops", /invalid record: fact kind/],
	["badop", "Ops", /invalid record: op must be ask or fact/],
	["badkey", "Ops", /invalid record: key must match/],
	["emptytext", "Ops", /invalid record: text must be non-empty/],
	["toolong", "Ops", /invalid record: text must be a string of at most/],
	["exit", "all chats", /exited 1/],
	["elidedskip", "self-chat", /lines 41-960 .*elided/],
	["listelidedskip", "chat list", /teams_chats output were elided/],
	["tailskip", "self-chat", /lines 1-960 .*elided/],
	["rawone", "self-chat", /lines 41-960 .*elided/],
	["shortread", "self-chat", /lines 41-960 .*elided/],
	["wholeshort", "self-chat", /lines 501-960 .*elided|lines 41-960 .*elided/],
])
	await check(`a digest run in mode ${mode} keeps the old boundary and names ${chat} in a do row`, async () => {
		try {
			digestJob("2026-11-10 12:00", {}, mode);
			const line = (await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0];
			ok(line.startsWith("fail teams-digest"), line);
			strictEqual(digest().last_ok, "2026-11-10 10:00");
			const gap = gapRows().find((r) => r.subject === `Teams digest could not fully read ${chat} since 2026-11-10 10:00`);
			ok(gap && reason.test(gap.note), rows().map((r) => `${r.subject} | ${r.note}`).join("\n"));
		} finally {
			restoreAgent();
		}
	});

await check("a digest prompt without {{receipt}} fails and names the gap", async () => {
	try {
		digestJob("2026-11-10 12:00", { action: { kind: "prompt", text: "Read the watched Teams chats with `limit` 200." } });
		ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0].startsWith("fail teams-digest"));
		strictEqual(digest().last_ok, "2026-11-10 10:00");
		ok(gapRows().some((r) => r.subject.includes("all chats") && r.note.includes("no receipt")));
	} finally {
		restoreAgent();
	}
});

for (const [label, args] of [
	["DISPATCHED", ["--output", "prompt card sent", "--verdict", "DISPATCHED"]],
	["SKIP", ["--output", "nothing new", "--verdict", "SKIP"]],
	["no receipt", ["--output", "teams digest: 0 findings"]],
])
	await check(`schedule finish ${label} on the digest keeps its boundary`, async () => {
		try {
			digestJob(stamp(new Date(Date.now() - 60_000)), { backfill_since: "2026-11-03 10:00" });
			await run("schedule", "finish", "teams-digest", ...args);
			strictEqual(digest().last_ok, "2026-11-10 10:00");
			strictEqual(digest().backfill_since, "2026-11-03 10:00");
		} finally {
			restoreAgent();
		}
	});

await check("schedule finish with the digest's checked event stream moves its boundary", async () => {
	try {
		const old = stamp(new Date(Date.now() - 3600_000));
		digestJob(stamp(new Date(Date.now() - 60_000)), { last_ok: old });
		const prompt = TEMPLATE_DIGEST.action.text.replaceAll("{{since}}", old).replaceAll("{{until}}", stamp(new Date(Date.now() + 120_000))).replaceAll("{{receipt}}", receiptInstructions());
		const stream = execFileSync(FAKE_DIGEST, ["-p", "--mode", "json", prompt], { encoding: "utf8", env: { ...process.env, PATH: `${join(dirname(fileURLToPath(import.meta.url)), "..", "..", "bin")}:${process.env.PATH}` } });
		ok((await run("schedule", "finish", "teams-digest", "--output", stream)).startsWith("ok teams-digest"));
		ok(digest().last_ok > old);
	} finally {
		restoreAgent();
	}
});

await check("a verified digest clears backfill_since in rules.yaml; a failed one keeps it", async () => {
	try {
		digestJob("2026-11-10 12:00", { backfill_since: "2026-11-10 08:00" }, "readfail");
		await jobs.runDue(store, { session: false }, at("2026-11-10 12:00"));
		strictEqual(digest().backfill_since, "2026-11-10 08:00");
		ok(gapRows().some((r) => r.subject.endsWith("since 2026-11-10 08:00")), "the failed run read from the backfill boundary");
		dueAt("2026-11-10 14:00");
		process.env.FAKE_DIGEST_MODE = "ok";
		ok((await jobs.runDue(store, { session: false }, at("2026-11-10 14:00")))[0].startsWith("ok teams-digest"));
		strictEqual(digest().backfill_since, undefined);
		ok(!readFileSync(join(home, "rules.yaml"), "utf8").includes("backfill_since"));
		strictEqual(digest().last_ok, "2026-11-10 14:00");
	} finally {
		restoreAgent();
	}
});

await check("a first digest run that fails retries from the same start, not a day before the retry", async () => {
	try {
		digestJob("2026-11-10 12:00", { last_ok: undefined }, "readfail");
		ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0].startsWith("fail teams-digest"));
		strictEqual(digest().backfill_since, "2026-11-09 12:00", "the first run's start is written before it runs");
		dueAt("2026-11-10 14:00");
		process.env.FAKE_DIGEST_MODE = "ok";
		ok((await jobs.runDue(store, { session: false }, at("2026-11-10 14:00")))[0].startsWith("ok teams-digest"));
		strictEqual(digest().backfill_since, "2026-11-10 12:00", "the retry read the original first day, from 2026-11-09 12:00");
	} finally {
		restoreAgent();
	}
});

await check("schedule exec runs a first digest from a day back and writes nothing to rules.yaml", async () => {
	try {
		digestJob("2026-11-10 12:00", { last_ok: undefined });
		const before = readFileSync(join(home, "rules.yaml"), "utf8");
		await jobs.execAction(store, "teams-digest");
		strictEqual(readFileSync(join(home, "rules.yaml"), "utf8"), before);
	} finally {
		restoreAgent();
	}
});

await check("a digest more than a day behind reads one day per run and catches up", async () => {
	try {
		digestJob("2026-11-10 12:00", { last_ok: "2026-11-08 10:00" });
		ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0].startsWith("ok teams-digest"));
		strictEqual(digest().last_ok, "2026-11-08 10:00", "a window that ends before now is not the present");
		strictEqual(digest().backfill_since, "2026-11-09 10:00");
		strictEqual(digest().next_fire, "2026-11-10 12:01", "the next window runs at the next tick");
		ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:01")))[0].startsWith("ok teams-digest"));
		strictEqual(digest().backfill_since, "2026-11-10 10:00");
		ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:02")))[0].startsWith("ok teams-digest"));
		strictEqual(digest().backfill_since, undefined);
		strictEqual(digest().last_ok, "2026-11-10 12:02");
		strictEqual(digest().next_fire, "2026-11-10 14:02");
	} finally {
		restoreAgent();
	}
});

await check("a digest read that stops before the window's end is a gap", async () => {
	try {
		digestJob("2026-11-10 12:00", { last_ok: "2026-11-08 10:00" }, "shortwindow");
		ok((await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0].startsWith("fail teams-digest"));
		strictEqual(digest().last_ok, "2026-11-08 10:00");
		strictEqual(digest().backfill_since, undefined);
		ok(gapRows().some((r) => r.subject === "Teams digest could not fully read Ops since 2026-11-08 10:00" && r.note.includes("until 2026-11-09 10:00")), rows().map((r) => `${r.subject} | ${r.note}`).join("\n"));
	} finally {
		restoreAgent();
	}
});

await check("a job still running is left out of the next call, which runs the other due jobs", async () => {
	await run("schedule", "add", "slow", "--every", "1", "--kind", "shell", "--timeout", "30", "--action", '["sleep", "3"]', "--quiet");
	await run("schedule", "add", "fast", "--every", "1", "--kind", "shell", "--action", '["echo", "fast"]');
	for (const j of jobs.readJobs(store)) patchRunState(store, j.name, (s) => ({ ...s, next_fire: "2026-11-10 12:00" }));
	let slowDone = false;
	const first = jobs.runDue(store, { session: false }, at("2026-11-10 12:00")).then((lines) => ((slowDone = true), lines));
	await new Promise((r) => setTimeout(r, 300));
	const t0 = Date.now();
	const second = await jobs.runDue(store, { session: false }, at("2026-11-10 12:01"));
	ok(Date.now() - t0 < 2000 && !slowDone, "the second call did not wait for the slow job");
	deepStrictEqual(second.map((l) => l.split(" ").slice(0, 2).join(" ")), ["ok fast"]);
	const lines = await first;
	deepStrictEqual(lines.map((l) => l.split(" ").slice(0, 2).join(" ")).sort(), ["ok fast", "ok slow"]);
	strictEqual(rows().filter((r) => r.note === "fast").length, 2, "fast fired at 12:00 and at 12:01 while slow ran");
});

await check("verdict FAIL records a row and advances", async () => {
	await run("schedule", "add", "boom", "--every", "1", "--kind", "prompt", "--action", "check teams");
	const due = stamp(new Date(Date.now() - 60_000));
	dueAt(due);
	ok((await run("schedule", "finish", "boom", "--output", "teams down", "--verdict", "FAIL", "--summary", "teams down")).startsWith("fail boom"));
	strictEqual(jobs.readJobs(store)[0].last.status, "fail");
	ok(jobs.readJobs(store)[0].next_fire !== due);
	strictEqual(rows()[0].action, "notify");
	strictEqual(rows()[0].note, "teams down");
});

await check("a quiet job's FAIL verdict writes a notify row and keeps last_ok", async () => {
	await run("schedule", "add", "hushfail", "--every", "1", "--kind", "prompt", "--action", "check teams", "--quiet");
	patchRunState(store, "hushfail", (s) => ({ ...s, last_ok: "2026-11-10 08:00" }));
	dueAt(stamp(new Date(Date.now() - 60_000)));
	ok((await run("schedule", "finish", "hushfail", "--output", "teams down", "--verdict", "FAIL")).startsWith("fail hushfail"));
	strictEqual(jobs.readJobs(store)[0].last_ok, "2026-11-10 08:00", "a failed fire must not move {{since}} past its window");
	strictEqual(rows().length, 1);
	strictEqual(rows()[0].action, "notify");
	strictEqual(rows()[0].key, "incident:hushfail");
	strictEqual(rows()[0].subject, "hushfail failing");
});

await check("a disabled job never fires; enable gives it a next fire", async () => {
	strictEqual(await run("schedule", "add", "later", "--every", "5", "--kind", "shell", "--action", '["true"]', "--disabled"), "added later (disabled)");
	deepStrictEqual(await jobs.runDue(store, { session: true }, at("2030-01-01 00:00")), []);
	ok((await run("schedule", "enable", "later")).length > 0);
	ok(jobs.readJobs(store)[0].next_fire);
});

await check("cron steps and ranges", async () => {
	ok(jobs.cronMatches("*/15 * * * *", at("2026-11-10 12:45")));
	ok(!jobs.cronMatches("*/15 * * * *", at("2026-11-10 12:46")));
	ok(jobs.cronMatches("0 9 * * 1-5", at("2026-11-09 09:00")));
	ok(!jobs.cronMatches("0 9 * * 1-5", at("2026-11-08 09:00")));
	strictEqual(stamp(jobs.nextFire({ cron: "0 9 * * 1" }, at("2026-11-10 12:00"))), "2026-11-16 09:00");
});

await check("day fields are OR only when both are restricted (cronie)", async () => {
	ok(jobs.cronMatches("0 9 1 * 1", at("2026-12-01 09:00")));
	ok(jobs.cronMatches("0 9 1 * 1", at("2026-11-16 09:00")));
	ok(!jobs.cronMatches("0 9 1 * 1", at("2026-11-17 09:00")));
	ok(jobs.cronMatches("0 9 * * 1", at("2026-11-16 09:00")));
	ok(!jobs.cronMatches("0 9 * * 1", at("2026-12-01 09:00")));
	ok(jobs.cronMatches("0 9 */1 * 1", at("2026-11-16 09:00")));
	ok(!jobs.cronMatches("0 9 */1 * 1", at("2026-11-17 09:00")));
	ok(jobs.cronMatches("0 9 1 * */1", at("2026-12-01 09:00")));
	ok(!jobs.cronMatches("0 9 1 * */1", at("2026-11-17 09:00")));
});

const RETRY_AGENT = join(bin, "retry-agent");
writeFileSync(
	RETRY_AGENT,
	[
		"#!/usr/bin/env node",
		'import { appendFileSync, readFileSync } from "node:fs";',
		"const calls = process.env.RETRY_CALLS;",
		'appendFileSync(calls, "x");',
		'const seen = readFileSync(calls, "utf8").length;',
		"const mode = process.env.RETRY_MODE;",
		'if (mode === "warnings") {',
		'\tprocess.stderr.write("Warning: MCP server obsidian: connect ECONNREFUSED\\n".repeat(20) + "real failure: connection lost mid-reply\\n");',
		"\tprocess.exit(1);",
		"}",
		'if (mode === "transient-once" && seen === 1) {',
		'\tprocess.stderr.write("Warning: MCP server obsidian: connect ECONNREFUSED\\nWarning: MCP server atlassian: 401\\nstopReason=error errorMessage=\\"Copilot: connection lost mid-reply (http2: client connection lost)\\"\\n");',
		"\tprocess.exit(1);",
		"}",
		'if (mode === "stdout-transient" && seen === 1) {',
		'\tprocess.stderr.write("Warning: MCP server obsidian: connect ECONNREFUSED\\n".repeat(20));',
		'\tprocess.stdout.write("connection lost mid-reply\\n");',
		"\tprocess.exit(1);",
		"}",
		'if (mode === "permanent") {',
		'\tprocess.stderr.write("prompt rejected: invalid request\\n");',
		"\tprocess.exit(1);",
		"}",
		'process.stdout.write("prompt recovered\\n");',
		"",
	].join("\n"),
);
chmodSync(RETRY_AGENT, 0o755);

function retryJob(name, mode) {
	process.env.INBOX_AGENT = RETRY_AGENT;
	process.env.RETRY_MODE = mode;
	process.env.RETRY_CALLS = join(home, "calls.txt");
	writeFileSync(process.env.RETRY_CALLS, "");
	seedJobs(store, [{ name, enabled: true, every: "1m", next_fire: "2026-11-10 12:00", action: { kind: "prompt", text: "hello" }, quiet: false }]);
}

await check("a prompt error keeps the tail after dropping MCP warnings", async () => {
	retryJob("warn", "warnings");
	const line = (await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0];
	ok(line.includes("real failure: connection lost mid-reply"), line);
	ok(!line.includes("obsidian"), line);
	process.env.INBOX_AGENT = agent;
	delete process.env.RETRY_MODE;
});

await check("a transient prompt failure succeeds after one retry", async () => {
	retryJob("retry", "transient-once");
	const line = (await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0];
	ok(line.startsWith("ok retry"), line);
	strictEqual(readFileSync(process.env.RETRY_CALLS, "utf8"), "xx");
	ok(rows()[0].note.includes("prompt recovered"));
	process.env.INBOX_AGENT = agent;
	delete process.env.RETRY_MODE;
});

await check("a non-transient prompt failure is not retried", async () => {
	retryJob("once", "permanent");
	const line = (await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0];
	ok(line.startsWith("fail once"), line);
	strictEqual(readFileSync(process.env.RETRY_CALLS, "utf8"), "x");
	ok(rows()[0].note.includes("invalid request"));
	process.env.INBOX_AGENT = agent;
	delete process.env.RETRY_MODE;
});

await check("a stdout connection loss retries when stderr has only MCP warnings", async () => {
	retryJob("stdout", "stdout-transient");
	const line = (await jobs.runDue(store, { session: false }, at("2026-11-10 12:00")))[0];
	ok(line.startsWith("ok stdout"), line);
	ok(!line.includes("obsidian"), line);
	strictEqual(readFileSync(process.env.RETRY_CALLS, "utf8"), "xx");
	ok(rows()[0].note.includes("prompt recovered"));
	process.env.INBOX_AGENT = agent;
	delete process.env.RETRY_MODE;
});

await check("a transient judge failure does not rerun a successful prompt", async () => {
	retryJob("judged", "success");
	seedJobs(store, [{ name: "judged", enabled: true, every: "1m", next_fire: "2026-11-10 12:00", action: { kind: "prompt", text: "hello" }, judge: "on", judge_prompt: "judge it", quiet: false }]);
	const line = (await jobs.runDue(store, { session: true, judge: async () => { throw new Error("judge ECONNRESET"); } }, at("2026-11-10 12:00")))[0];
	ok(line.startsWith("fail judged"), line);
	ok(line.includes("judge ECONNRESET"), line);
	strictEqual(readFileSync(process.env.RETRY_CALLS, "utf8"), "x");
	process.env.INBOX_AGENT = agent;
	delete process.env.RETRY_MODE;
});

await check("bad input is an error", async () => {
	await rejects(() => run("schedule", "add", "Bad", "--every", "1", "--kind", "prompt", "--action", "x"), /job name/);
	await rejects(() => run("schedule", "add", "both", "--every", "1", "--cron", "* * * * *", "--kind", "prompt", "--action", "x"), /exactly one/);
	await rejects(() => run("schedule", "add", "nope", "--every", "1", "--kind", "tool", "--action", "nope"));
});

await check("show round-trips the shell spec", async () => {
	await run("schedule", "add", "peek", "--cron", "*/5 * * * *", "--kind", "shell", "--action", '["echo", "hi"]', "--owner", "wayne");
	const spec = JSON.parse(await run("schedule", "show", "peek"));
	deepStrictEqual(spec.action, { kind: "shell", argv: ["echo", "hi"] });
	strictEqual(spec.owner, "wayne");
	strictEqual(YAML.parse(readFileSync(join(home, "rules.yaml"), "utf8")).schedule[0].name, "peek");
});

await check("setup fills an empty inbox from the template and keeps an existing rules.yaml", async () => {
	const before = readFileSync(join(home, "rules.yaml"), "utf8");
	await run("setup");
	strictEqual(readFileSync(join(home, "rules.yaml"), "utf8"), before);
	({ dir: home, store } = ownedHome("inbox-fresh-"));
	const out = await run("setup");
	ok(out.includes("created") && out.includes("tools: ok"), out);
	const names = jobs.readJobs(store).map((j) => `${j.name}:${j.enabled === false ? "off" : j.next_fire ? "due" : "?"}`);
	deepStrictEqual(names, ["agent-probe:due", "github-prs:off", "teams-digest:off"]);
	strictEqual(getCursor(store, "session-push"), 0);
});

await check("setup fails loud naming a missing tool", async () => {
	await run("schedule", "add", "ghost", "--every", "1", "--kind", "shell", "--action", '["no-such-program-xyz"]');
	await rejects(() => run("setup"), /ghost: no-such-program-xyz is not on PATH/);
});

await check("`schedule run --help` does not name the removed tool kind", async () => {
	const help = await inbox(["schedule", "run", "--help"], store);
	ok(!/\btool\b/.test(help), help);
});

await check("U30: BotHost.tick and concurrent bin/inbox schedule run --due claim once; stale settle writes nothing", async () => {
	// Avoid crossing a minute boundary mid-race between BotHost.tick(now) and child `schedule run --due`.
	if (new Date().getSeconds() >= 57) await new Promise((r) => setTimeout(r, 4000));
	const runsLog = join(home, "race-runs.log");
	const dueAt = stamp(new Date());
	seedJobs(store, [
		{
			name: "race",
			enabled: true,
			every: 1,
			next_fire: dueAt,
			action: {
				kind: "shell",
				argv: ["node", "-e", `const fs=require('fs');fs.appendFileSync(${JSON.stringify(runsLog)}, process.pid+'\\n');setTimeout(()=>{}, 250);`],
			},
		},
	]);

	const host = createHost(
		findBot("alfred", process.env.WAYNE_BOTS_DIR),
		{ getCtx: () => undefined },
	);
	try {
		const child = spawn(join(jobs.BIN_DIR, "inbox"), ["schedule", "run", "--due"], {
			env: { ...process.env, WAYNE_INBOX_DIR: home, WAYNE_BOTS_DIR: process.env.WAYNE_BOTS_DIR },
			stdio: ["ignore", "pipe", "pipe"],
		});
		const childExit = new Promise((resolveExit, rejectExit) => {
			let err = "";
			child.stderr.on("data", (d) => (err += d.toString()));
			child.on("exit", (code) => (code === 0 ? resolveExit() : rejectExit(new Error(`child exit ${code}: ${err}`))));
		});
		host.tick(new Date(), undefined);
		await childExit;

		const waitEnd = Date.now() + 5000;
		while (jobs.readJobs(store)[0].fires !== 1 && Date.now() < waitEnd) {
			await new Promise((r) => setTimeout(r, 50));
		}
		await new Promise((r) => setTimeout(r, 100));

		const lines = existsSync(runsLog) ? readFileSync(runsLog, "utf8").trim().split("\n").filter(Boolean) : [];
		strictEqual(lines.length, 1, `expected exactly 1 execution, got ${lines.length}`);
		strictEqual(rows().length, 1);

		// A settle() with an outdated fire returns skipped and writes nothing
		const ledgerBefore = live(store);
		const rulesBefore = readFileSync(join(home, "rules.yaml"), "utf8");
		strictEqual(
			jobs.settle(store, "race", "2020-01-01T0000", new Date(), { action: "notify", status: "ok", detail: "late", text: "late" }),
			"skipped: fire moved",
		);
		deepStrictEqual(live(store), ledgerBefore);
		strictEqual(readFileSync(join(home, "rules.yaml"), "utf8"), rulesBefore);
	} finally {
		host.close();
	}
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
