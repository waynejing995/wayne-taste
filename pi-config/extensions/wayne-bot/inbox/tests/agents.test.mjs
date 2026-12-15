import assert, { deepStrictEqual, equal, match, ok, rejects, throws } from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { PassThrough } from "node:stream";
import YAML from "yaml";
import { AgentTailer } from "../agents.ts";
import { addAgent, readAgents, writeAgents } from "../cli/agents.ts";
import { InboxError } from "../cli/ledger.ts";
import { readObserved, updateObserved } from "../cli/observed.ts";
import { probeAgents } from "../cli/probe.ts";
import { openStore } from "../cli/store.ts";
import { getCursor, putCursor } from "../../state/cursors.ts";
import { openBoard } from "../../state/board.ts";
import { withWrite } from "../../state/db.ts";
import { board } from "../../board/cli.ts";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";
import { live as liveRows } from "./rows.mjs";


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

function fixture(home, extra = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-agents-"));
	const store = openStore(dir, "alfred", path.join(dir, "bots"));
	const rules = path.join(dir, "rules.yaml");
	const file = path.join(home, ".wayne", "inbox", "agent-events.jsonl");
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const cursor = path.join(dir, "cursors", "agent-events.json");
	const rows = new Map();
	const calls = [];
	const warnings = [];
	let changeCount = 0;
	const changes = new EventEmitter();
	let clock = Date.parse("2026-11-09T00:00:00.000Z");
	let stamp = Date.now() / 1000;
	let failAdd = false;
	let entries = [];
	const writeRules = (value) => {
		entries = value;
		writeAgents(store, entries);
	};
	const inbox = async (args) => {
		calls.push([...args]);
		if (failAdd) throw new Error("ledger unavailable");
		const key = args[args.indexOf("--key") + 1];
		if (rows.has(key)) return "seen";
		rows.set(key, [...args]);
		return `do ${rows.size} tag`;
	};
	const opts = { store, inbox, now: () => clock, warn: (message) => warnings.push(message), onChange: () => { changeCount += 1; changes.emit("change"); }, ...extra };
	let tailer = new AgentTailer(opts);
	const watched = (name = "one", host = "local", since = "2026-11-09 00:00") => ({ name, host, since, mux: "tern", pane: name });
	const event = (type, seq, overrides = {}) => ({ v: 1, ts: new Date(clock).toISOString(), name: "one", host: "localhost", pid: 17, session: "session", seq, type, ...overrides });
	const append = (value) => fs.appendFileSync(file, typeof value === "string" || Buffer.isBuffer(value) ? value : `${JSON.stringify(value)}\n`);
	const start = async (list = [watched()]) => { writeRules(list); tailer.start(); await tailer.poke(); };
	const restart = async () => { tailer.stop(); tailer = new AgentTailer(opts); tailer.start(); await tailer.poke(); };
	const waitUntil = async (predicate) => {
		const { promise, resolve, reject } = Promise.withResolvers();
		const cleanup = () => { clearTimeout(timer); changes.off("change", inspect); };
		const inspect = () => { if (predicate()) { cleanup(); resolve(); } };
		const timer = setTimeout(() => { cleanup(); reject(new Error("timed out waiting for tailer change")); }, 4000);
		changes.on("change", inspect);
		inspect();
		return promise;
	};
	return {
		dir, store, home, rules, file, cursor, rows, calls, warnings, changes, watched, event, append, start, restart, writeRules, waitUntil, inbox, clock, opts,
		get tailer() { return tailer; }, set tailer(value) { tailer = value; },
		advance(ms) { clock += ms; },
		/** The `since` `inbox agent add` writes now (Asia/Shanghai, to the second). */
		since() { return new Date(clock + 8 * 3600_000).toISOString().slice(0, 19).replace("T", " "); },
		fail(value) { failAdd = value; },
		saved() { return getCursor(store, "agent-events"); },
		/** The local byte cursor. No cursor yet is a fresh start, at 0. */
		offset() { return getCursor(store, "agent-events")?.hosts?.local?.offset ?? 0; },
		/** The watches' records (cursor `observed`): the state the tailer shares with the probe. */
		observed() {
			return readObserved(store).watches;
		},
		close() { tailer.stop(); fs.rmSync(dir, { recursive: true, force: true }); },
		changeCount() { return changeCount; },
	};
}

async function withFixture(fn, extra) {
	const savedHome = process.env.HOME;
	const savedBots = process.env.WAYNE_BOTS_DIR;
	const savedPeers = process.env.WAYNE_BOT_PEERS_DIR;
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-agents-home-"));
	process.env.HOME = home;
	const f = fixture(home, extra);
	process.env.WAYNE_BOTS_DIR = path.join(f.dir, "bots");
	process.env.WAYNE_BOT_PEERS_DIR = path.join(f.dir, "peers");
	try { await fn(f); } finally {
		if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
		if (savedBots === undefined) delete process.env.WAYNE_BOTS_DIR; else process.env.WAYNE_BOTS_DIR = savedBots;
		if (savedPeers === undefined) delete process.env.WAYNE_BOT_PEERS_DIR; else process.env.WAYNE_BOT_PEERS_DIR = savedPeers;
		f.close();
		fs.rmSync(home, { recursive: true, force: true });
	}
}
const arg = (row, key) => row[row.indexOf(key) + 1];
const fields = (row) => row.flatMap((item, index) => item === "--field" ? [row[index + 1]] : []);

await check("unchanged rules do not refresh again", () => withFixture(async (f) => {
	await f.start();
	const before = f.changeCount();
	f.append(f.event("idle", 1, { text: "one" }));
	f.append(f.event("idle", 2, { text: "two" }));
	await f.tailer.poke();
	equal(f.changeCount(), before);
}));

await check("ask maps question, options, goal and fields", () => withFixture(async (f) => {
	await f.start([{ ...f.watched(), goal: "ship safely", result: "/result" }]);
	f.append(f.event("ask", 1, { ask: { kind: "ask", question: "Choose?", options: ["yes", "no"] } }));
	await f.tailer.poke();
	const row = [...f.rows.values()][0];
	equal(arg(row, "--key"), "agents:one:ask:session:1");
	equal(arg(row, "--subject"), "agent one");
	equal(arg(row, "--note"), "waiting on ask: Choose? [options: yes | no]. Goal: ship safely");
	equal(arg(row, "--link"), "/result");
	deepStrictEqual(fields(row), ["event=ask", "state=ask", "mux=tern", "host=local"]);
}));

