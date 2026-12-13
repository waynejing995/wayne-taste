/**
 * U36 (I10, S8, R4): rules.yaml holds static policy only. Hash it, run the runtime paths that an older build
 * wrote into it — heartbeat ticks (a real BotHost tick), runDue, a turn fire begin/settle, agent add/probe/close,
 * github poll, pr watch/unwatch, then-actions, hints — and assert the hash is unchanged, while each path really
 * changed runtime state in the database.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) unshare -rn node tests/rules-static.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti, PI } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});
const { Heartbeat } = await jiti.import("../bots/heartbeat.ts");
const { createHost } = await jiti.import("../bots/host.ts");
const { createBot, findBot } = await jiti.import("../bots/registry.ts");
const { initInbox } = await jiti.import("../inbox/cli/setup.ts");
const { recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const jobs = await jiti.import("../inbox/cli/jobs.ts");
const { addAgent, closeAgent, readAgents } = await jiti.import("../inbox/cli/agents.ts");
const { probeAgents } = await jiti.import("../inbox/cli/probe.ts");
const { addThen, checkThens, thenDone } = await jiti.import("../inbox/cli/thens.ts");
const { pollGithub } = await jiti.import("../inbox/cli/github/poll.ts");
const { readLive } = await jiti.import("../state/rows.ts");
const { listAgentWatches, unwatchPr, watchPr } = await jiti.import("../state/watches.ts");
const { runStates } = await jiti.import("../state/schedule.ts");
const { importAll, status: dbStatus } = await jiti.import("../state/legacy-import.ts");
const { dueJobs } = jobs;
const { ackHints, doneHint, dueHints, listHints, putHint } = await jiti.import("../state/hints.ts");

const RULES = [
	"# operator policy: static only",
	"github:",
	"  o/r:",
	"    - when: { event: review, actor: auto-review }",
	"      action: log",
	"      tag: rr",
	"schedule:",
	"  - name: tick",
	"    enabled: true",
	"    every: 5",
	"    action:",
	"      kind: shell",
	"      argv:",
	"        - 'true'",
	"  - name: turnjob",
	"    enabled: true",
	"    every: 5",
	"    action:",
	"      kind: turn",
	"      text: do the turn",
	"",
].join("\n");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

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

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-rules-static-"));
try {
	const root = join(tmp, "bots");
	const bot = makeBot(root, "wayne");
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "rules.yaml"), RULES);
	const store = openStore(bot.inbox, "wayne", root);
	const rulesFile = join(bot.inbox, "rules.yaml");
	const hash = () => sha256(readFileSync(rulesFile));
	const at = (text) => jobs.parseStamp(text);

	// The first bot-scoped access runs the one-time import; with no runtime keys in rules.yaml it rewrites nothing.
	const seeded = recordDirect(store, "test", "do", "seed", "Seed row", "test");
	strictEqual(seeded.startsWith("do 1 "), true, seeded);
	const before = hash();
	let rowsAfter = readLive(store).length;

	await check("U36: heartbeat ticks (Heartbeat hosting a real BotHost) leave rules.yaml unchanged and run due jobs", async () => {
		jobs.makeDue(store, "tick");
		const hb = new Heartbeat({
			bots: () => [findBot("wayne", root)],
			claim: async () => ({ close: () => {} }),
			host: (b) => createHost(b, {}),
			now: () => ({ wall: Date.now(), mono: Date.now() }),
			status: () => {},
			setInterval: () => 1,
			clearInterval: () => {},
		});
		hb.tick("timer");
		await new Promise((r) => setTimeout(r, 50));
		const hosted = hb.hostedDetails();
		strictEqual(hosted.length, 1, "the heartbeat did not host the bot");
		const host = hosted[0].host;
		hb.tick("timer");
		if (host.idle) await host.idle();
		hb.stop();
		if (host.close) host.close();
		strictEqual(hash(), before, "a heartbeat tick rewrote rules.yaml");
		const fires = Number(runStates(store).get("tick")?.fires ?? 0);
		ok(fires >= 1, "the hosted tick did not run the due job");
		rowsAfter = readLive(store).length;
	});

	await check("U36: runDue fires a due shell job without touching rules.yaml", async () => {
		jobs.makeDue(store, "tick");
		const lines = await jobs.runDue(store, { session: false }, new Date());
		ok(lines.some((l) => l.startsWith("ok tick ") || l.startsWith("skip tick ") || l.startsWith("incident tick")), lines.join("\n"));
		strictEqual(hash(), before, "runDue rewrote rules.yaml");
		const yamlText = readFileSync(rulesFile, "utf8");
		ok(!/next_fire|fires:|last_ok|streak|backoff_until/.test(yamlText), "a run field appeared in rules.yaml");
		rowsAfter = readLive(store).length;
	});

	await check("U36: a turn fire begins, is marked running, and settles, all without touching rules.yaml", () => {
		jobs.makeDue(store, "turnjob");
		const job = jobs.readJobs(store).find((j) => j.name === "turnjob");
		ok(job, "turnjob missing");
		const fire = jobs.fireId(job);
		strictEqual(jobs.beginTurnFire(store, "turnjob", fire, new Date()), true, "beginTurnFire did not claim the fire");
		strictEqual(jobs.markTurnRunning(store, "turnjob", fire, 0, { pid: process.pid, session: "s1" }, new Date()), true, "markTurnRunning did not apply");
		strictEqual(jobs.settleTurnFire(store, "turnjob", fire, "running", 1, { status: "ok" }, new Date()), true, "settleTurnFire did not apply");
		strictEqual(hash(), before, "the turn fire rewrote rules.yaml");
		const state = runStates(store).get("turnjob");
		ok(state && !("turn_fire" in state), `turn_fire stayed in run state: ${JSON.stringify(state)}`);
	});

	const probe = async () => ({
		alive: true,
		agent: "omp",
		agent_pid: 4242,
		session: "/s.jsonl",
		smtime: 1000,
		state: "",
		waiting: true,
		text: "",
		rmtime: 0,
		rstatus: "",
		rhash: "",
		now: 1000,
	});

	await check("U36: agent add, probe and close write agent_watches and rows, never rules.yaml", async () => {
		const added = await addAgent(store, { name: "w1", mux: "tern", pane: "9" }, probe);
		ok(added.includes("watching w1"), added);
		strictEqual(listAgentWatches(store).length, 1);
		const probed = await probeAgents(store, { stallMin: 30, digestMin: 30, noDigest: true, probe });
		ok(typeof probed === "string", "probeAgents failed");
		const closingOut = await closeAgent(store, "w1", { ack: "none", note: "verified live" }, probe);
		ok(closingOut.startsWith("closing w1"), closingOut);
		ok(readAgents(store)[0].closing, "the close did not mark the watch closing");
		strictEqual(hash(), before, "an agent verb rewrote rules.yaml");
		rowsAfter = readLive(store).length;
	});

	await check("U36: github poll with a fixture gh, pr watch/unwatch, then-actions and hints never touch rules.yaml", async () => {
		watchPr(store, "o/r", 5, "s1", "why");
		const polled = await pollGithub(store, {
			exec: async () => ({ code: 0, stdout: "[]", stderr: "" }),
			now: () => new Date("2026-12-10T12:00:00Z"),
		});
		ok(typeof polled === "string", `pollGithub failed: ${polled}`);
		unwatchPr(store, "o/r", 5);

		const rowOut = recordDirect(store, "test", "do", "then-row", "Then row", "test");
		const rowId = rowOut.split(" ")[1];
		strictEqual(addThen(store, rowId, "at:2020-01-01 09:00", "check output"), `then ${rowId}.1 waits for at:2020-01-01 09:00`);
		const fired = await checkThens(store, { gh: false });
		ok(fired.length > 0, "the past at: then did not fire");
		thenDone(store, rowId, "1");

		putHint(store, { key: "ping", text: "check the queue", dueAt: "2026-12-10 09:00" });
		const due = dueHints(store, new Date(2026, 11, 10, 10, 0));
		deepStrictEqual(due.map((h) => h.key), ["ping"]);
		strictEqual(ackHints(store, due.map((h) => ({ id: h.id, dueAt: h.dueAt })), new Date(2026, 11, 10, 10, 1)), 1);
		putHint(store, { key: "ping2", text: "one more", dueAt: "2026-12-10 09:00" });
		strictEqual(doneHint(store, "ping2"), true);
		deepStrictEqual(listHints(store), []);

		strictEqual(hash(), before, "a runtime verb rewrote rules.yaml");
		ok(readLive(store).length > rowsAfter, "the runtime verbs wrote no rows at all");
	});

	await check("I10: `bot new` plants a template with no run state: the first access leaves rules.yaml byte-identical and links no .migrated", () => {
		const root = join(tmp, "bots-new");
		const prof = createBot("tpl", {}, root);
		const store = openStore(prof.inbox, "tpl", root);
		const rulesFile = join(prof.inbox, "rules.yaml");
		const template = readFileSync(rulesFile);
		jobs.readJobs(store); // the first bot-scoped access runs the one-time schedule import
		strictEqual(readFileSync(rulesFile).equals(template), true, "the import rewrote the freshly planted template");
		ok(!existsSync(`${rulesFile}.migrated`), "the import linked rules.yaml.migrated");
	});

	await check("I10: `inbox setup` on a profile whose kinds are already imported stays usable: jobs read fine and the copied template holds no run field", () => {
		const root = join(tmp, "bots-setup");
		const bot = makeBot(root, "fresh");
		mkdirSync(bot.inbox, { recursive: true });
		const store = openStore(bot.inbox, "fresh", root);
		// Any bot-scoped access (here a ledger write, what `inbox add` does) imports every kind; rules.yaml does not exist yet,
		// so the schedule kind is recorded with nothing lifted.
		recordDirect(store, "test", "log", "seed", "Seed row", "test");
		ok(!existsSync(store.file("rules.yaml")), "an import created rules.yaml");
		initInbox(store);
		const defs = jobs.readJobs(store);
		ok(defs.length > 0, "readJobs found no jobs");
		const yamlText = readFileSync(store.file("rules.yaml"), "utf8");
		ok(!/next_fire|fires:|last_ok|streak|backoff_until/.test(yamlText), "a run field appeared in rules.yaml");
	});

	await check("D26: a read ignores stray schedule run fields and agent_watch, writes nothing, and warns once; bot db import strips them", () => {
		const strayRoot = join(tmp, "bots-stray-heal");
		const prof = makeBot(strayRoot, "healbot");
		mkdirSync(prof.inbox, { recursive: true });
		const legacyRules = [
			"# operator policy: keep this comment",
			"github:",
			"  o/r:",
			"    - when: { event: review, actor: auto-review }",
			"      action: log",
			"      tag: rr",
			"agent_watch:",
			"  - name: orig",
			"    mux: tern",
			"    host: local",
			"    pane: '1'",
			"schedule:",
			"  - name: tick",
			"    enabled: true",
			"    every: 5",
			"    action:",
			"      kind: shell",
			"      argv: [true]",
			"    next_fire: '2026-12-10 08:00'",
			"    fires: 1",
			"",
		].join("\n");
		const rf = join(prof.inbox, "rules.yaml");
		writeFileSync(rf, legacyRules);
		const s = openStore(prof.inbox, "healbot", strayRoot);

		// First access imports and strips runtime keys, creating rules.yaml.migrated.
		const importedJobs = jobs.readJobs(s);
		strictEqual(importedJobs.length, 1);
		strictEqual(importedJobs[0].fires, 1);
		strictEqual(importedJobs[0].next_fire, "2026-12-10 08:00");
		const migratedBefore = readFileSync(`${rf}.migrated`, "utf8");
		strictEqual(migratedBefore, legacyRules);
		const dbRunBefore = runStates(s);
		const dbAgentsBefore = listAgentWatches(s);

		// Simulate base scheduler/agent tailer appending run fields + agent_watch back to rules.yaml.
		const cleaned = readFileSync(rf, "utf8");
		const planted = `${cleaned.replace("every: 5", "every: 5\n    next_fire: '2026-12-10 10:00'\n    fires: 3")}\nagent_watch:\n  - name: stale\n    mux: tern\n    pane: '9'\n`;
		writeFileSync(rf, planted);

		const origWrite = process.stderr.write;
		let stderr = "";
		process.stderr.write = (chunk, ...rest) => {
			stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			return origWrite.call(process.stderr, chunk, ...rest);
		};
		let healedJobs;
		let healedAgents;
		let secondJobs;
		try {
			healedJobs = jobs.readJobs(s);
			healedAgents = readAgents(s);
			secondJobs = jobs.readJobs(s);
		} finally {
			process.stderr.write = origWrite;
		}

		strictEqual(healedJobs.length, 1);
		strictEqual(healedJobs[0].fires, 1, "a planted YAML fires must not override schedule_state");
		strictEqual(healedJobs[0].next_fire, "2026-12-10 08:00", "a planted YAML next_fire must not override schedule_state");
		strictEqual(secondJobs[0].next_fire, "2026-12-10 08:00");
		const due = dueJobs(healedJobs, new Date(2026, 11, 10, 9, 0));
		strictEqual(due.length, 1);
		strictEqual(due[0].job.next_fire, "2026-12-10 08:00", "the scheduler must use the DB next_fire, not the planted YAML one");
		strictEqual(healedAgents.length, 1);
		strictEqual(healedAgents[0].name, "orig");

		strictEqual(readFileSync(rf, "utf8"), planted, "a read rewrote rules.yaml");
		ok(!readdirSync(prof.inbox).some((f) => f.startsWith("rules.yaml.stray-")), "a read wrote rules.yaml.stray-*");
		strictEqual(readFileSync(`${rf}.migrated`, "utf8"), migratedBefore, "rules.yaml.migrated changed");
		const warnings = stderr.split("\n").filter((line) => line.includes("warning:"));
		strictEqual(warnings.length, 1, `expected one warning across two reads, got ${JSON.stringify(warnings)}`);
		ok(warnings[0].includes(rf) && warnings[0].includes("agent_watch") && warnings[0].includes("schedule.next_fire") && warnings[0].includes("schedule.fires"), warnings[0]);
		ok(warnings[0].includes("wb db import"), warnings[0]);
		ok(dbStatus(strayRoot).includes("rules.yaml:agent_watch") && dbStatus(strayRoot).includes("rules.yaml:schedule"), dbStatus(strayRoot));

		deepStrictEqual(runStates(s), dbRunBefore);
		deepStrictEqual(listAgentWatches(s), dbAgentsBefore);

		const dry = importAll(strayRoot, { dryRun: true });
		ok(dry.includes("would strip") && dry.includes("agent_watch") && dry.includes("schedule.next_fire"), dry);
		strictEqual(readFileSync(rf, "utf8"), planted, "db import --dry-run wrote rules.yaml");
		ok(!readdirSync(prof.inbox).some((f) => f.startsWith("rules.yaml.stray-")), "db import --dry-run wrote rules.yaml.stray-*");

		stderr = "";
		process.stderr.write = (chunk, ...rest) => {
			stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			return origWrite.call(process.stderr, chunk, ...rest);
		};
		let imported;
		try {
			imported = importAll(strayRoot);
		} finally {
			process.stderr.write = origWrite;
		}
		ok(imported.includes("stripped"), imported);
		const stripped = readFileSync(rf, "utf8");
		ok(stripped.includes("# operator policy: keep this comment"), "comment lost");
		ok(stripped.includes("auto-review"), "github rule lost");
		ok(stripped.includes("name: tick"), "schedule job lost");
		ok(!stripped.includes("next_fire"), "next_fire remained in rules.yaml");
		ok(!stripped.includes("fires:"), "fires remained in rules.yaml");
		ok(!stripped.includes("agent_watch"), "agent_watch remained in rules.yaml");
		const strayFile = readdirSync(prof.inbox).find((f) => f.startsWith("rules.yaml.stray-"));
		ok(strayFile, "rules.yaml.stray-* backup not created");
		strictEqual(readFileSync(join(prof.inbox, strayFile), "utf8"), planted);
		strictEqual(readFileSync(`${rf}.migrated`, "utf8"), migratedBefore, "rules.yaml.migrated changed");
		ok(stderr.includes("warning:") && stderr.includes(rf) && stderr.includes(strayFile), stderr);
		deepStrictEqual(runStates(s), dbRunBefore);
		deepStrictEqual(listAgentWatches(s), dbAgentsBefore);

		stderr = "";
		process.stderr.write = (chunk, ...rest) => {
			stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			return origWrite.call(process.stderr, chunk, ...rest);
		};
		try {
			jobs.readJobs(s);
		} finally {
			process.stderr.write = origWrite;
		}
		strictEqual(stderr, "", `a clean rules.yaml still warned: ${stderr}`);
		ok(!dbStatus(strayRoot).includes("rules.yaml:"), dbStatus(strayRoot));
	});

	await check("D27: bot db import strips stray schedule run fields alone, keeps every other byte, and leaves DB agent watches", () => {
		const schedRoot = join(tmp, "bots-stray-sched-only");
		const prof = makeBot(schedRoot, "schedbot");
		mkdirSync(prof.inbox, { recursive: true });
		const legacyRules = [
			"agent_watch:",
			"  - name: orig",
			"    mux: tern",
			"    host: local",
			"    pane: '1'",
			"# operator policy: keep this comment",
			"schedule:",
			"  - name: tick",
			"    enabled: true",
			"    every: 5",
			"    action:",
			"      kind: shell",
			"      argv: [true]",
			"",
		].join("\n");
		const rf = join(prof.inbox, "rules.yaml");
		writeFileSync(rf, legacyRules);
		const s = openStore(prof.inbox, "schedbot", schedRoot);

		// First access imports agent watches and schedule jobs, and strips agent_watch from rules.yaml.
		strictEqual(jobs.readJobs(s).length, 1);
		const dbAgentsBefore = listAgentWatches(s);
		strictEqual(dbAgentsBefore.length, 1);
		const cleaned = readFileSync(rf, "utf8");
		ok(!cleaned.includes("agent_watch"), cleaned);

		// Plant schedule run fields only: no agent_watch, so the agents kind is not stray.
		const planted = cleaned.replace("every: 5", "every: 5\n    next_fire: '2026-12-10 10:00'\n    fires: 3");
		writeFileSync(rf, planted);

		const origWrite = process.stderr.write;
		let stderr = "";
		process.stderr.write = (chunk, ...rest) => {
			stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			return origWrite.call(process.stderr, chunk, ...rest);
		};
		let imported;
		try {
			imported = importAll(schedRoot);
		} finally {
			process.stderr.write = origWrite;
		}

		ok(imported.includes("stripped") && imported.includes("schedule.next_fire") && imported.includes("schedule.fires"), imported);
		ok(!imported.includes("agent_watch"), imported);
		const stripped = readFileSync(rf, "utf8");
		strictEqual(stripped, cleaned, "rules.yaml bytes other than the run fields changed");
		ok(!stripped.includes("next_fire") && !stripped.includes("fires:"), stripped);
		ok(stripped.includes("# operator policy: keep this comment"), "comment lost");
		const strayFile = readdirSync(prof.inbox).find((f) => f.startsWith("rules.yaml.stray-"));
		ok(strayFile, "rules.yaml.stray-* backup not created");
		strictEqual(readFileSync(join(prof.inbox, strayFile), "utf8"), planted, "stray backup is not the pre-strip bytes");
		ok(stderr.includes("warning:") && stderr.includes(strayFile), stderr);
		deepStrictEqual(listAgentWatches(s), dbAgentsBefore);

		stderr = "";
		process.stderr.write = (chunk, ...rest) => {
			stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			return origWrite.call(process.stderr, chunk, ...rest);
		};
		try {
			jobs.readJobs(s);
		} finally {
			process.stderr.write = origWrite;
		}
		strictEqual(stderr, "", `a clean rules.yaml still warned: ${stderr}`);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
