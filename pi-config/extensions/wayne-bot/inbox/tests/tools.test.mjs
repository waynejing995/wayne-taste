/**
 * The inbox_* tools as omp registers them (inbox/index.ts), against a temp inbox: ledger rows, then-actions and agent
 * sessions round trip through bin/inbox, and a call waiting on the ledger lock leaves omp's event loop free.
 *
 *   node inbox/tests/tools.test.mjs
 */
import { deepStrictEqual, match, ok } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti, PI } from "../../tests/host.mjs";
import { fakePanes } from "./pane.mjs";
import { live } from "./rows.mjs";

const tmp = mkdtempSync(join(tmpdir(), "inbox-tools-"));
process.env.WAYNE_INBOX_DIR = join(tmp, "inbox");
mkdirSync(process.env.WAYNE_INBOX_DIR);
// `inbox agent add` and `inbox agent close` probe the pane: a fake `tern` (probe.sh looks in $HOME/.local/bin first)
// whose blocks hold an agent process until `panes.close` ends them.
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
mkdirSync(join(process.env.WAYNE_BOTS_DIR, "alfred"), { recursive: true });
writeFileSync(join(process.env.WAYNE_BOTS_DIR, "alfred", "bot.yaml"), `id: 00000000-0000-4000-8000-000000000001\nname: "Alfred"\ninbox: ${JSON.stringify(process.env.WAYNE_INBOX_DIR)}\nenabled: true\n`);
// `pr watch` requires the repo to be a github place in rules.yaml.
writeFileSync(join(process.env.WAYNE_INBOX_DIR, "rules.yaml"), "github:\n  o/r:\n    - when: { event: review, actor: auto-review }\n      action: log\n      tag: rr\n");
const panes = fakePanes(process.env.HOME);
globalThis.fetch = async (url) => {
	throw new Error(`a test reached the network: ${url}`);
};

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});
const extension = await jiti.import("../../index.ts", { default: true });
const tools = new Map();
extension({ registerTool: (t) => { if (t.name.startsWith("inbox_")) tools.set(t.name, t); }, registerCommand: () => {}, on: () => {} });

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack}`);
	}
}
const call = async (name, params, signal) => (await tools.get(name).execute("t", params, signal, undefined, {})).content[0].text;
const fails = (name, params) => call(name, params).then((t) => `succeeded: ${t}`, (e) => e.message);
const { readAgents } = await jiti.import("../cli/agents.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const { LAUNCHER } = await jiti.import("../delivery.ts");
const { putCursor } = await jiti.import("../../state/cursors.ts");
const { withWrite } = await jiti.import("../../state/db.ts");
const store = openStore(process.env.WAYNE_INBOX_DIR, "alfred", process.env.WAYNE_BOTS_DIR);
const ledger = () => live(store).map((r) => [r.id, r.state, r.owner]);
const names = () => readAgents(store).map((a) => a.name).sort();

const HOOK = new URL("../../bin/strip-types.mjs", import.meta.url).href;
const SQLITE_URL = new URL("../cli/sqlite.ts", import.meta.url).href;
function holdWriteLock(file) {
	const code = `const { openSqlite } = await import(${JSON.stringify(SQLITE_URL)});
