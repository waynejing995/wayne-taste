/**
 * U15, U16, U17, U18, U42, U43 (I6): agent watches and schedule run state / claims in SQLite.
 *
 *   node tests/watches-schedule-import.test.mjs
 */
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import YAML from "yaml";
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

const { withRead, withWrite } = await jiti.import("../state/db.ts");
const { listAgentWatches } = await jiti.import("../state/watches.ts");
const { claimFire, patchRunState, releaseFire, runStates } = await jiti.import("../state/schedule.ts");
const { addAgent, closeAgent, followPane, readAgents, removeClosed } = await jiti.import("../inbox/cli/agents.ts");
const { parseStamp, readJobs, runDue, writeJobs } = await jiti.import("../inbox/cli/jobs.ts");
const { InboxError, recordDirect, stamp } = await jiti.import("../inbox/cli/ledger.ts");
const { SCHEDULE_LIST, writeList } = await jiti.import("../inbox/cli/lists.ts");
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const extension = await jiti.import("../index.ts", { default: true });
const { settleBoardAuto } = await jiti.import("../bots/board-auto-child.ts");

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

const tmp = mkdtempSync(join(tmpdir(), "watches-schedule-import-"));
const savedBots = process.env.WAYNE_BOTS_DIR;
const savedBot = process.env.WAYNE_BOT;
const savedInbox = process.env.WAYNE_INBOX_DIR;
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_INBOX_DIR;

function fresh(slug, rulesText = "github:\n  acme:\n    - action: ignore\n") {
	const root = process.env.WAYNE_BOTS_DIR;
	const bot = makeBot(root, slug);
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "rules.yaml"), rulesText);
	return openStore(bot.inbox, slug, root);
}