await check("idle and done result map output and keep the watch", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("idle", 1, { text: "clipped last text" }));
	f.append(f.event("result", 2, { text: "finished", result: { status: "done", path: "/answer", version: "abc123", retro: false } }));
	await f.tailer.poke();
	const [idle, result] = [...f.rows.values()];
	equal(arg(idle, "--note"), "turn ended with no new RESULT. Last output: clipped last text");
	deepStrictEqual(fields(idle).slice(0, 2), ["event=idle", "state=no-result"]);
	equal(arg(result, "--key"), "agents:one:result:abc123");
	equal(arg(result, "--note"), "RESULT status: done. Last output: finished");
	equal(arg(result, "--link"), "/answer");
	deepStrictEqual(f.calls.filter((c) => c[0] === "agent" && c[1] === "rm"), [], "a done RESULT does not remove the watch");
	equal(f.observed().one.phase, "idle");
}));

await check("reporter retro result is marked and an older reporter is re-probed", () => withFixture(async (f) => {
	await f.start([{ ...f.watched(), result: "/remote/RESULT.md" }]);
	f.append(f.event("result", 1, { text: "retro", result: { status: "done", path: "/remote/RESULT.md", version: "event1", retro: true } }));
	await f.tailer.poke();
	equal(arg([...f.rows.values()][0], "--note"), "RESULT status: done (retro). Last output: retro");
	f.append(f.event("result", 2, { text: "old reporter", result: { status: "done", path: "/remote/RESULT.md", version: "probed" } }));
	await f.tailer.poke();
	const row = [...f.rows.values()][1];
	equal(arg(row, "--key"), "agents:one:result:probed");
	equal(arg(row, "--note"), "RESULT status: done (retro). Last output: old reporter");
}, { result: async () => ({ version: "probed", status: "done", open: "", mtime: 0, retro: true }) }));

await check("an older event keeps version A when the probe has already moved to retro version B", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("result", 1, { text: "original", result: { status: "done", open: "event detail", path: "/remote/A.md", version: "versionA" } }));
	await f.tailer.poke();
	const [row] = [...f.rows.values()];
	equal(arg(row, "--key"), "agents:one:result:versionA");
	equal(arg(row, "--note"), "RESULT status: done. Open: event detail. Last output: original");
	equal(arg(row, "--link"), "/remote/A.md");
	ok(!row.join(" ").includes("versionB") && !row.join(" ").includes("probe detail"));
}, { result: async () => ({ version: "versionB", status: "blocked", open: "probe detail", mtime: 0, retro: true }) }));

await check("an old entry with generation, stamped, instance and push is read as it is and works; nothing rewrites the list", () => withFixture(async (f) => {
	const text = YAML.stringify({ agent_watch: [
		{ ...f.watched(), generation: "launch-0001", stamped: true, instance: "first-add", migratedGeneration: "legacy", push: true },
		{ name: "bare", host: "local", mux: "tern", pane: "2" },
	] });
	fs.writeFileSync(f.rules, text);
	f.tailer.start();
	await f.tailer.poke();
	deepStrictEqual(readAgents(f.store).map((a) => [a.name, a.generation, a.stamped, a.push]), [["one", "launch-0001", true, true], ["bare", undefined, undefined, undefined]]);
	const importedRules = fs.readFileSync(f.rules, "utf8");
	ok(!importedRules.includes("agent_watch"), "legacy agent_watch was lifted from rules.yaml");
	// A reporter of an older clone still stamps a launch id on its events: it is not read.
	f.append(f.event("result", 1, { generation: "another-launch", text: "finished", result: { status: "done", path: "/answer", version: "0000000000000001", retro: false } }));
	f.append(f.event("idle", 2, { generation: "another-launch", text: "and again" }));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:result:0000000000000001", "agents:one:session:idle:2"]);
	equal(fs.readFileSync(f.rules, "utf8"), importedRules, "rules.yaml is untouched after import");
}));

await check("a session resumed into another pane keeps its watch, and the entry follows it", () => withFixture(async (f) => {
	await f.start([{ ...f.watched(), pane: "100", goal: "ship safely", generation: "launch-0001", push: true }, f.watched("other")]);
	f.append(f.event("started", 1, { mux: "tern", pane: "100" }));
	f.append(f.event("working", 2, { mux: "tern", pane: "100" }));
	await f.tailer.poke();
	equal(readAgents(f.store)[0].pane, "100", "the same pane rewrites nothing");
	// `omp --resume` in a new tern block: another process, another pane, the same session.
	f.append(f.event("started", 3, { pid: 99, mux: "tern", pane: "200" }));
	f.append(f.event("idle", 4, { pid: 99, mux: "tern", pane: "200", text: "resumed and done" }));
	await f.tailer.poke();
	const list = readAgents(f.store);
	deepStrictEqual(list.map((a) => [a.name, a.mux, a.pane]), [["one", "tern", "200"], ["other", "tern", "other"]]);
	deepStrictEqual([list[0].goal, list[0].generation, list[0].push, list[0].since], ["ship safely", "launch-0001", true, "2026-11-09 00:00"], "every other field of the entry stays");
	deepStrictEqual([...f.rows.keys()], ["agents:one:session:idle:4"], "the watch went on: its turn end is its row");
	deepStrictEqual([f.observed().one.agent.pid, f.observed().one.agent.session], [99, "session"]);
	ok(f.warnings.some((w) => /one: session session is in tern pane 200 now \(was 100\)/.test(w)), f.warnings.join("\n"));
	await f.tailer.poke();
	equal(f.tailer.entries[0].pane, "200", "the tailer reads the entry it moved");
}));

await check("an entry written as a tmux target, and an event that names another mux, move nothing", () => withFixture(async (f) => {
	await f.start([{ ...f.watched(), mux: "tmux", pane: "work:1.0" }, { ...f.watched("two"), mux: "tmux", pane: "%4" }]);
	// The reporter names a tmux pane by its id; the entry was typed as a target, which the probe and the kill guard read.
	f.append(f.event("working", 1, { mux: "tmux", pane: "%3" }));
	// A session inside tmux inside a tern block: the reporter names the outer block.
	f.append(f.event("working", 2, { name: "two", session: "s2", pid: 18, mux: "tern", pane: "3440268804099" }));
	await f.tailer.poke();
	deepStrictEqual(readAgents(f.store).map((a) => a.pane), ["work:1.0", "%4"]);
	deepStrictEqual([f.observed().one.phase, f.observed().two.phase], ["working", "working"], "both events still reached their watch");
	f.append(f.event("working", 3, { name: "two", session: "s2", pid: 18, mux: "tmux", pane: "%9" }));
	await f.tailer.poke();
	deepStrictEqual(readAgents(f.store).map((a) => a.pane), ["work:1.0", "%9"], "a tmux pane id follows the session");
}));

