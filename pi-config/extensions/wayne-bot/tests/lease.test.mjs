/**
 * U8, U9: Heartbeat lease exclusivity (fast-check Invariant 3) and two real processes
 * competing on real abstract sockets (`unshare -rn`) with SIGKILL takeover, stale claim
 * recovery, and legacy m365 lease exclusion.
 */
import { ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { createJiti, PI } from "./host.mjs";

const SELF = fileURLToPath(import.meta.url);
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

// Child modes for U9 multi-process tests (run inside the parent's `unshare -rn` network namespace).
if (process.argv[2] === "--legacy") {
	const { claim } = await jiti.import("pi-ext-m365/lease");
	const socketId = process.argv[3];
	const res = await claim({
		chatId: socketId,
		label: "legacy m365 scheduler",
		pid: process.pid,
		sessionId: "legacy-sess",
		cwd: "/tmp",
		since: new Date().toISOString(),
	});
	if ("owner" in res) process.exit(2);
	process.stdout.write("READY\n");
	setInterval(() => {}, 60_000);
	await new Promise(() => {});
}

if (process.argv[2] === "--worker") {
	const { claim, describeOwner } = await jiti.import("pi-ext-m365/lease");
	const { Heartbeat, TICK_MS } = await jiti.import("../bots/heartbeat.ts");
	const { createHost } = await jiti.import("../bots/host.ts");
	const { BotConfigError, leaseIds, listBots } = await jiti.import("../bots/registry.ts");

	const sid = process.argv[3];
	let intervalHandle;
	const hb = new Heartbeat({
		bots: listBots,
		claim: async (id) => {
			const res = await claim({
				chatId: id,
				label: `wayne-bot worker ${sid}`,
				pid: process.pid,
				sessionId: sid,
				cwd: process.cwd(),
				since: new Date().toISOString(),
			});
			return "owner" in res ? { owner: describeOwner(res.owner) } : res.lease;
		},
		host: (bot) => createHost(bot, {}),
		now: () => ({ wall: Date.now(), mono: performance.now() }),
		setInterval(fn, ms) {
			if (ms !== TICK_MS) throw new Error(`expected ${TICK_MS}ms, got ${ms}`);
			intervalHandle = setInterval(fn, 250);
			return intervalHandle;
		},
		clearInterval: (h) => clearInterval(h),
	});
	hb.start();
	process.stdout.write("READY\n");
	await new Promise(() => {});
}

const { Heartbeat } = await jiti.import("../bots/heartbeat.ts");
const { createBot, leaseIds } = await jiti.import("../bots/registry.ts");
const { claim, listOwners } = await jiti.import("pi-ext-m365/lease");
const { storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { fireId, jobDefinition, parseStamp, readJobs, writeJobs } = await jiti.import("../inbox/cli/jobs.ts");
const { stamp } = await jiti.import("../inbox/cli/ledger.ts");
const { withWrite } = await jiti.import("../state/db.ts");
const { patchRunState } = await jiti.import("../state/schedule.ts");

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

const flushMicrotasks = async () => {
	for (let i = 0; i < 6; i++) await Promise.resolve();
};

await check("U8: Invariant 3 — at most one engine holds a bot lease across generated claim/release/crash sequences", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(fc.constantFrom("tick-0", "tick-1", "crash-0", "crash-1", "stop-0", "stop-1"), { minLength: 5, maxLength: 50 }),
			async (ops) => {
				const bot = { id: "1", slug: "wayne", name: "Wayne", home: "/tmp/w", inbox: "/tmp/w/inbox", enabled: true };
				const held = new Map(); // id -> { engine, token }
				const activeHosts = new Set();

				const makeEngine = (idx) => {
					const tokens = new Set();
					const hb = new Heartbeat({
						bots: () => [bot],
						claim: async (id) => {
							const cur = held.get(id);
							if (cur) return { owner: `engine-${cur.engine}` };
							const token = Symbol(`lease-${idx}`);
							held.set(id, { engine: idx, token });
							tokens.add(token);
							return {
								close() {
									tokens.delete(token);
									if (held.get(id)?.token === token) held.delete(id);
								},
							};
						},
						host: (b) => {
							activeHosts.add(idx);
							return {
								bot: b,
								tick() {},
								close() {
									activeHosts.delete(idx);
								},
							};
						},
						now: () => ({ wall: 1_700_000_000_000, mono: 1000 }),
						setInterval: () => 1,
						clearInterval: () => {},
					});
					return {
						hb,
						crash() {
							activeHosts.delete(idx);
							for (const [k, v] of held) {
								if (tokens.has(v.token)) held.delete(k);
							}
							tokens.clear();
						},
					};
				};

				const engines = [makeEngine(0), makeEngine(1)];
				for (const op of ops) {
					if (op === "tick-0") engines[0].hb.tick("timer");
					else if (op === "tick-1") engines[1].hb.tick("timer");
					else if (op === "stop-0") engines[0].hb.stop();
					else if (op === "stop-1") engines[1].hb.stop();
					else if (op === "crash-0") {
						engines[0].crash();
						engines[0] = makeEngine(0);
					} else if (op === "crash-1") {
						engines[1].crash();
						engines[1] = makeEngine(1);
					}
					await flushMicrotasks();
					const holders = engines.filter((e) => e.hb.hosted().length > 0).length;
					ok(holders <= 1, `expected <= 1 holder, got ${holders}`);
					ok(activeHosts.size <= 1, `expected <= 1 active host, got ${activeHosts.size}`);
				}

				// If one engine holds the lease and crashes, the survivor acquires it on its next tick
				if (engines[0].hb.hosted().length === 1) {
					engines[0].crash();
					engines[1].hb.tick("timer");
					await flushMicrotasks();
					strictEqual(engines[1].hb.hosted().length, 1);
				}
				engines[0].hb.stop();
				engines[1].hb.stop();
			},
		),
		{ numRuns: 50 },
	);
});

