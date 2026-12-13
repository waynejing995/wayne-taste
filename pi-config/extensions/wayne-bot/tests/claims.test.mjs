import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createJiti, PI } from "./host.mjs";
import YAML from "yaml";
import { live } from "../inbox/tests/rows.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});
const jobs = await jiti.import("../inbox/cli/jobs.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { claimFire, patchRunState } = await jiti.import("../state/schedule.ts");
const { withRead, withWrite } = await jiti.import("../state/db.ts");

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, "..", "inbox", "templates", "rules.yaml");

function ownedStore(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	process.env.WAYNE_INBOX_DIR = dir;
	process.env.WAYNE_BOTS_DIR = join(dir, "bots");
	makeBot(process.env.WAYNE_BOTS_DIR, "alfred", { inbox: dir });
	writeFileSync(join(dir, "rules.yaml"), "github:\n  acme: []\n");
	return openStore(dir, "alfred", process.env.WAYNE_BOTS_DIR);
}

function seedJob(store, job, state) {
	jobs.writeJobs(store, [jobs.jobDefinition(job)]);
	patchRunState(store, job.name, () => state);
}

function row(store, job, fire) {
	return withRead(store.root, undefined, (db) =>
		db.prepare("SELECT pid, claimed_at_ms FROM schedule_claims WHERE bot_slug = ? AND job = ? AND fire = ?").get(store.slug, job, fire),
	);
}

async function waitForFile(path, timeoutMs = 2000) {
	const until = Date.now() + timeoutMs;
	while (!existsSync(path)) {
		if (Date.now() >= until) throw new Error(`timed out waiting for ${path}`);
		await delay(10);
	}
}

function pidAlive(pid) {
	try {
		process.kill(pid, 0);
		return true;
	} catch (e) {
		return e?.code !== "ESRCH";
	}
}

const fire = "2026-12-10T1200";
const staleMs = 15 * 60_000;

// U12: a fresh claim from a dead pid is taken over immediately.
{
	const store = ownedStore("claims-dead-");
	const dead = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
	const deadPid = dead.pid;
	await new Promise((resolve, reject) => dead.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`dead child exit ${code}`)))));
	withWrite(store.root, (db) =>
		db.prepare("INSERT INTO schedule_claims (bot_slug, job, fire, pid, claimed_at_ms) VALUES (?, ?, ?, ?, ?)").run(store.slug, "dead-job", fire, deadPid, Date.now()),
	);
	strictEqual(claimFire(store, "dead-job", fire, staleMs), true);
	strictEqual(row(store, "dead-job", fire)?.pid, process.pid);
}
console.log("PASS U12 dead pid claim takeover");

// U13: a live pid blocks a fresh claim, while stale age still permits takeover.
{
	const store = ownedStore("claims-live-");
	withWrite(store.root, (db) =>
		db.prepare("INSERT INTO schedule_claims (bot_slug, job, fire, pid, claimed_at_ms) VALUES (?, ?, ?, ?, ?)").run(store.slug, "live-job", fire, process.ppid, Date.now()),
	);
	strictEqual(claimFire(store, "live-job", fire, staleMs), false);
	strictEqual(row(store, "live-job", fire)?.pid, process.ppid);
	withWrite(store.root, (db) =>
		db.prepare("UPDATE schedule_claims SET claimed_at_ms = ? WHERE bot_slug = ? AND job = ? AND fire = ?").run(Date.now() - staleMs - 1, store.slug, "live-job", fire),
	);
	strictEqual(claimFire(store, "live-job", fire, staleMs), true);
	strictEqual(row(store, "live-job", fire)?.pid, process.pid);
}
console.log("PASS U13 live pid and stale age");