await check("an event of another session under the same name does not reach a live watch; a gone watch's name takes it", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("working", 1));
	await f.tailer.poke();
	// A second launch with WAYNE_AGENT_WATCH=one: another process, another session.
	const other = { pid: 99, session: "other" };
	f.append(f.event("started", 2, other));
	f.append(f.event("ask", 3, { ...other, ask: { kind: "ask", question: "Not yours?" } }));
	f.append(f.event("result", 4, { ...other, text: "not this watch's", result: { status: "done", path: "/x", version: "9".repeat(16), retro: false } }));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], [], "no row, so no plan of the watch fires");
	deepStrictEqual([f.observed().one.phase, f.observed().one.agent], ["working", { pid: 17, session: "session", sessionFile: "", cwd: "" }]);
	equal(f.offset(), fs.statSync(f.file).size, "dropped, nothing held");
	deepStrictEqual(f.warnings, []);
	// The probe saw no agent left in the pane: the name is free for the session that reports under it next.
	await updateObserved(f.store, (state) => {
		state.watches.one.phase = "gone";
	});
	f.append(f.event("idle", 5, { ...other, text: "relaunched" }));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:other:idle:5"]);
	deepStrictEqual([f.observed().one.phase, f.observed().one.agent.session], ["idle", "other"]);
	f.append(f.event("idle", 6, { text: "the first session, late" }));
	await f.tailer.poke();
	equal(f.rows.size, 1, "the first session is not the watch's any more");
}));

await check("a watch reaches its session whatever name the session reports under", () => withFixture(async (f) => {
	await f.start();
	// `inbox agent add` bound the watch to the session it found in the pane; that session was started with no name.
	putCursor(f.store, "observed", { watches: { one: { phase: "working", at: 0, by: "probe", agent: { pid: 17, session: "session", sessionFile: "/s.jsonl", cwd: "/w" } } } });
	f.append(f.event("idle", 1, { name: "", text: "unnamed session" }));
	f.append(f.event("idle", 2, { name: "", session: "elsewhere", pid: 5, text: "an unwatched pane session" }));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:session:idle:1"]);
	deepStrictEqual(f.observed().one.agent, { pid: 17, session: "session", sessionFile: "/s.jsonl", cwd: "/w" }, "what the probe knew of the session is kept");
}));

// Field report 11-18 (engai-hld-research #1514, artifact-viewers #1517): --host watches on trace-srdc, whose reporter
// clone is an older one (no pane, no launch id), sent heartbeats from launch on and were still reported as never started.
await check("an old reporter's events (no pane, no launch id) reach a --host watch by its name", () => {
	let stdout;
	return withFixture(async (f) => {
		await f.start([{ ...f.watched("one", "wayne@trace-srdc"), generation: "hld-1", stamped: true }]);
		const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
		stdout.write("#start 0 1\n");
		await settle();
		for (let i = 1; i <= 12; i++) {
			f.advance(60_000);
			stdout.write(`${JSON.stringify(f.event(i === 1 ? "started" : "hb", i))}\n`);
			await settle();
			await f.tailer.tick();
		}
		deepStrictEqual([...f.rows.values()].filter((row) => fields(row).includes("event=dead")), []);
		equal(f.observed().one?.by, "event", "the remote stream's events reach the watch of their name");
		deepStrictEqual(f.observed().one.agent, { pid: 17, session: "session", sessionFile: "", cwd: "" }, "and bind it to their session");
	}, { spawn: () => {
		const child = new EventEmitter();
		child.stdout = stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
		return child;
	} });
});

await check("each RESULT version makes its row; the same version again does not; an exit makes no row", () => withFixture(async (f) => {
	await f.start();
	const partial = (seq, open, text) => f.event("result", seq, { text, result: { status: "partial", path: "/r", open, version: String(seq === 2 ? 1 : seq).padStart(16, "0"), retro: false } });
	f.append(partial(1, "confirm TRACE_PUBLIC_URL in prod .env", "waiting"));
	f.append(partial(2, "confirm TRACE_PUBLIC_URL in prod .env", "still waiting, other words"));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:result:0000000000000001", "agents:one:session:idle:2"], "the same version again is a no-result row");
	match(arg([...f.rows.values()][0], "--note"), /Open: confirm TRACE_PUBLIC_URL in prod \.env\./);
	equal(arg([...f.rows.values()][1], "--note"), "turn ended with no new RESULT. Last output: still waiting, other words");
	f.append(partial(3, "decide the #830 rollout switch", "new blocker"));
	f.append(f.event("ask", 4, { ask: { kind: "ask", question: "Go?", options: ["yes", "no"] } }));
	f.append(f.event("ask", 5, { ask: { kind: "ask", question: "Go?", options: ["yes", "no"] } }));
	f.append(f.event("ended", 6));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:result:0000000000000001", "agents:one:session:idle:2", "agents:one:result:0000000000000003", "agents:one:ask:session:4", "agents:one:ask:session:5"]);
}));

await check("ssh gets a validated host after -- and rejects an option-shaped host", () => {
	const calls = [];
	return withFixture(async (f) => {
		f.writeRules([{ name: "one", host: "user@host-a", mux: "tern", pane: "one", since: "2026-11-12 00:00" }]);
		f.tailer.start();
		await f.tailer.poke();
		ok(calls[0][1].includes("--") && calls[0][1].at(-2) === "user@host-a");
		f.writeRules([{ name: "bad", host: "-oProxyCommand=evil", mux: "tern", pane: "bad" }]);
		await f.tailer.poke();
		ok(f.warnings.some((w) => /bad ssh host/.test(w)));
	}, { spawn: (cmd, args) => { calls.push([cmd, args]); const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true; return child; } });
});

await check("a repeated turn end of the same RESULT version is one result row and one no-result row", () => withFixture(async (f) => {
	await f.start();
	const event = f.event("result", 7, { text: "same", result: { status: "done", path: "/r", version: "0000000000000007", retro: false } });
	f.append(event); f.append({ ...event, seq: 8 });
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:result:0000000000000007", "agents:one:session:idle:8"]);
	deepStrictEqual(fields([...f.rows.values()][1]).slice(0, 2), ["event=idle", "state=no-result"]);
	equal(f.calls.filter((call) => call[0] === "add").length, 3, "the second turn end: the version is seen, then exactly one no-result add");
}));

// Field report 11-18 (layerfs-impl #1543/#1545): srdc's old reporter sent `result` events, with no version, mid-turn
// while every RESULT*.md was unchanged since 11-16; each made a result card and fired the plan.
let unchanged = true;
await check("an old reporter's result event with an unchanged RESULT makes no second result row", () => withFixture(async (f) => {
	await f.start();
	const old = (seq) => f.event("result", seq, { generation: undefined, text: "", result: { status: "done", path: "/r/RESULT.md" } });
	f.append(old(1));
	f.append(old(2));
	f.append(old(3));
	await f.tailer.poke();
	const results = [...f.rows.values()].filter((row) => fields(row).includes("event=result"));
	deepStrictEqual(results.map((row) => arg(row, "--key")), ["agents:one:result:5c0c42e3ea1fedce"], "one row for the one version, however many result events");
	f.append(old(4));
	unchanged = false;
	await f.tailer.poke();
	deepStrictEqual([...f.rows.values()].filter((row) => fields(row).includes("event=result")).map((row) => arg(row, "--key")).at(-1), "agents:one:result:00000000000000aa", "a changed file is a new result");
}, { result: async () => ({ version: unchanged ? "5c0c42e3ea1fedce" : "00000000000000aa", status: "done", open: "", mtime: 0, retro: false }) }));