try {
	await check("U15: addAgent, followPane, closeAgent, removeClosed update agent_watches only; rules.yaml bytes unchanged", async () => {
		const store = fresh("u15");
		// Ensure initial import already ran on the clean rules.yaml.
		deepStrictEqual(readAgents(store), []);
		const beforeBytes = readFileSync(store.file("rules.yaml"));

		const r1 = recordDirect(store, "test", "do", "k1", "row 1", "test", "n", "", "coordinator");
		const rowId = r1.split(" ")[1];
		let alive = true;
		let waiting = false;
		const probe = async () => ({
			alive,
			agent: "omp",
			agent_pid: alive ? 4242 : 0,
			session: "/s.jsonl",
			smtime: 1000,
			state: waiting ? "" : "working",
			waiting,
			text: "",
			rmtime: 0,
			rstatus: "",
			rhash: "",
			now: 1000,
		});

		const added = await addAgent(store, { name: "w1", mux: "tern", pane: "10", row: rowId, then: "check output", goal: "test goal" }, probe);
		ok(added.includes("watching w1: tern pane 10 on local"), added);
		deepStrictEqual(readFileSync(store.file("rules.yaml")), beforeBytes, "addAgent must not change rules.yaml");
		strictEqual(listAgentWatches(store).length, 1);
		strictEqual(listAgentWatches(store)[0].pane, "10");

		followPane(store, "w1", "20");
		deepStrictEqual(readFileSync(store.file("rules.yaml")), beforeBytes, "followPane must not change rules.yaml");
		strictEqual(readAgents(store)[0].pane, "20");

		waiting = true;
		const closingOut = await closeAgent(store, "w1", { ack: "none", note: "verified live" }, probe);
		ok(closingOut.startsWith("closing w1:"), closingOut);
		deepStrictEqual(readFileSync(store.file("rules.yaml")), beforeBytes, "closeAgent (live) must not change rules.yaml");
		const closingEntry = readAgents(store)[0];
		ok(closingEntry.closing, "closing field written to agent_watches");

		strictEqual(removeClosed(store, closingEntry), true);
		deepStrictEqual(readFileSync(store.file("rules.yaml")), beforeBytes, "removeClosed must not change rules.yaml");
		deepStrictEqual(readAgents(store), []);

		// Also verify closeAgent on a gone session deletes the row without touching rules.yaml.
		await addAgent(store, { name: "w2", mux: "tern", pane: "30" }, probe);
		alive = false;
		const closedOut = await closeAgent(store, "w2", { ack: "none", note: "verified gone" }, probe);
		strictEqual(closedOut, "closed w2");
		deepStrictEqual(readFileSync(store.file("rules.yaml")), beforeBytes, "closeAgent (gone) must not change rules.yaml");
		deepStrictEqual(readAgents(store), []);
	});

	await check("U16: two processes claiming one fire yield exactly one winner; stale claim takeover yields one winner", async () => {
		const store = fresh("u16");
		const workerUrl = new URL("../state/schedule.ts", import.meta.url).href;
		const storeUrl = new URL("../inbox/cli/store.ts", import.meta.url).href;
		const hook = new URL("../bin/strip-types.mjs", import.meta.url).href;
		// Each claimer stays alive until both have claimed: a claim whose holder has exited is taken over by design.
		const script = `
			import { existsSync, readdirSync, writeFileSync } from "node:fs";
			import { basename, dirname } from "node:path";
			const { claimFire } = await import(${JSON.stringify(workerUrl)});
			const { openStore } = await import(${JSON.stringify(storeUrl)});
			const [dir, slug, root, job, fire, staleMs, gate] = process.argv.slice(1);
			const store = openStore(dir, slug, root);
			while (!existsSync(gate)) await new Promise((r) => setTimeout(r, 10));
			const won = claimFire(store, job, fire, Number(staleMs));
			writeFileSync(gate + "." + process.pid, "");
			const done = () => readdirSync(dirname(gate)).filter((f) => f.startsWith(basename(gate) + ".")).length >= 2;
			while (!done()) await new Promise((r) => setTimeout(r, 10));
			console.log(JSON.stringify({ pid: process.pid, won }));
		`;
		const spawnClaimer = (job, fire, staleMs, gate) =>
			new Promise((resolve, reject) => {
				const child = spawn(
					process.execPath,
					["--no-warnings", "--import", hook, "--input-type=module", "-e", script, store.dir, store.slug, store.root, job, fire, String(staleMs), gate],
					{ env: { ...process.env }, stdio: ["ignore", "pipe", "pipe"] },
				);
				let out = "";
				let err = "";
				child.stdout.on("data", (d) => (out += d));
				child.stderr.on("data", (d) => (err += d));
				child.on("close", (code) => {
					if (code !== 0) reject(new Error(`child exit ${code}: ${err}`));
					else resolve(JSON.parse(out.trim()));
				});
			});

		// 1. Fresh fire race: two processes -> exactly one true.
		const gate1 = join(tmp, "gate1");
		const p1 = spawnClaimer("job1", "2026-12-10T1200", 900_000, gate1);
		const p2 = spawnClaimer("job1", "2026-12-10T1200", 900_000, gate1);
		await new Promise((r) => setTimeout(r, 150));
		writeFileSync(gate1, "go");
		const [r1, r2] = await Promise.all([p1, p2]);
		deepStrictEqual([r1.won, r2.won].sort(), [false, true], "exactly one process wins fresh claim");
		const winner1 = r1.won ? r1.pid : r2.pid;
		const row1 = withRead(store.root, undefined, (db) =>
			db.prepare("SELECT pid FROM schedule_claims WHERE bot_slug = ? AND job = ? AND fire = ?").get(store.slug, "job1", "2026-12-10T1200"),
		);
		strictEqual(row1?.pid, winner1);

		// 2. Stale claim (> 15 min): two contenders race -> exactly one wins takeover.
		const staleAt = Date.now() - 16 * 60_000;
		withWrite(store.root, (db) => {
			db.prepare("INSERT INTO schedule_claims (bot_slug, job, fire, pid, claimed_at_ms) VALUES (?, ?, ?, ?, ?)").run(
				store.slug,
				"job-stale",
				"2026-12-10T1200",
				999999,
				staleAt,
			);
		});
		const gate2 = join(tmp, "gate2");
		const s1 = spawnClaimer("job-stale", "2026-12-10T1200", 15 * 60_000, gate2);
		const s2 = spawnClaimer("job-stale", "2026-12-10T1200", 15 * 60_000, gate2);
		await new Promise((r) => setTimeout(r, 150));
		writeFileSync(gate2, "go");
		const [sr1, sr2] = await Promise.all([s1, s2]);
		deepStrictEqual([sr1.won, sr2.won].sort(), [false, true], "exactly one contender wins stale takeover");
		const winner2 = sr1.won ? sr1.pid : sr2.pid;
		const row2 = withRead(store.root, undefined, (db) =>
			db.prepare("SELECT pid, claimed_at_ms FROM schedule_claims WHERE bot_slug = ? AND job = ? AND fire = ?").get(store.slug, "job-stale", "2026-12-10T1200"),
		);
		strictEqual(row2?.pid, winner2);
		ok(Number(row2?.claimed_at_ms) > staleAt);

		// 3. Respects max(15 min, (timeout + 60) s) in runDue: 16-min-old claim is NOT stale for timeout=1200s (21 min), 22-min-old IS stale.
		writeJobs(store, [{ name: "longjob", enabled: true, every: 5, timeout: 1200, action: { kind: "shell", argv: ["true"] } }]);
		patchRunState(store, "longjob", () => ({ next_fire: "2026-12-10 12:00", fires: 0 }));
		withWrite(store.root, (db) => {
			db.prepare("INSERT INTO schedule_claims (bot_slug, job, fire, pid, claimed_at_ms) VALUES (?, ?, ?, ?, ?)").run(
				store.slug,
				"longjob",
				"2026-12-10T1200",
				process.ppid,
				Date.now() - 16 * 60_000,
			);
		});
		const skipped = await runDue(store, { session: false }, parseStamp("2026-12-10 12:00"));
		deepStrictEqual(skipped, ["skip longjob: another runner holds 2026-12-10T1200"]);

		withWrite(store.root, (db) => {
			db.prepare("UPDATE schedule_claims SET claimed_at_ms = ? WHERE bot_slug = ? AND job = ? AND fire = ?").run(
				Date.now() - 22 * 60_000,
				store.slug,
				"longjob",
				"2026-12-10T1200",
			);
		});
		const ran = await runDue(store, { session: false }, parseStamp("2026-12-10 12:00"));
		ok(ran[0].startsWith("ok longjob 2026-12-10T1200"), ran[0]);
		releaseFire(store, "longjob", "2026-12-10T1200");
	});

	await check("U17: legacy import lifts agent_watch + run fields; planted runtime state after import is ignored on agent ls and schedule ls", async () => {
		const legacyRules = [
			"# operator comment",
			"github:",
			"  acme:",
			"    - action: ignore",
			"agent_watch:",
			"  - name: legacy-a",
			"    mux: tern",
			"    host: local",
			"    pane: '11'",
			"    generation: g1",
			"    push: true",
			"schedule:",
			"  - name: ping",
			"    enabled: true",
			"    every: 5",
			"    action:",
			"      kind: shell",
			"      argv: [true]",
			"    next_fire: '2026-12-10 12:00'",
			"    fires: 3",
			"    last_ok: '2026-12-10 11:55'",
			"",
		].join("\n");
		const store = fresh("u17", legacyRules);

		// First read triggers import and strips runtime keys from rules.yaml.
		const agents = readAgents(store);
		strictEqual(agents.length, 1);
		strictEqual(agents[0].name, "legacy-a");
		strictEqual(agents[0].generation, "g1");
		strictEqual(agents[0].push, true);
		const jobs = readJobs(store);
		strictEqual(jobs.length, 1);
		strictEqual(jobs[0].next_fire, "2026-12-10 12:00");
		strictEqual(jobs[0].fires, 3);
		strictEqual(jobs[0].last_ok, "2026-12-10 11:55");

		const cleaned = readFileSync(store.file("rules.yaml"), "utf8");
		ok(cleaned.includes("# operator comment"), "comments kept");
		ok(!cleaned.includes("agent_watch"), "agent_watch lifted from rules.yaml");
		ok(!cleaned.includes("next_fire"), "next_fire lifted from rules.yaml");
		ok(!cleaned.includes("fires"), "fires lifted from rules.yaml");
		ok(!cleaned.includes("last_ok"), "last_ok lifted from rules.yaml");
		ok(existsSync(store.file("rules.yaml.migrated")), "rules.yaml.migrated backup created");

		// Plant agent_watch back into rules.yaml -> agent ls ignores it and writes nothing.
		const migratedOriginal = readFileSync(store.file("rules.yaml.migrated"), "utf8");
		const plantedAgent = `${cleaned}\nagent_watch:\n  - name: stray\n    mux: tern\n    pane: '1'\n`;
		writeFileSync(store.file("rules.yaml"), plantedAgent);
		const agentOut = await inbox(["agent", "ls"], store);
		ok(agentOut.includes("legacy-a"), agentOut);
		ok(!agentOut.includes("stray"), agentOut);
		strictEqual(readFileSync(store.file("rules.yaml"), "utf8"), plantedAgent, "agent ls rewrote rules.yaml");
		ok(!readdirSync(store.dir).some((f) => f.startsWith("rules.yaml.stray-")), "agent ls wrote rules.yaml.stray-*");
		strictEqual(readFileSync(store.file("rules.yaml.migrated"), "utf8"), migratedOriginal);

		// Plant next_fire into schedule -> schedule ls keeps the DB fire and writes nothing.
		const plantedSchedule = plantedAgent.replace("every: 5", "every: 5\n    next_fire: '2026-12-10 13:00'");
		writeFileSync(store.file("rules.yaml"), plantedSchedule);
		const schedOut = await inbox(["schedule", "ls"], store);
		ok(schedOut.includes("ping") && schedOut.includes("2026-12-10 12:00"), schedOut);
		ok(!schedOut.includes("2026-12-10 13:00"), schedOut);
		strictEqual(readFileSync(store.file("rules.yaml"), "utf8"), plantedSchedule, "schedule ls rewrote rules.yaml");
		ok(!readdirSync(store.dir).some((f) => f.startsWith("rules.yaml.stray-")), "schedule ls wrote rules.yaml.stray-*");
		strictEqual(readFileSync(store.file("rules.yaml.migrated"), "utf8"), migratedOriginal);
	});

	await check("U18: schedule add/rm/set/enable/disable edit definitions; enable puts next_fire in schedule_state, not rules.yaml", async () => {
		const store = fresh("u18");
		const addOut = await inbox(
			["schedule", "add", "cronjob", "--cron", "*/5 * * * *", "--kind", "shell", "--action", '["true"]', "--disabled"],
			store,
		);
		strictEqual(addOut, "added cronjob (disabled)");
		let parsed = YAML.parse(readFileSync(store.file("rules.yaml"), "utf8"));
		strictEqual(parsed.schedule.length, 1);
		strictEqual(parsed.schedule[0].enabled, false);
		strictEqual("next_fire" in parsed.schedule[0], false);
		strictEqual("fires" in parsed.schedule[0], false);
		strictEqual(runStates(store).get("cronjob")?.fires, 0);
		strictEqual(runStates(store).get("cronjob")?.next_fire, undefined);

		const enOut = await inbox(["schedule", "enable", "cronjob"], store);
		match(enOut, /^enabled cronjob next \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
		parsed = YAML.parse(readFileSync(store.file("rules.yaml"), "utf8"));
		strictEqual(parsed.schedule[0].enabled, true);
		strictEqual("next_fire" in parsed.schedule[0], false, "enable must not write next_fire to rules.yaml");
		ok(runStates(store).get("cronjob")?.next_fire, "enable writes next_fire to schedule_state");

		await inbox(["schedule", "set", "cronjob", "--catch-up", "skip", "--catch-up-window", "45"], store);
		parsed = YAML.parse(readFileSync(store.file("rules.yaml"), "utf8"));
		strictEqual(parsed.schedule[0].catch_up, "skip");
		strictEqual(parsed.schedule[0].catch_up_window, 45);
		ok(runStates(store).get("cronjob")?.next_fire, "schedule set keeps run state");

		const disOut = await inbox(["schedule", "disable", "cronjob"], store);
		strictEqual(disOut, "disabled cronjob");
		parsed = YAML.parse(readFileSync(store.file("rules.yaml"), "utf8"));
		strictEqual(parsed.schedule[0].enabled, false);
		strictEqual("next_fire" in parsed.schedule[0], false);
		strictEqual(runStates(store).get("cronjob")?.next_fire, undefined);

		// writeJobs / writeList refuse runtime fields and agent_watch.
		let err;
		try {
			writeJobs(store, [{ name: "bad", enabled: true, every: 1, next_fire: "2026-12-10 12:00", action: { kind: "shell", argv: ["true"] } }]);
		} catch (e) {
			err = e;
		}
		ok(err instanceof InboxError && err.message.includes("next_fire"), err?.message);
		let listErr;
		try {
			writeList(store, { key: "agent_watch", header: "" }, []);
		} catch (e) {
			listErr = e;
		}
		ok(listErr instanceof InboxError && listErr.message.includes(SCHEDULE_LIST.key), listErr?.message);
	});

	await check("U42: index.ts kill guard reads agent_watches after import and blocks tmux kill-pane -t <watched pane>", () => {
		const root = process.env.WAYNE_BOTS_DIR;
		const slug = "u42bot";
		const bot = makeBot(root, slug);
		mkdirSync(bot.inbox, { recursive: true });
		writeFileSync(
			join(bot.inbox, "rules.yaml"),
			[
				"github:",
				"  acme:",
				"    - action: ignore",
				"agent_watch:",
				"  - name: watched-pane",
				"    mux: tmux",
				"    host: local",
				"    pane: '%77'",
				"",
			].join("\n"),
		);
		process.env.WAYNE_BOT = slug;

		const handlers = new Map();
		extension({
			registerTool: () => {},
			registerCommand: () => {},
			on: (ev, fn) => {
				(handlers.get(ev) ?? handlers.set(ev, []).get(ev)).push(fn);
			},
		});
		const toolCall = handlers.get("tool_call")[0];
		const blocked = toolCall({ toolName: "bash", input: { command: "tmux kill-pane -t %77" } });
		ok(blocked?.block === true, "watched tmux pane must be blocked");
		ok(blocked.reason.includes("watched-pane") && blocked.reason.includes("wb agent close watched-pane"), blocked.reason);
		ok(!readFileSync(join(bot.inbox, "rules.yaml"), "utf8").includes("agent_watch"), "agent_watch imported out of rules.yaml");

		const allowed = toolCall({ toolName: "bash", input: { command: "tmux kill-pane -t %99" } });
		strictEqual(allowed, undefined, "unwatched pane is allowed");
	});

	await check("U43: schedule rm deletes schedule_state and schedule_claims; re-add starts fresh with no streak/backoff/incident/turn_fire", async () => {
		const store = fresh("u43");
		await inbox(["schedule", "add", "flaky", "--every", "5", "--kind", "shell", "--action", '["true"]'], store);
		const incId = recordDirect(store, "incident", "notify", "flaky", "flaky failing", "schedule", "err", "", "wayne").split(" ")[1];
		patchRunState(store, "flaky", () => ({
			next_fire: "2026-12-10 12:00",
			fires: 5,
			streak: 4,
			backoff_until: "2026-12-10 12:10",
			incident_row: incId,
			last: { status: "fail", at: "2026-12-10 11:55", detail: "boom" },
			last_ok: "2026-12-10 11:00",
			turn_fire: { fire: "2026-12-10T1200", state: "waiting", attempts: 1, since: "2026-12-10 12:00:00" },
		}));
		strictEqual(claimFire(store, "flaky", "2026-12-10T1200", 900_000), true);

		strictEqual(await inbox(["schedule", "rm", "flaky"], store), "removed flaky");
		strictEqual(runStates(store).has("flaky"), false, "schedule_state deleted");
		const claimsLeft = withRead(store.root, 0, (db) =>
			Number(db.prepare("SELECT COUNT(*) AS n FROM schedule_claims WHERE bot_slug = ? AND job = ?").get(store.slug, "flaky")?.n),
		);
		strictEqual(claimsLeft, 0, "schedule_claims deleted");

		await inbox(["schedule", "add", "flaky", "--every", "5", "--kind", "shell", "--action", '["true"]'], store);
		const job = readJobs(store).find((j) => j.name === "flaky");
		ok(job, "re-added job exists");
		strictEqual(job.fires, 0);
		strictEqual(job.streak, undefined);
		strictEqual(job.backoff_until, undefined);
		strictEqual(job.incident_row, undefined);
		strictEqual(job.turn_fire, undefined);
		strictEqual(job.last, undefined);
		strictEqual(job.last_ok, undefined);
		ok(job.next_fire && job.next_fire !== "2026-12-10 12:00");
	});

	await check("patchRunState writes nothing and returns undefined when the change returns undefined", () => {
		const store = fresh("patch-noop");
		patchRunState(store, "steady", () => ({ next_fire: "2026-12-10 12:00", fires: 3 }));
		const before = runStates(store).get("steady");
		strictEqual(patchRunState(store, "steady", () => undefined), undefined);
		deepStrictEqual(runStates(store).get("steady"), before, "schedule_state left as it was");
		strictEqual(patchRunState(store, "absent", () => undefined), undefined);
		strictEqual(runStates(store).has("absent"), false, "no row inserted for a no-op on a missing job");
	});
} finally {
	if (savedBot === undefined) delete process.env.WAYNE_BOT;
	else process.env.WAYNE_BOT = savedBot;
	if (savedBots === undefined) delete process.env.WAYNE_BOTS_DIR;
	else process.env.WAYNE_BOTS_DIR = savedBots;
	if (savedInbox === undefined) delete process.env.WAYNE_INBOX_DIR;
	else process.env.WAYNE_INBOX_DIR = savedInbox;
	await settleBoardAuto();
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