// U31: abort a shell process group, release without settling, then prove fresh controllers remain independent.
{
	const store = ownedStore("claims-abort-shell-");
	const childPidFile = join(store.dir, "shell.pid");
	seedJob(store, { name: "long-shell", enabled: true, every: 1, action: { kind: "shell", argv: ["sh", "-c", `echo $$ > ${JSON.stringify(childPidFile)}; exec sleep 30`] } }, { next_fire: "2026-12-10 12:00" });
	const controller = new AbortController();
	const running = jobs.runDue(store, { session: false, signal: controller.signal, abortGraceMs: 200 }, jobs.parseStamp("2026-12-10 12:00"));
	await waitForFile(childPidFile);
	const childPid = Number(await import("node:fs/promises").then((fs) => fs.readFile(childPidFile, "utf8")));
	controller.abort();
	const lines = await running;
	ok(lines[0]?.startsWith("abort long-shell 2026-12-10T1200"), lines[0]);
	strictEqual(pidAlive(childPid), false, `process group leader ${childPid} survived abort`);
	strictEqual(live(store).some((entry) => entry.key === "schedule:long-shell:2026-12-10T1200"), false);
	strictEqual(jobs.readJobs(store)[0].last, undefined);
	strictEqual(row(store, "long-shell", fire), undefined);

	const gracefulPidFile = join(store.dir, "graceful.pid");
	seedJob(store, { name: "graceful", enabled: true, every: 1, action: { kind: "shell", argv: [process.execPath, "-e", `require("fs").writeFileSync(${JSON.stringify(gracefulPidFile)}, String(process.pid)); process.on("SIGTERM", () => setTimeout(() => process.exit(1), 50)); setInterval(() => {}, 1000);`] } }, { next_fire: "2026-12-10 12:00" });
	const graceful = new AbortController();
	const gracefulRun = jobs.runDue(store, { session: false, signal: graceful.signal, abortGraceMs: 200 }, jobs.parseStamp("2026-12-10 12:00"));
	await waitForFile(gracefulPidFile);
	graceful.abort();
	const gracefulLines = await gracefulRun;
	ok(gracefulLines[0]?.startsWith("abort graceful 2026-12-10T1200"), gracefulLines[0]);
	strictEqual(live(store).some((entry) => entry.key === "incident:graceful"), false);
	strictEqual(jobs.readJobs(store)[0].last, undefined);
	strictEqual(row(store, "graceful", fire), undefined);

	seedJob(store, { name: "long-shell", enabled: true, every: 1, action: { kind: "shell", argv: ["true"] } }, { next_fire: "2026-12-10 12:00" });
	const already = new AbortController();
	already.abort();
	deepStrictEqual(await jobs.runDue(store, { session: false, signal: already.signal }, jobs.parseStamp("2026-12-10 12:00")), []);
	strictEqual(row(store, "long-shell", fire), undefined);

	seedJob(store, { name: "short-shell", enabled: true, every: 1, action: { kind: "shell", argv: ["echo", "fresh"] } }, { next_fire: "2026-12-10 12:00" });
	const fresh = new AbortController();
	const normal = await jobs.runDue(store, { session: false, signal: fresh.signal }, jobs.parseStamp("2026-12-10 12:00"));
	ok(normal.find((line) => line.startsWith("ok short-shell 2026-12-10T1200")), normal.join("\n"));
}
console.log("PASS U31 shell abort without settle");

// U31: an aborted receipt-checked digest does not write failure or gap outcomes.
{
	const store = ownedStore("claims-abort-digest-");
	const childPidFile = join(store.dir, "digest.pid");
	const agent = join(store.dir, "digest-agent");
	writeFileSync(agent, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(childPidFile)}, String(process.pid));\nsetInterval(() => {}, 1000);\n`);
	chmodSync(agent, 0o755);
	process.env.INBOX_AGENT = agent;
	const template = YAML.parse(await import("node:fs/promises").then((fs) => fs.readFile(TEMPLATE, "utf8")), { version: "1.1" }).schedule.find((job) => job.name === "teams-digest");
	seedJob(store, { ...template, enabled: true, tools: ["read", "teams_read", "teams_chats"] }, { next_fire: "2026-12-10 12:00", last_ok: "2026-12-10 11:00" });
	const controller = new AbortController();
	const running = jobs.runDue(store, { session: false, signal: controller.signal, abortGraceMs: 200 }, jobs.parseStamp("2026-12-10 12:00"));
	await waitForFile(childPidFile);
	const childPid = Number(await import("node:fs/promises").then((fs) => fs.readFile(childPidFile, "utf8")));
	controller.abort();
	const lines = await running;
	ok(lines[0]?.startsWith("abort teams-digest 2026-12-10T1200"), lines[0]);
	strictEqual(pidAlive(childPid), false, `digest process ${childPid} survived abort`);
	const rows = live(store);
	strictEqual(rows.some((entry) => entry.key === "schedule:teams-digest:2026-12-10T1200"), false);
	strictEqual(rows.some((entry) => entry.key?.startsWith("ask-wayne:digest-gap:")), false);
	strictEqual(rows.some((entry) => entry.key?.startsWith("incident:")), false);
	const current = jobs.readJobs(store)[0];
	strictEqual(current.last_ok, "2026-12-10 11:00");
	strictEqual(current.backfill_since, undefined);
	strictEqual(current.last, undefined);
	strictEqual(row(store, "teams-digest", fire), undefined);
}
console.log("PASS U31 digest abort without FAIL or gaps");

// I1: a child that traps SIGTERM and exits non-zero is still an abort — no row, no incident, no last, no claim.
{
	const store = ownedStore("claims-abort-trap-");
	const trapMarker = join(store.dir, "trap.ready");
	seedJob(store, { name: "trap-exit", enabled: true, every: 1, action: { kind: "shell", argv: ["bash", "-c", `trap 'exit 3' TERM; : > ${JSON.stringify(trapMarker)}; sleep 30 & wait`] } }, { next_fire: "2026-12-10 12:00" });
	const controller = new AbortController();
	const running = jobs.runDue(store, { session: false, signal: controller.signal, abortGraceMs: 200 }, jobs.parseStamp("2026-12-10 12:00"));
	await waitForFile(trapMarker);
	controller.abort();
	const lines = await running;
	ok(lines[0]?.startsWith("abort trap-exit 2026-12-10T1200"), lines[0]);
	strictEqual(live(store).some((entry) => entry.key === "schedule:trap-exit:2026-12-10T1200"), false);
	strictEqual(live(store).some((entry) => entry.key?.startsWith("incident:")), false);
	strictEqual(jobs.readJobs(store)[0].last, undefined);
	strictEqual(withRead(store.root, undefined, (db) => db.prepare("SELECT COUNT(*) AS n FROM schedule_claims").get().n), 0);
}
console.log("PASS I1 trapped SIGTERM exit counts as abort");