await check("heartbeat and activity events add no row; activity moves the record", () => withFixture(async (f) => {
	await f.start();
	for (const [i, type] of ["hb", "working", "started", "ask-resolved"].entries()) f.append(f.event(type, i));
	await f.tailer.poke();
	equal(f.rows.size, 0);
	const seen = f.observed().one;
	deepStrictEqual([seen.phase, seen.by, seen.agent], ["working", "event", { pid: 17, session: "session", sessionFile: "", cwd: "" }]);
}));

await check("partial UTF-8 line waits for its newline", () => withFixture(async (f) => {
	await f.start();
	const bytes = Buffer.from(`${JSON.stringify(f.event("idle", 1, { text: "你好" }))}\n`);
	const split = bytes.indexOf(Buffer.from("你好")) + 1;
	f.append(bytes.subarray(0, split));
	await f.tailer.poke();
	equal(f.rows.size, 0);
	equal(f.offset(), 0);
	f.append(bytes.subarray(split));
	await f.tailer.poke();
	equal(f.rows.size, 1);
	match(arg([...f.rows.values()][0], "--note"), /你好/);
	equal(f.saved().hosts.local.offset, bytes.length);
}));

await check("restart resumes from the persisted byte offset", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("idle", 1, { text: "first" }));
	await f.tailer.poke();
	const offset = f.saved().hosts.local.offset;
	await f.restart();
	equal(f.calls.filter((call) => call[0] === "add").length, 1);
	equal(f.saved().hosts.local.offset, offset);
	f.append(f.event("idle", 2, { text: "second" }));
	await f.tailer.poke();
	equal(f.rows.size, 2);
}));

await check("truncation resets the cursor", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("idle", 1, { text: "x".repeat(500) }));
	await f.tailer.poke();
	fs.writeFileSync(f.file, `${JSON.stringify(f.event("idle", 2, { text: "new" }))}\n`);
	await f.tailer.poke();
	equal(f.rows.size, 2);
	equal(f.saved().hosts.local.offset, fs.statSync(f.file).size);
	ok(f.warnings.some((warning) => warning.includes("truncated")));
}));

await check("failed add leaves the cursor and retries in order", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("idle", 1, { text: "first" }));
	f.append(f.event("idle", 2, { text: "second" }));
	f.fail(true);
	await f.tailer.poke();
	equal(f.rows.size, 0);
	equal(f.offset(), 0);
	match(f.tailer.status(), /ledger unavailable/);
	f.fail(false);
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:session:idle:1", "agents:one:session:idle:2"]);
	equal(f.saved().hosts.local.offset, fs.statSync(f.file).size);
}));

await check("a dropped remote stream shows as link down, with ssh's last error, and makes no row", () => withFixture(async (f) => {
	await f.start([f.watched("one", "fakehost")]);
	await f.waitUntil(() => f.tailer.status().includes("fakehost link down"));
	await f.tailer.tick();
	equal(f.rows.size, 0);
	match(f.tailer.describe(), /exit 1: disconnected/);
}, { spawn: () => {
	const child = new EventEmitter();
	child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
	process.nextTick(() => { child.stderr.write("disconnected\n"); child.emit("close", 1, null); });
	return child;
} }));

await check("an event of a name that is not watched is dropped: a later registration gets no row for it", () => withFixture(async (f) => {
	await f.start([f.watched("other")]);
	f.append(f.event("idle", 1, { text: "early" }));
	await f.tailer.poke();
	equal(f.rows.size, 0);
	equal(f.offset(), fs.statSync(f.file).size, "the cursor moves past it");
	await f.restart();
	f.writeRules([f.watched("other"), f.watched("one")]);
	await f.tailer.poke();
	equal(f.rows.size, 0);
	deepStrictEqual(f.observed(), {}, "and no record: the probe is what looks at a session added later");
	deepStrictEqual(f.warnings, []);
}));

await check("unchanged watches do not emit onChange; DB updates are picked up on poke", () => withFixture(async (f) => {
	await f.start();
	const before = f.changeCount();
	await f.tailer.poke();
	await f.tailer.poke();
	equal(f.changeCount(), before);
	f.advance(1_000);
	f.writeRules([f.watched("one", "local", "2026-11-09 00:01")]);
	await f.tailer.poke();
	equal(f.changeCount(), before + 1);
	equal(f.tailer.entries[0].since, "2026-11-09 00:01");
}));

await check("the same RESULT version again is a no-result row, not a second result card; an exit makes no row", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("result", 1, { text: "done", result: { status: "done", path: "/answer", version: "0000000000000001", retro: false } }));
	await f.tailer.poke();
	equal(f.rows.size, 1);
	f.append(f.event("result", 2, { text: "late", result: { status: "done", path: "/answer", version: "0000000000000001", retro: false } }));
	f.append(f.event("ended", 3));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:result:0000000000000001", "agents:one:session:idle:2"], "the same version is seen; the exit is no row");
	equal(f.observed().one.phase, "idle", "an exit leaves the phase as it was; the probe is what reports the process gone");
	f.advance(1000);
	f.writeRules([f.watched("one", "local", f.since())]);
	await f.tailer.poke();
	equal(f.rows.size, 2, "re-registration does not add a card for events already recorded");
	f.append(f.event("started", 4, { session: "new" }));
	f.append(f.event("ask", 5, { session: "new", ask: { kind: "ask", question: "Again?" } }));
	await f.tailer.poke();
	equal(f.rows.size, 3, "the new session's ask is recorded");
	equal(arg([...f.rows.values()][2], "--key"), "agents:one:ask:new:5");
	equal(f.observed().one.agent.session, "new", "`started` binds the record to the new session");
}));

await check("follow-up sent before re-registration (delegate skill order): its ask arrives on registration", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("result", 1, { text: "done", result: { status: "done", path: "/answer" } }));
	await f.tailer.poke();
	// The coordinator sends the follow-up into the same session, which starts a turn and asks, before `agent add`.
	f.append(f.event("working", 2));
	f.append(f.event("ask", 3, { ask: { kind: "ask", question: "Which branch?" } }));
	f.append(f.event("hb", 4));
	await f.tailer.poke();
	equal(f.rows.size, 2, "the follow-up ask is recorded without a re-registration");
	f.advance(1000);
	f.writeRules([f.watched("one", "local", f.since())]);
	await f.tailer.poke();
	equal(f.rows.size, 2);
	const row = [...f.rows.values()][1];
	equal(arg(row, "--key"), "agents:one:ask:session:3");
	match(arg(row, "--note"), /Which branch\?/);
	f.append(f.event("result", 5, { text: "again", result: { status: "done", path: "/answer" } }));
	await f.tailer.poke();
	equal(f.rows.size, 3);
	deepStrictEqual(f.calls.filter((c) => c[0] === "agent"), []);
}));