function spawnReady(args, env) {
	return new Promise((resolveReady, rejectReady) => {
		const child = spawn(process.execPath, [SELF, ...args], { env, stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		let buf = "";
		const timer = setTimeout(() => rejectReady(new Error(`child ${args[0]} timed out: ${stderr}`)), 10_000);
		child.stdout.on("data", (d) => {
			buf += d.toString();
			if (buf.includes("READY\n")) {
				clearTimeout(timer);
				resolveReady(child);
			}
		});
		child.stderr.on("data", (d) => {
			stderr += d.toString();
		});
		child.on("exit", (code) => {
			clearTimeout(timer);
			rejectReady(new Error(`child ${args[0]} exited ${code}: ${stderr}`));
		});
	});
}

await check("U9: two real Heartbeat processes under unshare -rn isolate sockets, recover SIGKILL + stale claim, and respect legacy lease", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-u9-"));
	const children = [];
	try {
		const botsDir = join(tmp, "bots");
		const homeDir = join(tmp, "home");
		mkdirSync(homeDir, { recursive: true });
		const alpha = createBot("alpha", { name: "Alpha" }, botsDir);
		const beta = createBot("beta", { name: "Beta" }, botsDir);
		const legacy = createBot("legacy", { name: "Legacy" }, botsDir);

		const storeA = storeForBot(alpha);
		const storeB = storeForBot(beta);
		const logA = join(alpha.inbox, "runs.log");
		const logB = join(beta.inbox, "runs.log");
		const dueNow = stamp(new Date());
		const appendJob = (logFile) => ({
			name: "tick",
			enabled: true,
			every: 1,
			action: {
				kind: "shell",
				argv: ["node", "-e", `const fs=require('fs');const d=new Date();const m=d.toISOString().slice(0,16);fs.appendFileSync(${JSON.stringify(logFile)}, m+':'+process.ppid+'\\n')`],
			},
		});
		writeJobs(storeA, [appendJob(logA)]);
		writeJobs(storeB, [appendJob(logB)]);
		patchRunState(storeA, "tick", () => ({ next_fire: dueNow }));
		patchRunState(storeB, "tick", () => ({ next_fire: dueNow }));

		const childEnv = { ...process.env, HOME: homeDir, WAYNE_BOTS_DIR: botsDir };
		delete childEnv.WAYNE_INBOX_DIR;

		// 1. Legacy m365 stand-in holds legacy's heartbeat socket
		const legacyChild = await spawnReady(["--legacy", leaseIds(legacy).heartbeat], childEnv);
		children.push(legacyChild);

		// 2. Start two real Heartbeat worker processes
		const w1 = await spawnReady(["--worker", "sess-1111"], childEnv);
		children.push(w1);
		const w2 = await spawnReady(["--worker", "sess-2222"], childEnv);
		children.push(w2);

		// Wait until both alpha and beta ran once and owners settled
		const deadline = Date.now() + 10_000;
		while ((!existsSync(logA) || !existsSync(logB)) && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 100));
		}
		await new Promise((r) => setTimeout(r, 400));

		const owners = await listOwners();
		const alphaOwners = owners.filter((o) => o.chatId === leaseIds(alpha).heartbeat);
		const betaOwners = owners.filter((o) => o.chatId === leaseIds(beta).heartbeat);
		const legacyOwners = owners.filter((o) => o.chatId === leaseIds(legacy).heartbeat);
		strictEqual(alphaOwners.length, 1, "exactly one owner for alpha");
		strictEqual(betaOwners.length, 1, "exactly one owner for beta");
		strictEqual(legacyOwners.length, 1);
		strictEqual(legacyOwners[0].pid, legacyChild.pid, "legacy socket kept by legacy process");

		// Each run appends `<minute it ran>:<ppid>`. A wait that crosses a minute boundary legitimately runs the every-1 job
		// once per minute; the fault is two runs in one minute, so assert no minute repeats.
		const fireIds = (lines) => lines.map((l) => l.slice(0, l.lastIndexOf(":")));
		const linesA1 = readFileSync(logA, "utf8").trim().split("\n").filter(Boolean);
		const linesB1 = readFileSync(logB, "utf8").trim().split("\n").filter(Boolean);
		ok(linesA1.length >= 1, `alpha ran, got ${linesA1.join(",")}`);
		ok(linesB1.length >= 1, `beta ran, got ${linesB1.join(",")}`);
		strictEqual(new Set(fireIds(linesA1)).size, linesA1.length, `alpha fired a fire twice: ${linesA1.join(",")}`);
		strictEqual(new Set(fireIds(linesB1)).size, linesB1.length, `beta fired a fire twice: ${linesB1.join(",")}`);

		// 3. SIGKILL alpha's holder, plant an overdue job + stale claim (> 15m old), and verify survivor takes over and reruns it
		const victimPid = alphaOwners[0].pid;
		const victim = [w1, w2].find((c) => c.pid === victimPid);
		const survivor = [w1, w2].find((c) => c.pid !== victimPid);
		ok(victim && survivor);

		const exited = new Promise((res) => victim.once("exit", res));
		process.kill(victimPid, "SIGKILL");
		await exited;

		// Set next_fire 2m ago (so prepareFire uses minute(now)) and create stale claims for current & next minute (> 15m old)
		const now = new Date();
		const curFire = stamp(now).replace(" ", "T").replaceAll(":", "");
		const nextMinFire = stamp(new Date(now.getTime() + 60_000)).replace(" ", "T").replaceAll(":", "");
		const staleAtMs = Date.now() - 20 * 60_000;
		withWrite(storeA.root, (db) => {
			for (const fid of [curFire, nextMinFire]) {
				db.prepare("INSERT OR REPLACE INTO schedule_claims (bot_slug, job, fire, pid, claimed_at_ms) VALUES (?, ?, ?, ?, ?)").run(
					storeA.slug,
					"tick",
					fid,
					victimPid,
					staleAtMs,
				);
			}
		});
		patchRunState(storeA, "tick", (s) => ({ ...s, next_fire: stamp(new Date(Date.now() - 120_000)) }));

		const recoverDeadline = Date.now() + 10_000;
		while (readFileSync(logA, "utf8").trim().split("\n").filter(Boolean).length <= linesA1.length && Date.now() < recoverDeadline) {
			await new Promise((r) => setTimeout(r, 100));
		}

		const afterOwners = await listOwners();
		const newAlphaOwner = afterOwners.find((o) => o.chatId === leaseIds(alpha).heartbeat);
		ok(newAlphaOwner, "survivor must claim alpha heartbeat lease");
		strictEqual(newAlphaOwner.pid, survivor.pid);
		const linesA2 = readFileSync(logA, "utf8").trim().split("\n").filter(Boolean);
		strictEqual(linesA2.length, linesA1.length + 1, `expected stale claim recovered once, got ${linesA2.join(",")}`);
	} finally {
		for (const c of children) {
			try {
				c.kill("SIGKILL");
			} catch {}
		}
		rmSync(tmp, { recursive: true, force: true });
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