const d = openSqlite(process.argv[1]);
d.exec("BEGIN IMMEDIATE");
console.log("ready");
setInterval(() => {}, 1000);`;
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--no-warnings", "--import", HOOK, "--input-type=module", "-e", code, file], { stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (d) => {
			if (String(d).includes("ready")) resolve(child);
		});
		child.stderr.on("data", (d) => reject(new Error(String(d))));
		child.on("error", reject);
	});
}
const release = (child) => new Promise((resolve) => {
	child.once("exit", resolve);
	child.kill();
});

await check("omp registers every inbox tool", () =>
	deepStrictEqual([...tools.keys()].sort(), [
		"inbox_agent_add", "inbox_agent_close", "inbox_agent_ls", "inbox_ask", "inbox_done", "inbox_fact", "inbox_fact_drop",
		"inbox_facts", "inbox_hint_add", "inbox_hint_done", "inbox_ls", "inbox_pr_unwatch", "inbox_pr_watch", "inbox_search", "inbox_set", "inbox_then", "inbox_then_done",
	]),
);

await check("pr watch and pr unwatch round trip a PR watch through the CLI", async () => {
	deepStrictEqual(await call("inbox_pr_watch", { repo: "o/r", number: 42, owner: "sess", note: "auto loop" }), "watching o/r#42 for sess");
	deepStrictEqual(await call("inbox_pr_watch", { repo: "o/r", number: 42, owner: "sess2" }), "watching o/r#42 for sess2");
	deepStrictEqual(await call("inbox_pr_unwatch", { repo: "o/r", number: 42 }), "unwatched o/r#42");
	match(await fails("inbox_pr_unwatch", { repo: "o/r", number: 42 }), /inbox pr: Error: no open watch for o\/r#42/);
	match(await fails("inbox_pr_watch", { repo: "o/x", number: 1, owner: "s" }), /inbox pr: Error: o\/x is not a github place in rules\.yaml/);
});

await check("hint add and hint done round trip a hint through the CLI", async () => {
	deepStrictEqual(await call("inbox_hint_add", { key: "standup", at: "2026-12-10 09:00", every: 60, text: "Check PRs" }), "hint standup due 2026-12-10 09:00 every 60m");
	deepStrictEqual(await call("inbox_hint_done", { key: "standup" }), "done standup");
	match(await fails("inbox_hint_done", { key: "standup" }), /inbox hint: Error: no open hint 'standup'/);
});

await check("ask, set and ls round trip a row", async () => {
	deepStrictEqual(await call("inbox_ask", { text: "Ship it?", key: "t1" }), "notify 1 ask-wayne");
	await call("inbox_set", { ids: ["1"], state: "claimed", owner: "me" });
	const row = (await call("inbox_ls", { state: ["claimed"] })).split("\n")[1].split("\t");
	deepStrictEqual([row[0], row[2], row[7], row[8]], ["1", "Ship it?", "claimed", "me"]);
});

await check("then and then-done attach and close a deferred action", async () => {
	deepStrictEqual(await call("inbox_then", { row: "1", when: "at:2099-01-01 00:00", action: "--tell the user" }), "then 1.1 waits for at:2099-01-01 00:00");
	match(await call("inbox_ls", {}), /# then 1\.1 .*--tell the user/);
	match(await call("inbox_then_done", { row: "1", n: "1", note: "not needed" }), /^then-done 1\.1 \(cancelled before it fired\)$/);
});

await check("a bad trigger is the CLI's own error", async () => {
	const err = await call("inbox_then", { row: "1", when: "tomorrow", action: "x" }).catch((e) => e.message);
	match(err, /^inbox then: Error: bad trigger 'tomorrow'/);
});

await check("agent add, ls and close register and drop a session", async () => {
	const result = join(tmp, "run", "RESULT-r7-r1.md");
	const added = await call("inbox_agent_add", { name: "r7", mux: "tern", pane: "42", row: "1", then: "reply in self-chat", result });
	match(added, new RegExp(`^watching r7: tern pane 42 on local\\nagent pid ${process.pid}, session none \\(no omp session file\\), phase working\\nRESULT none\\nreporter events of this session on local: 0 .*\\nthen 1\\.2 waits for agent-result:r7$`));
	const columns = async () => { const line = (await call("inbox_agent_ls", {})).split("\t"); return [line[0], line[1], line[2], line[3], line[4], line.at(-1)]; };
	deepStrictEqual(await columns(), ["r7", "tern", "local", "42", result, "working"], "the add's own probe is the first observation");
	// The last column is the phase of the watch's record, as a sensor last wrote it.
	putCursor(store, "observed", { watches: { r7: { phase: "idle", at: 1, by: "probe" } } });
	deepStrictEqual(await columns(), ["r7", "tern", "local", "42", result, "idle"]);
	panes.close("42");
	const report = await fails("inbox_agent_close", { name: "r7" });
	match(report, /^inbox agent close: Error: r7: gone, phase gone, idle \? min, tern pane 42 on local\nRESULT none, version none\n/);
	match(report, /Not closed\. .* inbox agent close r7 --ack none --note <what you verified>$/);
	deepStrictEqual(names(), ["r7"]);
	deepStrictEqual(await call("inbox_agent_close", { name: "r7", ack: "none", note: "the pane exited before it wrote anything" }), "closed r7");
	deepStrictEqual(await call("inbox_agent_ls", {}), "(no output)");
});

await check("agent add carries the reuse rule in its description", () => {
	const d = tools.get("inbox_agent_add").description;
	for (const re of [/run inbox_agent_ls first/, /register it again under the same name/, /NEW result file \(RESULT-<topic>-rN\.md\)/, /topic is unrelated or the old pane is gone/]) match(d, re);
});

await check("a call waiting on the SQLite write lock leaves the event loop free", async () => {
	const holder = await holdWriteLock(join(process.env.WAYNE_BOTS_DIR, "wayne-bot.sqlite"));
	let settled = false;
	const asked = call("inbox_ask", { text: "Locked?", key: "t2" }).finally(() => (settled = true));
	const ticks = [];
	const timer = setInterval(() => ticks.push(settled), 50);
	await new Promise((r) => setTimeout(r, 600));
	await release(holder);
	deepStrictEqual(await asked, "notify 2 ask-wayne");
	clearInterval(timer);
	ok(ticks.length >= 8, `timer fired ${ticks.length} times`);
	ok(ticks.slice(0, 8).every((s) => s === false), "the timer fired while the call still waited");
});

// A value that looks like a flag is data: options go first, positionals after `--` (r7b review).
await check("agent add with the name --help registers a session called --help", async () => {
	await call("inbox_agent_add", { name: "--help", mux: "tern", pane: "1", row: "1", then: "t" });
	deepStrictEqual(names(), ["--help"]);
});

await check("agent ls keeps the trailing empty fields of its last row", async () => {
	// No record, so no phase: the row ends in empty fields.
	withWrite(store.root, (db) => {
		db.prepare("DELETE FROM cursors WHERE bot_slug = ? AND name = 'observed'").run(store.slug);
	});
	const line = await call("inbox_agent_ls", {});
	deepStrictEqual([line.split("\t").length, line.endsWith("\t\t")], [8, true]);
});

await check("agent close with the name --help closes the session called --help", async () => {
	await call("inbox_agent_add", { name: "r7", mux: "tern", pane: "2", row: "1", then: "t" });
	deepStrictEqual(names(), ["--help", "r7"]);
	panes.close("1");
	panes.close("2");
	await call("inbox_agent_close", { name: "--help", ack: "none", note: "gone" });
	await call("inbox_agent_close", { name: "r7", ack: "none", note: "gone" });
	deepStrictEqual(names(), []);
});

await check("set and done with the id --help are errors and change no row", async () => {
	const before = ledger();
	match(await fails("inbox_set", { ids: ["--help"], state: "open" }), /^inbox set: Error: no such id: --help$/);
	match(await fails("inbox_done", { ids: ["--help"], note: "x" }), /^inbox done: Error: no such live id: --help$/);
	deepStrictEqual(ledger(), before);
});

await check("ask and then take text that looks like a flag as text", async () => {
	deepStrictEqual(await call("inbox_ask", { text: "--help", key: "t3" }), "notify 3 ask-wayne");
	deepStrictEqual(live(store).find((r) => r.id === "3")?.subject, "--help");
	match(await call("inbox_then", { row: "3", when: "at:2099-01-01 00:00", action: "--help" }), /^then 3\.1 waits/);
});

// A spawned writer is never killed: a kill between its writes would leave half a commit (r7c review).
await check("a writing call cancelled while it waits on the lock still completes, and its row exists", async () => {
	const holder = await holdWriteLock(join(process.env.WAYNE_BOTS_DIR, "wayne-bot.sqlite"));
	const abort = new AbortController();
	const asked = call("inbox_ask", { text: "Cancelled?", key: "t4" }, abort.signal);
	await new Promise((r) => setTimeout(r, 300));
	abort.abort();
	await new Promise((r) => setTimeout(r, 300));
	await release(holder);
	deepStrictEqual(await asked, "notify 4 ask-wayne");
	ok(live(store).some((r) => r.key === "ask-wayne:t4"), "the row was recorded");
});

await check("a call cancelled before it spawns writes nothing", async () => {
	const abort = new AbortController();
	abort.abort();
	const before = ledger();
	deepStrictEqual(await call("inbox_ask", { text: "Too late", key: "t5" }, abort.signal).then(() => "finished", (e) => e.message), "inbox ask: cancelled, nothing written");
	deepStrictEqual(await call("inbox_agent_add", { name: "late", mux: "tern", pane: "3", row: "1", then: "t" }, abort.signal).then(() => "finished", (e) => e.message), "inbox agent add: cancelled, nothing written");
	deepStrictEqual([ledger(), names()], [before, []]);
});

const { readFacts } = await jiti.import("../cli/facts.ts");
const fact = (key) => readFacts(store).find((f) => f.key === key);

await check("fact with the text --help records a fact", async () => {
	await call("inbox_fact", { text: "--help", key: "f9", kind: "info" });
	deepStrictEqual(fact("f9")?.text, "--help");
});

await check("facts lists a fact and fact_drop removes it", async () => {
	await call("inbox_fact", { text: "Deploys need a ticket", key: "f10", kind: "decision", source: "test" });
	match(await call("inbox_facts", { grep: "ticket" }), /Deploys need a ticket/);
	await call("inbox_fact_drop", { key: "decision:f10" });
	ok(!fact("f10"), "the fact is gone");
});

// Every parameter a tool advertises reaches this tree's CLI, and the CLI takes it (r7d review).
await check("each tool with every optional parameter set succeeds against this CLI", async () => {
	const row = (await call("inbox_ask", { text: "All options", key: "t9" })).split(" ")[1];
	const all = [
		["inbox_ls", { state: ["open", "claimed"], owner: "me", subject: "All" }],
		["inbox_search", { query: "All options", month: new Date().toISOString().slice(0, 7), state: "all", limit: 10 }],
		["inbox_ask", { text: "Ask all", key: "t10", source: "test", note: "n", link: "https://example.com/a" }],
		["inbox_fact", { text: "Fact all", key: "f11", kind: "info", source: "test", note: "n" }],
		["inbox_facts", { grep: "Fact all" }],
		["inbox_fact_drop", { key: "info:f11" }],
		["inbox_set", { ids: [row], state: "claimed", owner: "me", note: "n" }],
		["inbox_then", { row, when: "at:2099-01-01 00:00", action: "check it" }],
		["inbox_then_done", { row, n: "1", note: "n" }],
		["inbox_pr_watch", { repo: "o/r", number: 77, owner: "all", note: "n" }],
		["inbox_pr_unwatch", { repo: "o/r", number: 77 }],
		["inbox_hint_add", { key: "all-hint", at: "2099-01-01 00:00", every: 15, text: "Check" }],
		["inbox_hint_done", { key: "all-hint" }],
		["inbox_agent_add", { name: "all", mux: "tern", pane: "9", row, then: "t", host: "local", result: join(tmp, "run", "r.md"), goal: "g" }],
		["inbox_agent_ls", {}],
		["inbox_agent_close", { name: "all", ack: "none", note: "n" }],
		["inbox_done", { ids: [row], note: "n", verdict: "advanced", force: true }],
	];
	deepStrictEqual(all.map(([t]) => t).sort(), [...tools.keys()].sort());
	const errors = [];
	for (const [name, params] of all) {
		// The session ended before its watch is closed: a gone session closes on the acknowledgement.
		if (name === "inbox_agent_close") panes.close("9");
		await call(name, params).catch((e) => errors.push(`${name}: ${e.message}`));
	}
	deepStrictEqual(errors, []);
});

await check("U19: inbox_search returns CLI stdout for query/month/state/limit and is in READ_ONLY", async () => {
	const liveId = (await call("inbox_ask", { text: "ROCm alert node7", key: "s-live" })).split(" ")[1];
	const doneId = (await call("inbox_ask", { text: "ROCm alert node8", key: "s-done" })).split(" ")[1];
	await call("inbox_done", { ids: [doneId], note: "resolved" });
	const month = live(store).find((r) => r.id === liveId).first_seen.slice(0, 7);

	const cliOut = (args) => execFileSync(LAUNCHER, args, { env: process.env, encoding: "utf8" }).replace(/^\n+|\n+$/g, "");
	deepStrictEqual(
		await call("inbox_search", { query: "ROCm alert", month, state: "all", limit: 1 }),
		cliOut(["search", "--month", month, "--state", "all", "--limit", "1", "--", "ROCm", "alert"]),
	);
	match(await call("inbox_search", { query: "ROCm alert", month, state: "all", limit: 1 }), /# 1 more$/);
	match(await call("inbox_search", { query: "ROCm alert", state: "live" }), new RegExp(`^${liveId}\\t`, "m"));
	match(await call("inbox_search", { query: "ROCm alert", state: "done" }), new RegExp(`^${doneId}\\t.*\\t1$`, "m"));
	deepStrictEqual(
		await call("inbox_search", { query: "--help" }),
		cliOut(["search", "--", "--help"]),
	);
	match(await fails("inbox_search", { month: "bad" }), /^inbox search: Error: --month must be YYYY-MM$/);

	// READ_ONLY: pre-aborted rejects before spawning, and in-flight abort kills the spawned search child.
	const pre = new AbortController();
	pre.abort();
	deepStrictEqual(await call("inbox_search", { query: "ROCm" }, pre.signal).catch((e) => e.message), "inbox search: cancelled, nothing written");
	const inflight = new AbortController();
	const pending = call("inbox_search", { query: "ROCm" }, inflight.signal);
	await Promise.resolve();
	await Promise.resolve();
	inflight.abort();
	match(await pending.then(() => "succeeded", (e) => e.message), /^inbox search: /);
});

await check("agent add of a pane that is not there is refused under the command's full name, and adds nothing", async () => {
	panes.close("77");
	match(await fails("inbox_agent_add", { name: "x", mux: "tern", pane: "77", row: "1", then: "t" }), /^inbox agent add: Error: no tern pane 77 on local: nothing to watch\. Not added\.$/);
	deepStrictEqual(names(), []);
});

rmSync(tmp, { recursive: true, force: true });
console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
