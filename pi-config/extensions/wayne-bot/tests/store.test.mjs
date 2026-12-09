/**
 * U32/U33/U34: InboxStore isolation, cliStore precedence, running key, child env, source invariants,
 * shared host-wide agent-events.jsonl with separate tailer cursors/ledgers, and bin/ script resolution.
 */
import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createRequire, syncBuiltinESMExports } from "node:module";
import fc from "fast-check";
import { createJiti, PI } from "./host.mjs";

const req = createRequire(import.meta.url);
const cjsFs = req("node:fs");
let activeWriteSpy = null;
for (const fn of ["writeFileSync", "appendFileSync"]) {
	const orig = cjsFs[fn];
	cjsFs[fn] = function (file, ...rest) {
		if (activeWriteSpy) activeWriteSpy(fn, String(file));
		return orig.call(this, file, ...rest);
	};
}
{
	const origRename = cjsFs.renameSync;
	cjsFs.renameSync = function (oldPath, newPath) {
		if (activeWriteSpy) activeWriteSpy("renameSync", String(newPath), String(oldPath));
		return origRename.call(this, oldPath, newPath);
	};
}
{
	const origCopy = cjsFs.copyFileSync;
	cjsFs.copyFileSync = function (src, dest, ...rest) {
		if (activeWriteSpy) activeWriteSpy("copyFileSync", String(dest));
		return origCopy.call(this, src, dest, ...rest);
	};
}
{
	const cjsSqlite = req("node:sqlite");
	const OrigDatabaseSync = cjsSqlite.DatabaseSync;
	const dbFiles = new WeakMap();
	cjsSqlite.DatabaseSync = class extends OrigDatabaseSync {
		constructor(file, ...rest) {
			super(file, ...rest);
			dbFiles.set(this, String(file));
		}
	};
	const origExec = OrigDatabaseSync.prototype.exec;
	OrigDatabaseSync.prototype.exec = function (sql, ...rest) {
		if (activeWriteSpy && /^BEGIN IMMEDIATE\b/i.test(String(sql))) {
			const file = dbFiles.get(this);
			if (file) activeWriteSpy("sqliteExec", file);
		}
		return origExec.call(this, sql, ...rest);
	};
}
syncBuiltinESMExports();

const WAYNE_BOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const BIN_DIR = join(WAYNE_BOT, "bin");
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

const { cliStore, openStore, storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { jobDefinition, readJobs, runDue, settle, writeJobs, parseStamp } = await jiti.import("../inbox/cli/jobs.ts");
const { patchRunState, RUN_FIELDS } = await jiti.import("../state/schedule.ts");

function seedJobs(store, list) {
	writeJobs(store, list.map(jobDefinition));
	for (const j of list) {
		const state = {};
		for (const k of RUN_FIELDS) {
			if (j[k] !== undefined) state[k] = j[k];
		}
		patchRunState(store, j.name, () => state);
	}
}
const { InboxError, recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
import { archived, live } from "../inbox/tests/rows.mjs";
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const { addThen, checkThens } = await jiti.import("../inbox/cli/thens.ts");
const { getCursor } = await jiti.import("../state/cursors.ts");
const { AgentTailer } = await jiti.import("../inbox/agents.ts");
const { BotNotFound, createBot } = await jiti.import("../bots/registry.ts");
const { createHost } = await jiti.import("../bots/host.ts");

let failed = 0;
async function check(label, fn) {
	const savedBots = process.env.WAYNE_BOTS_DIR;
	process.env.WAYNE_BOTS_DIR = mkdtempSync(join(tmpdir(), "wayne-bot-store-bots-"));
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		rmSync(process.env.WAYNE_BOTS_DIR, { recursive: true, force: true });
		if (savedBots === undefined) delete process.env.WAYNE_BOTS_DIR;
		else process.env.WAYNE_BOTS_DIR = savedBots;
	}
}

function walkTsFiles(dir, out = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walkTsFiles(full, out);
		else if (entry.name.endsWith(".ts")) out.push(full);
	}
	return out;
}