await check("done, follow-up turn and its ask read in one batch: the ask is recorded in that batch", () => withFixture(async (f) => {
	await f.start();
	// One append, one poke: `entries` is not re-read between these lines, so the name is still in memory after `agent close`.
	f.append(
		`${JSON.stringify(f.event("result", 1, { text: "done", result: { status: "done", path: "/answer" } }))}\n` +
		`${JSON.stringify(f.event("working", 2))}\n` +
		`${JSON.stringify(f.event("ask", 3, { ask: { kind: "ask", question: "Which branch?" } }))}\n`,
	);
	await f.tailer.poke();
	equal(f.rows.size, 2, "the ask is recorded in the same batch");
	deepStrictEqual(f.calls.filter((c) => c[0] === "agent"), []);
	equal(f.saved().hosts.local.offset, fs.statSync(f.file).size);
	await f.tailer.poke();
	f.advance(1000);
	f.writeRules([f.watched("one", "local", f.since())]);
	await f.tailer.poke();
	equal(f.rows.size, 2);
	const row = [...f.rows.values()][1];
	equal(arg(row, "--key"), "agents:one:ask:session:3");
	match(arg(row, "--note"), /Which branch\?/);
}));

await check("an old run's exit and a new launch under the same name, read after a restart, make no row", () => withFixture(async (f) => {
	// Smoke 2026-11-09: the retired child's `ended` was in the file, unread, when a new child started under the same name.
	await f.start();
	f.append(f.event("result", 1, { text: "done", result: { status: "done", path: "/answer" } }));
	await f.tailer.poke();
	f.tailer.stop();
	f.append(f.event("ended", 2));
	f.advance(1000);
	f.append(f.event("started", 3, { session: "new" }));
	f.writeRules([f.watched("one", "local", f.since())]);
	f.tailer.start();
	await f.tailer.poke();
	equal(f.rows.size, 1, "neither the exit nor the new start is a row");
	equal(f.observed().one.agent.session, "new", "the record is bound to the new session");
	f.append(f.event("ended", 4, { session: "new" }));
	await f.tailer.poke();
	equal(f.rows.size, 1, "an exit is the probe's to report: no agent process in the pane");
}));

await check("a retired name registered again while the coordinator is down: the follow-up's events arrive after restart", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("result", 1, { text: "done", result: { status: "done", path: "/answer" } }));
	await f.tailer.poke();
	f.tailer.stop();
	f.advance(1000);
	f.writeRules([f.watched("one", "local", f.since())]);
	f.advance(60_000);
	f.append(f.event("working", 2));
	f.append(f.event("ask", 3, { ask: { kind: "ask", question: "Follow-up?" } }));
	f.append(f.event("result", 4, { text: "again", result: { status: "done", path: "/answer" } }));
	f.advance(60_000);
	await f.restart();
	equal(f.rows.size, 3);
	deepStrictEqual([...f.rows.values()].map((row) => fields(row)[0]), ["event=idle", "event=ask", "event=idle"]);
}));

await check("agent-push-smart, reporters with `prompted`: an agent-started continuation after done is not a round; the follow-up's result is", () => withFixture(async (f) => {
	// The sequence of session 01a1c313 as a reporter that marks `working` writes it: 073 was started by an advisor
	// message, not a prompt; 245 by the coordinator's follow-up, typed into the session.
	const name = "agent-push-smart";
	const session = "01a1c313-0982-718e-b686-6bf23cddede2";
	const ev = (type, seq, ts, extra = {}) => f.event(type, 1794274167959000 + seq, { name, session, ts, pid: 4059262, ...extra });
	const done = (seq, ts, text) => ev("result", seq, ts, { text, result: { status: "done", path: "/runs/agent-push-smart/RESULT.md", version: String(seq).padStart(16, "0"), retro: false } });
	await f.start([f.watched(name, "local", "2026-11-10 09:29:20")]);
	f.append(done(72, "2026-11-10T02:35:33.557Z", "round 1 done"));
	await f.tailer.poke();
	f.append(ev("working", 73, "2026-11-10T02:35:51.384Z", { prompted: false }));
	f.append(done(75, "2026-11-10T02:37:18.461Z", "round 1 done, again"));
	await f.tailer.poke();
	f.writeRules([f.watched(name, "local", "2026-11-10 13:26:19")]);
	await f.tailer.poke();
	equal(f.calls.filter((call) => call[0] === "agent").length, 0, "075 does not remove the watch");
	f.append(ev("working", 245, "2026-11-10T05:26:22.799Z", { prompted: true }));
	f.append(done(247, "2026-11-10T05:26:52.523Z", "retro done"));
	f.append(ev("working", 248, "2026-11-10T05:27:11.014Z", { prompted: false }));
	f.append(done(249, "2026-11-10T05:27:26.268Z", "retro done, again"));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], [`agents:${name}:result:${"72".padStart(16, "0")}`, `agents:${name}:result:${"75".padStart(16, "0")}`, `agents:${name}:result:${"247".padStart(16, "0")}`, `agents:${name}:result:${"249".padStart(16, "0")}`]);
	equal(f.calls.filter((call) => call[0] === "agent").length, 0, "247 does not remove the watch");
	ok(!f.warnings.some((w) => /seq (1794274167959075|1794274167959249)/.test(w)), "a new version is a row, not a dropped card");
}));