const savedEnv = {
	HOME: process.env.HOME,
	WAYNE_BOTS_DIR: process.env.WAYNE_BOTS_DIR,
	WAYNE_BOT: process.env.WAYNE_BOT,
	WAYNE_INBOX_DIR: process.env.WAYNE_INBOX_DIR,
	WAYNE_BOT_INBOX: process.env.WAYNE_BOT_INBOX,
	INBOX_AGENT: process.env.INBOX_AGENT,
	PATH: process.env.PATH,
};

function restoreEnv() {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-store-"));
try {
	await check("U32: openStore resolves under dir, exposes env(), and rejects relative paths", () => {
		const dir = join(tmp, "s1");
		const store = openStore(dir, "alfred", dir);
		strictEqual(store.dir, dir);
		strictEqual(store.file("cursors", "session-push.id"), join(dir, "cursors", "session-push.id"));
		deepStrictEqual(store.env(), { WAYNE_BOT_INBOX: dir });
		throws(() => openStore("rel/dir", "alfred", process.env.WAYNE_BOTS_DIR), (e) => e instanceof InboxError && /absolute/.test(e.message));
	});

	await check("U32: cliStore precedence (--bot > WAYNE_BOT_INBOX > WAYNE_INBOX_DIR > default bot) and missing default BotNotFound", () => {
		const botsDir = join(tmp, "bots");
		const homeDir = join(tmp, "home-u32");
		mkdirSync(homeDir, { recursive: true });
		process.env.HOME = homeDir;
		process.env.WAYNE_BOTS_DIR = botsDir;
		delete process.env.WAYNE_BOT;
		delete process.env.WAYNE_INBOX_DIR;
		delete process.env.WAYNE_BOT_INBOX;

		throws(
			() => cliStore({}),
			(e) => e instanceof BotNotFound && e.message.includes("bot new wayne --name Wayne --inbox ~/.wayne/inbox"),
		);

		const wayne = createBot("wayne", { name: "Wayne" }, botsDir);
		const two = createBot("two", { name: "Two" }, botsDir);
		const envInbox = join(tmp, "env-inbox");
		// Each env dir names its own profile: an unowned dir fails the owner check (U3), which is not this test's subject.
		const envBot = createBot("env-bot", { name: "Env", inbox: envInbox }, botsDir);
		const firstBot = createBot("first-bot", { name: "First", inbox: join(tmp, "bot-inbox-first") }, botsDir);

		process.env.WAYNE_INBOX_DIR = envInbox;
		strictEqual(cliStore({ bot: "two" }).dir, two.inbox, "--bot overrides WAYNE_INBOX_DIR");
		strictEqual(cliStore({}).dir, envBot.inbox, "WAYNE_INBOX_DIR overrides default bot");
		process.env.WAYNE_BOT_INBOX = firstBot.inbox;
		strictEqual(cliStore({}).dir, firstBot.inbox, "WAYNE_BOT_INBOX overrides WAYNE_INBOX_DIR");

		delete process.env.WAYNE_INBOX_DIR;
		delete process.env.WAYNE_BOT_INBOX;
		strictEqual(cliStore({}).dir, wayne.inbox, "falls back to default bot");
	});

	await check("U32: running key is scoped per store so A's running probe does not block B's probe", async () => {
		const dirA = join(tmp, "run-a");
		const dirB = join(tmp, "run-b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });
		const storeA = openStore(dirA, "alfred", process.env.WAYNE_BOTS_DIR);
		const storeB = openStore(dirB, "beta", process.env.WAYNE_BOTS_DIR);
		const dueAt = "2026-11-10 12:00";
		const at = parseStamp(dueAt);

		seedJobs(storeA, [{
			name: "probe",
			enabled: true,
			every: 1,
			next_fire: dueAt,
			action: { kind: "shell", argv: ["node", "-e", "setTimeout(() => console.log('slow-a'), 1200)"] },
		}]);
		seedJobs(storeB, [{
			name: "probe",
			enabled: true,
			every: 1,
			next_fire: dueAt,
			action: { kind: "shell", argv: ["node", "-e", "console.log('fast-b')"] },
		}]);

		let aDone = false;
		const pA = runDue(storeA, { session: false }, at).then((lines) => {
			aDone = true;
			return lines;
		});
		await new Promise((r) => setTimeout(r, 150));
		deepStrictEqual(await runDue(storeA, { session: false }, at), [], "storeA's own probe is skipped while running");
		const linesB = await runDue(storeB, { session: false }, at);
		strictEqual(aDone, false, "storeB's probe finished before storeA's slow probe");
		ok(linesB[0]?.startsWith("ok probe "), linesB.join("\n"));
		const linesA = await pA;
		ok(linesA[0]?.startsWith("ok probe "), linesA.join("\n"));
		strictEqual(live(storeA)[0]?.note, "slow-a");
		strictEqual(live(storeB)[0]?.note, "fast-b");
	});

	await check("U32: shell and headless prompt jobs for B see WAYNE_BOT_INBOX === B.inbox and bin/ first on PATH", async () => {
		const dirB = join(tmp, "child-b");
		const fakeBin = join(tmp, "fake-omp-bin");
		const decoyBin = join(tmp, "decoy-bin");
		mkdirSync(dirB, { recursive: true });
		mkdirSync(fakeBin, { recursive: true });
		mkdirSync(decoyBin, { recursive: true });
		const storeB = openStore(dirB, "bravo", process.env.WAYNE_BOTS_DIR);

		const fakeOmp = join(fakeBin, "omp");
		writeFileSync(fakeOmp, '#!/usr/bin/env node\nconsole.log(JSON.stringify({ dir: process.env.WAYNE_BOT_INBOX, m365: process.env.WAYNE_INBOX_DIR, path0: (process.env.PATH || "").split(":")[0] }));\n');
		chmodSync(fakeOmp, 0o755);

		// A decoy watch-prs.sh earlier on PATH must be shadowed by wayne-bot/bin/
		const decoy = join(decoyBin, "watch-prs.sh");
		writeFileSync(decoy, "#!/bin/sh\necho decoy\n");
		chmodSync(decoy, 0o755);

		delete process.env.INBOX_AGENT;
		process.env.PATH = `${decoyBin}:${fakeBin}:${savedEnv.PATH ?? ""}`;
		process.env.WAYNE_INBOX_DIR = join(tmp, "unrelated-parent-env");

		const dueAt = "2026-11-10 12:00";
		seedJobs(storeB, [
			{
				name: "shell-env",
				enabled: true,
				every: 1,
				next_fire: dueAt,
				action: { kind: "shell", argv: ["node", "-e", 'console.log(JSON.stringify({ dir: process.env.WAYNE_BOT_INBOX, m365: process.env.WAYNE_INBOX_DIR, path0: (process.env.PATH || "").split(":")[0] }))'] },
			},
			{
				name: "prompt-env",
				enabled: true,
				every: 1,
				next_fire: dueAt,
				action: { kind: "prompt", text: "check env" },
			},
		]);

		const lines = await runDue(storeB, { session: false }, parseStamp(dueAt));
		strictEqual(lines.length, 2);
		ok(lines.every((l) => l.startsWith("ok ")), lines.join("\n"));
		const rows = live(storeB);
		strictEqual(rows.length, 2);
		for (const row of rows) {
			const parsed = JSON.parse(row.note);
			strictEqual(parsed.dir, storeB.dir, `${row.key} saw WAYNE_BOT_INBOX === B.inbox`);
			strictEqual(parsed.m365, join(tmp, "unrelated-parent-env"), `${row.key} kept the inherited WAYNE_INBOX_DIR`);
			strictEqual(parsed.path0, BIN_DIR, `${row.key} saw wayne-bot/bin first on PATH`);
		}
		strictEqual(readJobs(storeB).length, 2);
	});

	await check("U33: source scan verifies zero inboxDir/inboxFile, zero delivery DIR, WAYNE_BOT_INBOX confined to cliStore & InboxStore.env, and WAYNE_INBOX_DIR confined to cliStore & m365Dir", () => {
		const tsFiles = walkTsFiles(WAYNE_BOT);
		ok(tsFiles.length > 10);
		for (const file of tsFiles) {
			const rel = file.slice(WAYNE_BOT.length + 1);
			const text = readFileSync(file, "utf8");
			const lines = text.split("\n");
			lines.forEach((line, idx) => {
				const lineno = idx + 1;
				if (/\b(inboxDir|inboxFile)\b/.test(line)) {
					throw new Error(`${rel}:${lineno} references inboxDir/inboxFile: ${line.trim()}`);
				}
				if (/process\.env\.WAYNE_INBOX_DIR\s*=/.test(line)) {
					throw new Error(`${rel}:${lineno} assigns process.env.WAYNE_INBOX_DIR: ${line.trim()}`);
				}
				if (line.includes("process.env.WAYNE_INBOX_DIR")) {
					if (rel !== "inbox/cli/store.ts") {
						throw new Error(`${rel}:${lineno} reads process.env.WAYNE_INBOX_DIR outside store.ts: ${line.trim()}`);
					}
					const m365Start = text.indexOf("export function m365Dir");
					const cliStart = text.indexOf("export function cliStore");
					const pos = text.indexOf(line);
					ok((m365Start >= 0 && pos > m365Start && pos < cliStart) || (cliStart >= 0 && pos > cliStart), `${rel}:${lineno} reads process.env.WAYNE_INBOX_DIR outside m365Dir() and cliStore()`);
				}
				if (line.includes("process.env.WAYNE_BOT_INBOX")) {
					if (rel !== "inbox/cli/store.ts") {
						throw new Error(`${rel}:${lineno} reads process.env.WAYNE_BOT_INBOX outside store.ts: ${line.trim()}`);
					}
					const cliStart = text.indexOf("export function cliStore");
					const pos = text.indexOf(line);
					ok(cliStart >= 0 && pos > cliStart, `${rel}:${lineno} reads process.env.WAYNE_BOT_INBOX outside cliStore()`);
				}
				if (/\bWAYNE_INBOX_DIR\s*:/.test(line)) {
					if (rel !== "inbox/cli/store.ts") {
						throw new Error(`${rel}:${lineno} has WAYNE_INBOX_DIR object key outside store.ts: ${line.trim()}`);
					}
					const openStart = text.indexOf("export function openStore");
					const cliStart = text.indexOf("export function cliStore");
					const pos = text.indexOf(line);
					ok(openStart >= 0 && pos > openStart && pos < cliStart, `${rel}:${lineno} has WAYNE_INBOX_DIR key outside InboxStore.env()`);
				}
				if (/\bWAYNE_BOT_INBOX\s*:/.test(line)) {
					if (rel !== "inbox/cli/store.ts") {
						throw new Error(`${rel}:${lineno} has WAYNE_BOT_INBOX object key outside store.ts: ${line.trim()}`);
					}
					const openStart = text.indexOf("export function openStore");
					const cliStart = text.indexOf("export function cliStore");
					const pos = text.indexOf(line);
					ok(openStart >= 0 && pos > openStart && pos < cliStart, `${rel}:${lineno} has WAYNE_BOT_INBOX key outside InboxStore.env()`);
				}
			});
		}
		const delivery = readFileSync(join(WAYNE_BOT, "inbox", "delivery.ts"), "utf8");
		ok(!/\bconst\s+(DIR|LEDGER|LEASE_ID)\b/.test(delivery), "delivery.ts must not declare DIR, LEDGER, or LEASE_ID");
	});

	await check("U33: two AgentTailers over one host-wide agent-events.jsonl keep separate cursors and route only their own watches", async () => {
		const homeDir = join(tmp, "home-tailers");
		const dirA = join(tmp, "tail-a");
		const dirB = join(tmp, "tail-b");
		mkdirSync(dirA, { recursive: true });
		mkdirSync(dirB, { recursive: true });
		const eventsFile = join(homeDir, ".wayne", "inbox", "agent-events.jsonl");
		mkdirSync(dirname(eventsFile), { recursive: true });

		process.env.HOME = homeDir;
		const storeA = openStore(dirA, "alfred", process.env.WAYNE_BOTS_DIR);
		const storeB = openStore(dirB, "beta", process.env.WAYNE_BOTS_DIR);
		const rulesBase = 'agents:\n  "*":\n    - when: { event: ask }\n      tag: agent-ask\n      action: do\nagent_watch:\n';
		writeFileSync(storeA.file("rules.yaml"), `${rulesBase}  - name: alpha\n    host: local\n    mux: tern\n    pane: "1"\n`);
		writeFileSync(storeB.file("rules.yaml"), `${rulesBase}  - name: beta\n    host: local\n    mux: tern\n    pane: "2"\n`);

		const tailerA = new AgentTailer({ store: storeA, inbox: (args) => inbox(args, storeA), warn: () => {} });
		const tailerB = new AgentTailer({ store: storeB, inbox: (args) => inbox(args, storeB), warn: () => {} });
		tailerA.start();
		tailerB.start();
		try {
			const ev1 = JSON.stringify({ v: 1, ts: "2026-12-07T01:00:00.000Z", name: "alpha", pid: 101, session: "sa", seq: 1, type: "ask", ask: { id: "q1", kind: "ask", question: "For A?" } }) + "\n";
			writeFileSync(eventsFile, ev1);
			await tailerA.poke();

			const curA1 = getCursor(storeA, "agent-events");
			strictEqual(curA1.hosts.local.offset, Buffer.byteLength(ev1));

			const ev2 = JSON.stringify({ v: 1, ts: "2026-12-07T01:01:00.000Z", name: "beta", pid: 202, session: "sb", seq: 1, type: "ask", ask: { id: "q2", kind: "ask", question: "For B?" } }) + "\n";
			writeFileSync(eventsFile, ev1 + ev2);
			await tailerB.poke();

			const curB = getCursor(storeB, "agent-events");
			strictEqual(curB.hosts.local.offset, Buffer.byteLength(ev1 + ev2));
			strictEqual(getCursor(storeA, "agent-events").hosts.local.offset, Buffer.byteLength(ev1), "A's cursor stays separate from B's");

			await tailerA.poke();
			const curA2 = getCursor(storeA, "agent-events");
			strictEqual(curA2.hosts.local.offset, Buffer.byteLength(ev1 + ev2));

			const rowsA = live(storeA);
			const rowsB = live(storeB);
			deepStrictEqual(rowsA.map((r) => r.key), ["agents:alpha:ask:q1"]);
			deepStrictEqual(rowsB.map((r) => r.key), ["agents:beta:ask:q2"]);
		} finally {
			tailerA.stop();
			tailerB.stop();
		}
	});

	await check("I4 boundary: in-process inbox() takes its store and never falls back to the environment; cliStore is called only by main()", async () => {
		const envDir = join(tmp, "boundary-env");
		const storeDir = join(tmp, "boundary-store");
		mkdirSync(envDir, { recursive: true });
		mkdirSync(storeDir, { recursive: true });
		process.env.WAYNE_INBOX_DIR = envDir;
		const store = openStore(storeDir, "alfred", process.env.WAYNE_BOTS_DIR);

		// Without a store, inbox() must not read WAYNE_INBOX_DIR: it refuses rather than writing into the env dir.
		await rejects(() => inbox(["ask", "no store", "--key", "k0"]), (e) => e instanceof TypeError || e instanceof InboxError);
		ok(!existsSync(join(envDir, "ledger.tsv")) && !existsSync(join(envDir, "inbox.sqlite")), "no row written under WAYNE_INBOX_DIR");

		// --bot is a command-line flag: it cannot pick a store in-process either.
		await rejects(() => inbox(["--bot", "alpha", "ls"], store), (e) => e instanceof InboxError && /--bot is a command-line flag/.test(e.message));
		await rejects(() => inbox(["--bot=alpha", "ls"], store), (e) => e instanceof InboxError && /--bot is a command-line flag/.test(e.message));

		// With the store passed, the row lands in that store and nowhere else.
		const out = await inbox(["ask", "store-first", "--key", "k1"], store);
		ok(out.length > 0, "the ask command answers");
		ok(live(store).some((r) => r.subject === "store-first"), "row in the store's ledger");
		ok(!existsSync(join(envDir, "ledger.tsv")) && !existsSync(join(envDir, "inbox.sqlite")), "nothing in WAYNE_INBOX_DIR");

		// Only main() may build a store from --bot/env: cliStore's sole call site is main in main.ts.
		const mainSrc = readFileSync(join(WAYNE_BOT, "inbox", "cli", "main.ts"), "utf8");
		const callSites = mainSrc.split("\n").filter((line) => /\bcliStore\(/.test(line));
		strictEqual(callSites.length, 1, callSites.join("\n"));
		const mainStart = mainSrc.indexOf("export async function main(");
		ok(mainStart >= 0 && mainSrc.indexOf("cliStore(", mainStart) > mainStart, "the cliStore call is inside main()");
	});

	await check("U34: every recordDirect() call passes a store first, two stores isolate rows, and bin/ scripts resolve from wayne-bot/bin", async () => {
		for (const file of walkTsFiles(WAYNE_BOT)) {
			const rel = file.slice(WAYNE_BOT.length + 1);
			const text = readFileSync(file, "utf8");
			for (const m of text.matchAll(/\brecordDirect\s*\(([^)]*)/g)) {
				const before = text.slice(Math.max(0, m.index - 25), m.index);
				if (/function\s+$/.test(before)) continue;
				const firstArg = m[1].split(",")[0]?.trim() ?? "";
				ok(/^(?:[a-zA-Z_$][\w$]*\.)?store$/.test(firstArg), `${rel}: recordDirect first arg must be store or *.store, got ${JSON.stringify(firstArg)}`);
			}
		}

		const dir1 = join(tmp, "rec-1");
		const dir2 = join(tmp, "rec-2");
		mkdirSync(dir1, { recursive: true });
		mkdirSync(dir2, { recursive: true });
		const s1 = openStore(dir1, "alfred", process.env.WAYNE_BOTS_DIR);
		const s2 = openStore(dir2, "beta", process.env.WAYNE_BOTS_DIR);

		strictEqual(recordDirect(s1, "ask-wayne", "notify", "same-key", "One", "test"), "notify 1 ask-wayne");
		strictEqual(recordDirect(s2, "ask-wayne", "notify", "same-key", "Two", "test"), "notify 1 ask-wayne");
		deepStrictEqual(live(s1).map((r) => r.subject), ["One"]);
		deepStrictEqual(live(s2).map((r) => r.subject), ["Two"]);

		// bin/ scripts resolve from wayne-bot/bin/ in job children, and pr-ready.sh exits 2 on 1 arg
		const binCheck = join(tmp, "bin-check");
		mkdirSync(binCheck, { recursive: true });
		const storeBin = openStore(binCheck, "bin-check", process.env.WAYNE_BOTS_DIR);
		const dueAt = "2026-11-10 12:00";
		seedJobs(storeBin, [{
			name: "which-bins",
			enabled: true,
			every: 1,
			next_fire: dueAt,
			action: { kind: "shell", argv: ["bash", "-c", "command -v watch-prs.sh pr-ready.sh"] },
		}]);
		const binOut = await runDue(storeBin, { session: false }, parseStamp(dueAt));
		ok(binOut[0]?.startsWith("ok which-bins "), binOut.join("\n"));
		const resolved = live(storeBin)[0].note.split(/\s+/);
		deepStrictEqual(resolved, [join(BIN_DIR, "watch-prs.sh"), join(BIN_DIR, "pr-ready.sh")]);

		const oneArg = spawnSync(join(BIN_DIR, "pr-ready.sh"), ["o/r"], { encoding: "utf8" });
		strictEqual(oneArg.status, 2);
		match(oneArg.stderr, /usage: pr-ready\.sh <owner\/repo> <pr>/);

		// CLI --bot <slug> and $WAYNE_BOT route bin/inbox to each bot's own inbox
		const cliBots = join(tmp, "cli-bots");
		const cliHome = join(tmp, "cli-home");
		mkdirSync(cliHome, { recursive: true });
		const botA = createBot("alpha", { name: "Alpha" }, cliBots);
		const botB = createBot("beta", { name: "Beta" }, cliBots);
		const cliEnv = { ...savedEnv, HOME: cliHome, WAYNE_BOTS_DIR: cliBots };
		delete cliEnv.WAYNE_INBOX_DIR;
		delete cliEnv.WAYNE_BOT;
		const inboxBin = join(BIN_DIR, "inbox");
		const addA = spawnSync(inboxBin, ["--bot", "alpha", "ask", "Task for Alpha", "--key", "k1"], { encoding: "utf8", env: cliEnv });
		strictEqual(addA.status, 0, addA.stderr);
		const addB = spawnSync(inboxBin, ["ask", "Task for Beta", "--key", "k1"], { encoding: "utf8", env: { ...cliEnv, WAYNE_BOT: "beta" } });
		strictEqual(addB.status, 0, addB.stderr);
		const lsA = spawnSync(inboxBin, ["--bot", "alpha", "ls"], { encoding: "utf8", env: cliEnv });
		const lsB = spawnSync(inboxBin, ["--bot", "beta", "ls"], { encoding: "utf8", env: cliEnv });
		ok(lsA.stdout.includes("Task for Alpha") && !lsA.stdout.includes("Task for Beta"), lsA.stdout);
		ok(lsB.stdout.includes("Task for Beta") && !lsB.stdout.includes("Task for Alpha"), lsB.stdout);
		void botA;
		void botB;
	});

	await check("U31: Invariant 7 — two bots with same job name & thens across >=20 interleaved ticks never cross-write", async () => {
		const botAls = new AsyncLocalStorage();
		let runSeq = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.array(
					fc.record({
						bot: fc.constantFrom("a", "b"),
						op: fc.constantFrom("hostTick", "runDue", "checkThens", "settleProbe", "delay"),
					}),
					{ minLength: 6, maxLength: 14 },
				),
				async (steps) => {
					const seq = ++runSeq;
					const botsDir = join(tmp, `u31-${seq}`);
					const botA = createBot("alpha", { name: "Alpha" }, botsDir);
					const botB = createBot("beta", { name: "Beta" }, botsDir);
					const storeA = storeForBot(botA);
					const storeB = storeForBot(botB);

					const min0 = parseStamp("2026-11-10 12:00");
					const min1 = parseStamp("2026-11-10 12:01");
					const min2 = parseStamp("2026-11-10 12:02");
					const failFlagA = join(botA.inbox, "fail.flag");
					const failFlagB = join(botB.inbox, "fail.flag");
					const startLogA = join(botA.inbox, "starts.log");
					const startLogB = join(botB.inbox, "starts.log");

					const makeProbe = (tag, flag, slog) => ({
						name: "probe",
						enabled: true,
						every: 1,
						next_fire: "2026-11-10 12:00",
						action: {
							kind: "shell",
							argv: [
								"node",
								"-e",
								`const fs=require('fs');fs.appendFileSync(${JSON.stringify(slog)}, Date.now()+'\\n');if(fs.existsSync(${JSON.stringify(flag)})){console.error('ERR-${tag}');process.exit(1);}console.log('OK-${tag}');`,
							],
						},
					});
					seedJobs(storeA, [makeProbe(`A-${seq}`, failFlagA, startLogA)]);
					seedJobs(storeB, [makeProbe(`B-${seq}`, failFlagB, startLogB)]);

					// Arm one at: then per bot firing in the same minute
					recordDirect(storeA, "ask-wayne", "notify", `seed-a-${seq}`, `SEED-A-${seq}`, "test");
					recordDirect(storeB, "ask-wayne", "notify", `seed-b-${seq}`, `SEED-B-${seq}`, "test");
					addThen(storeA, "1", "at:2026-11-10 12:00", `THEN-A-${seq}`);
					addThen(storeB, "1", "at:2026-11-10 12:00", `THEN-B-${seq}`);

					const observed = { A: new Set(), B: new Set() };
					const tracked = /(?:^|\/)(wayne-bot\.sqlite|rules\.yaml|thens\.json|cursors\/[^/]+)(?:\.\d+\.tmp|\.tmp)?$/;
					activeWriteSpy = (_op, targetPath) => {
						if (!targetPath.startsWith(`${botsDir}/`)) return;
						const m = tracked.exec(targetPath);
						if (!m) return;
						const owner = botAls.getStore();
						ok(owner === "A" || owner === "B", `unattributed fs write to ${targetPath}`);
						const cat = m[1].startsWith("cursors/") ? "cursors" : m[1];
						// The state database is one file both bots write; every other tracked file stays inside the bot's inbox.
						if (cat !== "wayne-bot.sqlite") {
							const expectedDir = owner === "A" ? botA.inbox : botB.inbox;
							ok(targetPath.startsWith(`${expectedDir}/`), `cross-bot write! owner=${owner} wrote ${targetPath} (expected under ${expectedDir})`);
						}
						observed[owner].add(cat);
					};

					const ctxA = botAls.run("A", () => createHost(botA, { getCtx: () => undefined }));
					const ctxB = botAls.run("B", () => createHost(botB, { getCtx: () => undefined }));
					const inFlight = [];
					try {
						// Tick 1 (12:00, failing): both probe jobs start in the same tick and open incident rows
						writeFileSync(failFlagA, "1");
						writeFileSync(failFlagB, "1");
						botAls.run("A", () => ctxA.tick(min0, undefined));
						botAls.run("B", () => ctxB.tick(min0, undefined));
						await Promise.all([ctxA.idle(), ctxB.idle()]);

						ok(existsSync(startLogA) && existsSync(startLogB), "both probe jobs started in the same tick");
						ok(readJobs(storeA)[0]?.streak >= 1 && readJobs(storeB)[0]?.streak >= 1, "both probe jobs recorded initial failure");

						// Tick 2 (12:01, succeeding) + generated interleavings across min1 and min2
						rmSync(failFlagA, { force: true });
						rmSync(failFlagB, { force: true });
						botAls.run("A", () => ctxA.tick(min1, undefined));
						botAls.run("B", () => ctxB.tick(min1, undefined));

						let tickFlip = false;
						for (const step of steps) {
							const who = step.bot === "a" ? "A" : "B";
							const s = who === "A" ? storeA : storeB;
							const h = who === "A" ? ctxA : ctxB;
							const tag = `${who}-${seq}`;
							const at = tickFlip ? min2 : min1;
							tickFlip = !tickFlip;

							if (step.op === "hostTick") {
								botAls.run(who, () => h.tick(at, undefined));
							} else if (step.op === "runDue") {
								inFlight.push(botAls.run(who, () => runDue(s, { session: false }, at)));
							} else if (step.op === "checkThens") {
								inFlight.push(botAls.run(who, () => checkThens(s, { gh: false })));
							} else if (step.op === "settleProbe") {
								const cur = readJobs(s)[0];
								if (cur?.next_fire) {
									const fire = cur.next_fire.replace(" ", "T").replaceAll(":", "");
									botAls.run(who, () =>
										settle(s, "probe", fire, at, {
											action: "notify",
											status: "ok",
											detail: `OK-${tag}`,
											text: `OK-${tag}`,
										}),
									);
								}
							} else {
								await new Promise((r) => setTimeout(r, 15));
							}
						}

						// Ensure both bots finish any in-flight tick work, then run a clean succeeding min2 pass
						await Promise.allSettled(inFlight);
						await Promise.all([ctxA.idle(), ctxB.idle()]);
						rmSync(failFlagA, { force: true });
						rmSync(failFlagB, { force: true });
						await Promise.allSettled([
							botAls.run("A", () => runDue(storeA, { session: false }, min2)),
							botAls.run("B", () => runDue(storeB, { session: false }, min2)),
							botAls.run("A", () => checkThens(storeA, { gh: false })),
							botAls.run("B", () => checkThens(storeB, { gh: false })),
						]);
						await Promise.all([ctxA.idle(), ctxB.idle()]);

						for (const who of ["A", "B"]) {
							ok(observed[who].has("wayne-bot.sqlite"), `bot ${who} missing fs write spy observation for wayne-bot.sqlite; saw ${[...observed[who]].join(",")}`);
							ok(!observed[who].has("rules.yaml"), `bot ${who} must not write rules.yaml at runtime`);
						}
						ok(archived(storeA).some((r) => r.key === "incident:probe"), "bot A closed incident:probe to archive");
						ok(archived(storeB).some((r) => r.key === "incident:probe"), "bot B closed incident:probe to archive");
					} finally {
						ctxA.close();
						ctxB.close();
						activeWriteSpy = null;
					}
				},
			),
			{ numRuns: 20 },
		);
	});
} finally {
	restoreEnv();
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