await check("agent-push-smart 2026-11-10, the stream as written (no `prompted`): 075 is dropped loudly and 247 makes its card", () => withFixture(async (f) => {
	// The non-heartbeat events of session 01a1c313 from ~/.wayne/inbox/agent-events.jsonl, unchanged but for `text` and
	// `sessionFile` (left out: no rule reads them). Before the fix, 075 became card #394 on re-registration and retired
	// the name, and 247 was held forever with no card and no warning.
	const name = "agent-push-smart";
	const session = "00000000-0000-4000-8000-000000000001";
	const result = (seq) => ({ path: "/tmp/demo/RESULT.md", status: "done", version: String(seq).padStart(16, "0"), retro: false });
	const real = (seq, type, ts) => ({ v: 1, ts, name, host: "example-host", pid: 1001, session, seq: 1794274167959000 + seq, type, ...(type === "result" ? { result: result(seq) } : {}) });
	const key = (seq) => `agents:${name}:result:${String(seq).padStart(16, "0")}`;
	await f.start([f.watched(name, "local", "2026-11-10 09:29:20")]);
	f.append(real(62, "working", "2026-11-10T02:26:58.181Z"));
	f.append(real(72, "result", "2026-11-10T02:35:33.557Z"));
	await f.tailer.poke();
	f.append(real(73, "working", "2026-11-10T02:35:51.384Z"));
	f.append(real(75, "result", "2026-11-10T02:37:18.461Z"));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], [key(72), key(75)], "an unprompted working starts a new round");
	// The coordinator registers the name again for its follow-up (05:26:19Z), before the follow-up's first event.
	f.writeRules([f.watched(name, "local", "2026-11-10 13:26:19")]);
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], [key(72), key(75)], "075 stays a card; the re-registration does not drop it");
	equal(f.calls.filter((call) => call[0] === "agent").length, 0, "075 does not remove the watch");
	ok(!f.warnings.some((w) => w.includes(`seq ${1794274167959075}`)), "075 is a card, not a drop");
	f.append(real(245, "working", "2026-11-10T05:26:22.799Z"));
	f.append(real(247, "result", "2026-11-10T05:26:52.523Z"));
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], [key(72), key(75), key(247)], "247 makes its card");
	equal(f.calls.filter((call) => call[0] === "agent").length, 0, "247 does not remove the watch");
	f.append(real(248, "working", "2026-11-10T05:27:11.014Z"));
	f.append(real(249, "result", "2026-11-10T05:27:26.268Z"));
	await f.tailer.poke();
	// 249 is held like 075 was: a registration would drop it with a warning, as above.
	deepStrictEqual([...f.rows.keys()], [key(72), key(75), key(247), key(249)], "249 is the follow-up's second result, so it is a card");
	f.advance(1000);
	f.writeRules([f.watched(name, "local", f.since())]);
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], [key(72), key(75), key(247), key(249)], "249 is a card");
	ok(!f.warnings.some((w) => w.includes(`seq ${1794274167959249}`)), "249 is a card, not a drop");
}));

await check("no `prompted`: a follow-up whose result repeats the retiring one still makes its card when it asked first", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("result", 1, { text: "done", result: { status: "done", path: "/answer", version: "0000000000000001", retro: false } }));
	await f.tailer.poke();
	f.append(f.event("working", 2));
	f.append(f.event("ask", 3, { ask: { kind: "ask", question: "Which branch?" } }));
	f.append(f.event("result", 4, { text: "again", result: { status: "done", path: "/answer", version: "0000000000000004", retro: false } }));
	await f.tailer.poke();
	f.advance(1000);
	f.writeRules([f.watched("one", "local", f.since())]);
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:result:0000000000000001", "agents:one:ask:session:3", "agents:one:result:0000000000000004"]);
	equal(f.warnings.length, 0);
}));

await check("a prompted follow-up that finishes before re-registration still makes its cards", () => withFixture(async (f) => {
	await f.start();
	f.append(f.event("result", 1, { text: "done", result: { status: "done", path: "/answer", version: "0000000000000001", retro: false } }));
	await f.tailer.poke();
	// The same shape as 073-075 above, but the coordinator's prompt started it: [working, ask, result done], all before `agent add`.
	f.append(f.event("working", 2, { prompted: true }));
	f.append(f.event("ask", 3, { ask: { kind: "ask", question: "Which branch?" } }));
	f.append(f.event("result", 4, { text: "again", result: { status: "done", path: "/answer", open: "none", version: "0000000000000004", retro: false } }));
	await f.tailer.poke();
	equal(f.rows.size, 3, "the follow-up is recorded as it happens");
	f.advance(1000);
	f.writeRules([f.watched("one", "local", f.since())]);
	await f.tailer.poke();
	deepStrictEqual([...f.rows.keys()], ["agents:one:result:0000000000000001", "agents:one:ask:session:3", "agents:one:result:0000000000000004"]);
	equal(f.calls.filter((call) => call[0] === "agent").length, 0);
	equal(f.warnings.length, 0);
}));

await check("invalid lines advance but corrupt cursors fail startup", () => withFixture(async (f) => {
	await f.start();
	f.append("bad json\n");
	f.append({ v: 2, name: "one" });
	f.append(f.event("idle", 1));
	await f.tailer.poke();
	equal(f.rows.size, 1);
	equal(f.saved().hosts.local.offset, fs.statSync(f.file).size);
	equal(f.warnings.length, 2);
	f.tailer.stop();
	withWrite(f.store.root, (db) => {
		db.prepare("UPDATE cursors SET value = 'not JSON' WHERE bot_slug = ? AND name = 'agent-events'").run(f.store.slug);
	});
	throws(() => f.tailer.start(), InboxError);
}));

await check("real ssh child reconnects from the advanced byte offset", () => withFixture(async (f) => {
	const oldPath = process.env.PATH;
	const oldFixture = process.env.AGENT_TEST_FIXTURE;
	const oldLog = process.env.AGENT_TEST_LOG;
	try {
		const bin = path.join(f.dir, "bin");
		const log = path.join(f.dir, "ssh.log");
		const data = path.join(f.dir, "remote.jsonl");
		fs.mkdirSync(bin);
		fs.writeFileSync(path.join(bin, "ssh"), '#!/bin/sh\nfor arg do cmd=$arg; done\no=${cmd#*" o="}; o=${o%%;*}\nprintf "%s\\n" "$o" >> "$AGENT_TEST_LOG"\nprintf "#start %s 1\\n" "$o"\ntail -c "+$((o+1))" "$AGENT_TEST_FIXTURE"\n', { mode: 0o755 });
		const line = `${JSON.stringify(f.event("idle", 9, { text: "remote \u4e2d\u6587" }))}\n`;
		fs.writeFileSync(data, line);
		process.env.PATH = `${bin}:${oldPath}`;
		process.env.AGENT_TEST_FIXTURE = data;
		process.env.AGENT_TEST_LOG = log;
		f.tailer.stop();
		f.tailer = new AgentTailer({ store: f.store, inbox: f.inbox, now: () => f.clock, backoffMs: 25, warn: (message) => f.warnings.push(message), onChange: () => f.changes.emit("change") });
		await f.start([f.watched("one", "fakehost")]);
		await f.waitUntil(() => fs.existsSync(log) && fs.readFileSync(log, "utf8").trim().split("\n").length >= 2 && f.tailer.status().includes("link down"));
		const offsets = fs.readFileSync(log, "utf8").trim().split("\n").map(Number);
		deepStrictEqual(offsets.slice(0, 2), [0, Buffer.byteLength(line)]);
		equal(f.rows.size, 1);
	} finally {
		if (oldPath === undefined) delete process.env.PATH; else process.env.PATH = oldPath;
		if (oldFixture === undefined) delete process.env.AGENT_TEST_FIXTURE; else process.env.AGENT_TEST_FIXTURE = oldFixture;
		if (oldLog === undefined) delete process.env.AGENT_TEST_LOG; else process.env.AGENT_TEST_LOG = oldLog;
	}
}, { backoffMs: 25 }));

await check("AgentTailer.readEntries reads agent_watches and defaults empty host to local", () => withFixture((f) => {
	deepStrictEqual(f.tailer.readEntries(), []);
	writeAgents(f.store, [{ name: "one", mux: "tern", pane: "1", host: "", push: true, generation: "one" }]);
	deepStrictEqual(f.tailer.readEntries().map((entry) => [entry.name, entry.host]), [["one", "local"]]);
}));

/** The status of the agent card `agent:alfred:<name>` on the board, or undefined when there is none. */
function agentCardStatus(store, name) {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
	try {
		return db?.prepare("SELECT status FROM board_cards WHERE source_key = ?").get(`agent:alfred:${name}`)?.status;
	} finally {
		db?.close();
	}
}

// U5: the tailer's phase lines move the watch's bound card through the phase projection (RED on 02f0ce2: card stays working)
await check("U5: working, ask, ask-resolved, idle lines move the bound card working, needs_you, working, waiting", () =>
	withFixture(async (f) => {
		makeBot(path.join(f.dir, "bots"), "alfred", { inbox: f.dir });
		const liveAgent = async () => ({
			alive: true, agent: "omp", agent_pid: 17, session: "/s/0001_session.jsonl", cwd: "/w", state: "", smtime: Math.floor(Date.now() / 1000),
			waiting: false, text: "", rmtime: 0, rfile: "", rhash: "", rstatus: "", ropen_text: "", rverified: "", now: Math.floor(Date.now() / 1000), events: 0,
		});
		await addAgent(f.store, { name: "one", mux: "tern", pane: "1" }, liveAgent);
		f.tailer.start();
		const statuses = [];
		for (const [seq, type, extra] of [
			[1, "working", {}],
			[2, "ask", { ask: { kind: "ask", question: "Choose?" } }],
			[3, "ask-resolved", {}],
			[4, "idle", { text: "done" }],
		]) {
			f.append(f.event(type, seq, { ts: new Date().toISOString(), ...extra }));
			await f.tailer.poke();
			statuses.push(agentCardStatus(f.store, "one"));
		}
		deepStrictEqual(statuses, ["working", "needs_you", "working", "waiting"]);
	}));

/** Starts one live bound watch `one` with its card, through the real CLI add; returns the fixture with the tailer started. */
async function boundWatch(f) {
	makeBot(path.join(f.dir, "bots"), "alfred", { inbox: f.dir });
	const liveAgent = async () => ({
		alive: true, agent: "omp", agent_pid: 17, session: "/s/0001_session.jsonl", cwd: "/w", state: "", smtime: Math.floor(Date.now() / 1000),
		waiting: false, text: "", rmtime: 0, rfile: "", rhash: "", rstatus: "", ropen_text: "", rverified: "", now: Math.floor(Date.now() / 1000), events: 0,
	});
	await addAgent(f.store, { name: "one", mux: "tern", pane: "1" }, liveAgent);
	f.tailer.start();
	return f;
}

// U6: an idle line with an error makes the card needs_you and the record carries the error; the next working clears both
await check("U6: idle with error is needs_you and keeps the error; the next working is working with no error", () =>
	withFixture(async (f) => {
		await boundWatch(f);
		f.append(f.event("idle", 1, { ts: new Date().toISOString(), text: "stopped", error: "503 service unavailable" }));
		await f.tailer.poke();
		equal(agentCardStatus(f.store, "one"), "needs_you");
		equal(f.observed().one.error, "503 service unavailable");
		f.append(f.event("working", 2, { ts: new Date().toISOString() }));
		await f.tailer.poke();
		equal(agentCardStatus(f.store, "one"), "working");
		equal("error" in f.observed().one, false, "a working record has no error");
	}));

// U20: ended is not a lifecycle signal; the probe owns the gone transition when the pane has no agent.
await check("U20: tailer ended is ignored, then the probe reports the gone row and mark", () =>
	withFixture(async (f) => {
		await boundWatch(f);
		f.append(f.event("idle", 1, { ts: new Date().toISOString(), text: "done" }));
		await f.tailer.poke();
		const phase = f.observed().one.phase;
		f.append(f.event("ended", 2, { ts: new Date().toISOString() }));
		await f.tailer.poke();
		equal(agentGone(f.store, "one"), false, "the tailer does not mark a watch gone");
		equal(f.observed().one.phase, phase, "the tailer does not change the observed phase");
		fs.writeFileSync(f.rules, YAML.stringify({ agents: { "*": [
			{ when: { event: "ended", state: "gone" }, action: "notify", tag: "agent-ended" },
			{ action: "notify", tag: "agent" },
		] } }));
		const logs = [];
		await probeAgents(f.store, {
			stallMin: 30,
			digestMin: 30,
			noDigest: true,
			log: (line) => logs.push(line),
			probe: async () => ({ alive: false, agent: "", agent_pid: 0, session: "", cwd: "", state: "", smtime: 0, waiting: false, text: "", rmtime: 0, rfile: "", rhash: "", rstatus: "", ropen_text: "", now: Date.now() / 1000 }),
		});
		const gone = liveRows(f.store).find((row) => row.key.startsWith("agents:one:gone:"));
		ok(gone, "the probe writes a gone row");
		equal(gone.key, "agents:one:gone:17");
		equal(gone.tag, "agent-ended");
		ok(logs.some((line) => line.startsWith("one: ended gone ->")), "the probe event is ended");
		equal(f.observed().one.phase, "gone", "the probe changes the observed phase");
		equal(agentGone(f.store, "one"), true, "the probe marks the watch gone");
	}));

// U8: a repeated result or started (phase and error unchanged) leaves an explicit working card as working
await check("U8: a repeated result and a started line leave an explicit working card as working", () =>
	withFixture(async (f) => {
		await boundWatch(f);
		f.append(f.event("idle", 1, { ts: new Date().toISOString(), text: "done" }));
		await f.tailer.poke();
		equal(agentCardStatus(f.store, "one"), "waiting");
		// An explicit working set on the bound card, with the record unchanged.
		const db = openBoard({ root: f.store.root, busyTimeoutMs: 5000, create: false });
		db.prepare("UPDATE board_cards SET status = 'working' WHERE source_key = ?").run("agent:alfred:one");
		db.close();
		f.append(f.event("started", 2, { ts: new Date().toISOString() }));
		f.append(f.event("result", 3, { ts: new Date().toISOString(), text: "again", result: { status: "done", path: "/r", version: "v3", retro: false } }));
		await f.tailer.poke();
		equal(agentCardStatus(f.store, "one"), "working");
	}));

/** Whether the watch's entry carries the gone mark `markGone` writes. */
function agentGone(store, name) {
	return readAgents(store).find((e) => e.name === name)?.gone !== undefined;
}

// U9: a projection that throws rolls back its savepoint alone: the cursor commits, the card is unchanged, the failure is logged, and wb board auto sync recovers
await check("U9: a failing projection commits the cursor, leaves the card, logs the watch, and auto sync projects", () =>
	withFixture(async (f) => {
		await boundWatch(f);
		const db = openBoard({ root: f.store.root, busyTimeoutMs: 5000, create: false });
		db.exec("CREATE TRIGGER fail_phase_card BEFORE UPDATE OF status ON board_cards BEGIN SELECT RAISE(ABORT, 'card write refused'); END");
		db.close();
		const logged = [];
		const orig = console.error;
		console.error = (...a) => logged.push(a.map(String).join(" "));
		try {
			f.append(f.event("ask", 1, { ts: new Date().toISOString(), ask: { kind: "ask", question: "now?" } }));
			await f.tailer.poke();
		} finally {
			console.error = orig;
		}
		equal(f.observed().one.phase, "asking", "the cursor committed the phase");
		equal(agentCardStatus(f.store, "one"), "working", "the card is unchanged");
		ok(logged.some((l) => l.includes("wayne-bot: auto card agent-phase one failed")), logged.join("\n"));
		const db2 = openBoard({ root: f.store.root, busyTimeoutMs: 5000, create: false });
		db2.exec("DROP TRIGGER fail_phase_card");
		db2.close();
		await board(["auto", "sync"]);
		equal(agentCardStatus(f.store, "one"), "needs_you", "wb board auto sync repairs the card");
	}));

await check("U9: a probe's failing gone projection commits the gone mark and auto sync repairs the card", () =>
	withFixture(async (f) => {
		await boundWatch(f);
		fs.writeFileSync(f.rules, YAML.stringify({ agents: { "*": [{ action: "notify", tag: "agent" }] } }));
		const db = openBoard({ root: f.store.root, busyTimeoutMs: 5000, create: false });
		db.exec("CREATE TRIGGER fail_phase_card BEFORE UPDATE OF status ON board_cards BEGIN SELECT RAISE(ABORT, 'card write refused'); END");
		db.close();
		const logged = [];
		const orig = console.error;
		console.error = (...a) => logged.push(a.map(String).join(" "));
		try {
			await probeAgents(f.store, {
				stallMin: 30, digestMin: 30, noDigest: true,
				probe: async () => ({ alive: false, agent: "", agent_pid: 0, session: "", cwd: "", state: "", smtime: 0, waiting: false, text: "", rmtime: 0, rfile: "", rhash: "", rstatus: "", ropen_text: "", now: Date.now() / 1000 }),
			});
		} finally {
			console.error = orig;
		}
		equal(f.observed().one.phase, "gone", "the probe committed gone");
		equal(agentGone(f.store, "one"), true, "the gone mark committed");
		equal(agentCardStatus(f.store, "one"), "working", "the card is unchanged");
		ok(logged.some((l) => l.includes("wayne-bot: auto card agent") && l.includes("failed")), logged.join("\n"));
		const db2 = openBoard({ root: f.store.root, busyTimeoutMs: 5000, create: false });
		db2.exec("DROP TRIGGER fail_phase_card");
		db2.close();
		await board(["auto", "sync"]);
		equal(agentCardStatus(f.store, "one"), "open", "wb board auto sync repairs the gone card");
	}));

// U34: a record from an earlier dispatch is stale for the new dispatch; the re-add lifts the card, and the new session's first started + idle/ask line projects it
for (const [stale, line, want] of [["idle", "idle", "waiting"], ["asking", "ask", "needs_you"]]) {
	await check(`U34: a stale ${stale} record lifts on re-add, then started + ${line} projects to ${want}`, () =>
		withFixture(async (f) => {
			makeBot(path.join(f.dir, "bots"), "alfred", { inbox: f.dir });
			const liveAgent = async () => ({
				alive: true, agent: "omp", agent_pid: 17, session: "/s/0001_session.jsonl", cwd: "/w", state: "", smtime: Math.floor(Date.now() / 1000),
				waiting: false, text: "", rmtime: 0, rfile: "", rhash: "", rstatus: "", ropen_text: "", rverified: "", now: Math.floor(Date.now() / 1000), events: 0,
			});
			await addAgent(f.store, { name: "one", mux: "tern", pane: "1" }, liveAgent);
			// The earlier dispatch's record, older than the re-add's since.
			await updateObserved(f.store, (state) => {
				state.watches.one.phase = stale;
				state.watches.one.at = Date.now() - 60_000;
			});
			const card = openBoard({ root: f.store.root, busyTimeoutMs: 5000, create: false });
			const id = card.prepare("SELECT id FROM board_cards WHERE source_key = ?").get("agent:alfred:one").id;
			card.close();
			await addAgent(f.store, { name: "one", mux: "tern", pane: "1", card: id }, liveAgent);
			equal(agentCardStatus(f.store, "one"), "working", "the re-add lifts the card");
			f.tailer.start();
			const extra = line === "ask" ? { ask: { kind: "ask", question: "now?" } } : { text: "done" };
			f.append(f.event("started", 1, { ts: new Date().toISOString() }));
			f.append(f.event(line, 2, { ts: new Date().toISOString(), ...extra }));
			await f.tailer.poke();
			equal(agentCardStatus(f.store, "one"), want);
			const eventsBefore = boardEventCount(f.store, id);
			f.append(f.event(line, 3, { ts: new Date().toISOString(), ...extra }));
			await f.tailer.poke();
			equal(boardEventCount(f.store, id), eventsBefore, "replaying the same line adds no board event");
			equal(agentCardStatus(f.store, "one"), want);
		}));
}

function boardEventCount(store, cardId) {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
	try {
		return db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE card_id = ?").get(cardId).n;
	} finally {
		db.close();
	}
}

// U21: an appended line reaches the card through the directory watch, without a tick; a watch failure is logged once and the tick still delivers
await check("U21: an appended working line projects within 1 s without a tick", () =>
	withFixture(async (f) => {
		await boundWatch(f);
		f.append(f.event("idle", 1, { ts: new Date().toISOString(), text: "done" }));
		await f.tailer.poke();
		equal(agentCardStatus(f.store, "one"), "waiting");
		f.append(f.event("working", 2, { ts: new Date().toISOString() }));
		const deadline = Date.now() + 1000;
		while (agentCardStatus(f.store, "one") !== "working") {
			if (Date.now() > deadline) throw new Error("the line was not applied within 1 s");
			await new Promise((resolve) => setTimeout(resolve, 25));
		}
	}));

await check("U21: a watch failure is logged once and the tick still delivers the line", () =>
	withFixture(async (f) => {
		await boundWatch(f);
		f.tailer["watcher"].emit("error", new Error("watch broken"));
		f.append(f.event("ask", 1, { ts: new Date().toISOString(), ask: { kind: "ask", question: "now?" } }));
		await f.tailer.tick();
		equal(agentCardStatus(f.store, "one"), "needs_you", "the tick delivers the line");
		equal(f.warnings.filter((l) => l.includes("watch broken")).length, 1, "the failure is logged once");
	}));

process.exit(failed === 0 ? 0 : 1);
