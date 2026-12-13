/**
 * U15, U16, U21, U35, U36, U37, U41, U42: a `turn` fire lives on disk until its turn ends.
 *
 * Two-process cases (U36, U41) use real abstract sockets. The runner starts this file under `unshare -rn`.
 *
 *   node tests/turn.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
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

if (process.argv[2] === "--hold") {
	const { claim } = await jiti.import("pi-ext-m365/lease");
	const res = await claim({
		chatId: process.argv[3],
		label: process.argv[4] || "holder",
		pid: process.pid,
		sessionId: process.argv[5],
		cwd: "/tmp",
		since: new Date().toISOString(),
	});
	if ("owner" in res) process.exit(2);
	process.stdout.write("READY\n");
	setInterval(() => {}, 60_000);
	await new Promise(() => {});
}

if (process.argv[2] === "--role") {
	const role = process.argv[3];
	const { claim } = await jiti.import("pi-ext-m365/lease");
	const jobs = await jiti.import("../inbox/cli/jobs.ts");
	const { storeForBot } = await jiti.import("../inbox/cli/store.ts");
	const { createHost } = await jiti.import("../bots/host.ts");
	const { syncHome, refresh: homeRefresh, onAgentEnd, configureHome, releaseHome } = await jiti.import("../bots/home.ts");
	const { settleBoardAuto } = await jiti.import("../bots/board-auto-child.ts");
	const { findBot, leaseIds } = await jiti.import("../bots/registry.ts");
	const bot = findBot("wayne");
	const store = storeForBot(bot);
	const leases = leaseIds(bot);
	const sent = [];
	configureHome({
		send: (message, options) => {
			sent.push({ message, options });
			process.stdout.write(`SENT ${JSON.stringify({ message, options })}\n`);
		},
		status: () => {},
	});
	const inbox = [];
	process.stdin.setEncoding("utf8");
	process.stdin.on("data", (d) => inbox.push(...String(d).split("\n").filter(Boolean)));
	const next = () =>
		new Promise((resolve) => {
			const wait = () => {
				if (inbox.length) resolve(inbox.shift());
				else setTimeout(wait, 10);
			};
			wait();
		});
	const reply = (text) => process.stdout.write(`DONE ${text}\n`);
	if (role === "host") {
		const held = await claim({
			chatId: leases.heartbeat,
			label: "wayne-bot heartbeat wayne",
			pid: process.pid,
			sessionId: "host-sess",
			cwd: "/tmp",
			since: new Date().toISOString(),
		});
		if ("owner" in held) process.exit(2);
		const host = createHost(bot, { getCtx: () => undefined });
		process.stdout.write("READY\n");
		for (;;) {
			const cmd = await next();
			if (cmd === "quit") {
				host.close();
				held.lease.close();
				process.exit(0);
			}
			host.tick(jobs.parseStamp(cmd), undefined);
			await host.idle();
			reply(jobs.readJobs(store)[0]?.turn_fire?.state ?? "settled");
		}
	}
	const sessionId = "home-sess";
	const ctx = {
		agent: { kind: "main" },
		cwd: bot.home,
		sessionManager: { getSessionId: () => sessionId, getCwd: () => ctx.cwd },
		isIdle: () => true,
		ui: { notify: () => {} },
	};
	await syncHome(ctx);
	process.stdout.write("READY\n");
	for (;;) {
		const cmd = await next();
		if (cmd === "quit") {
			releaseHome();
			await settleBoardAuto();
			process.exit(0);
		}
		if (cmd.startsWith("end ")) {
			const [marker, stop] = cmd.slice(4).split(" ");
			onAgentEnd(
				{
					messages: [
						{ customType: "wayne-bot-turn", details: { marker } },
						{ role: "assistant", stopReason: stop, errorMessage: stop === "error" ? "model failed" : undefined },
					],
				},
				ctx,
			);
			await new Promise((r) => setTimeout(r, 30));
			reply(jobs.readJobs(store)[0]?.turn_fire?.state ?? "settled");
			continue;
		}
		homeRefresh(ctx);
		await new Promise((r) => setTimeout(r, 40));
		reply(String(sent.length));
	}
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-turn-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
process.env.WAYNE_BOT_PEERS_DIR = join(tmp, "peers");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_INBOX_DIR;
mkdirSync(process.env.HOME, { recursive: true });

const jobs = await jiti.import("../inbox/cli/jobs.ts");
const { withRead } = await jiti.import("../state/db.ts");
const { patchRunState, RUN_FIELDS } = await jiti.import("../state/schedule.ts");
import { live } from "../inbox/tests/rows.mjs";
const { storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { createBot, leaseIds } = await jiti.import("../bots/registry.ts");
const { listOwners } = await jiti.import("pi-ext-m365/lease");
const { createHost } = await jiti.import("../bots/host.ts");
const { syncHome, refresh: homeRefresh, onAgentEnd, configureHome, releaseHome, setCompacting } = await jiti.import("../bots/home.ts");
const { settleBoardAuto } = await jiti.import("../bots/board-auto-child.ts");

const sent = [];
const statusLines = [];
configureHome({
	send: (message, options) => sent.push({ message, options }),
	status: (line) => statusLines.push(line),
});

let failed = 0;
async function check(label, fn) {
	sent.length = 0;
	statusLines.length = 0;
	setCompacting(false);
	releaseHome();
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 2000) => {
	const deadline = Date.now() + ms;
	while (!(await pred())) {
		if (Date.now() > deadline) throw new Error("timed out");
		await sleep(20);
	}
};
const at = (text) => jobs.parseStamp(text);
const plus = (text, min) => new Date(at(text).getTime() + min * 60_000);
const jobOf = (store) => jobs.readJobs(store)[0];

function seedJobs(store, list) {
	jobs.writeJobs(store, list.map(jobs.jobDefinition));
	for (const j of list) {
		const state = {};
		for (const k of RUN_FIELDS) {
			if (j[k] !== undefined) state[k] = j[k];
		}
		patchRunState(store, j.name, () => state);
	}
}

function writeTurn(store, extra = {}) {
	seedJobs(store, [
		{
			name: "wake",
			enabled: true,
			every: 60,
			fires: 0,
			next_fire: "2026-11-10 12:00",
			action: { kind: "turn", text: "say done" },
			...extra,
		},
	]);
}

function ctxFor(bot, { idle = true, id = "s1" } = {}) {
	const ctx = {
		agent: { kind: "main" },
		cwd: bot.home,
		sessionManager: { getSessionId: () => id, getCwd: () => ctx.cwd },
		isIdle: () => idle,
		ui: { notify: () => {} },
	};
	return ctx;
}

function endEvent(marker, stop = "stop", error = "model failed") {
	return {
		messages: [
			{ customType: "wayne-bot-turn", details: { marker } },
			{ role: "assistant", stopReason: stop, errorMessage: stop === "error" ? error : undefined, content: [{ type: "text", text: "done" }] },
		],
	};
}

function hold(chatId, sessionId, label = "holder") {
	const child = spawn(process.execPath, [SELF, "--hold", chatId, label, sessionId], { stdio: ["ignore", "pipe", "pipe"] });
	let out = "";
	child.stdout.on("data", (d) => (out += d));
	return {
		pid: child.pid,
		ready: () =>
			new Promise((resolve, reject) => {
				const t = setTimeout(() => reject(new Error(`holder never ready: ${out}`)), 4000);
				const wait = () => (out.includes("READY") ? (clearTimeout(t), resolve()) : setTimeout(wait, 20));
				wait();
			}),
		kill: () =>
			new Promise((resolve) => {
				child.once("exit", () => resolve());
				child.kill("SIGKILL");
			}),
	};
}

function peer(role, env) {
	const child = spawn(process.execPath, [SELF, "--role", role], { env, stdio: ["pipe", "pipe", "pipe"] });
	let out = "";
	let err = "";
	child.stdout.on("data", (d) => (out += d));
	child.stderr.on("data", (d) => (err += d));
	const ready = () =>
		new Promise((resolve, reject) => {
			const t = setTimeout(() => reject(new Error(`${role} never ready\n${out}\n${err}`)), 6000);
			const wait = () => (out.includes("READY") ? (clearTimeout(t), resolve()) : setTimeout(wait, 20));
			wait();
		});
	const ask = (cmd) =>
		new Promise((resolve, reject) => {
			const mark = out.length;
			child.stdin.write(`${cmd}\n`);
			const t = setTimeout(() => reject(new Error(`${role} no reply to ${cmd}\n${out.slice(mark)}\n${err}`)), 6000);
			const wait = () => {
				const fresh = out.slice(mark);
				const line = fresh.split("\n").find((l) => l.startsWith("DONE "));
				if (line) {
					clearTimeout(t);
					resolve({ line: line.slice(5), sent: [...fresh.matchAll(/^SENT (.*)$/gm)].map((m) => JSON.parse(m[1])) });
					return;
				}
				setTimeout(wait, 15);
			};
			wait();
		});
	return {
		ready,
		ask,
		kill: () =>
			new Promise((resolve) => {
				child.once("exit", () => resolve());
				child.kill("SIGKILL");
			}),
	};
}

async function offer(host, store, when) {
	host.tick(when, undefined);
	await host.idle();
	return jobOf(store);
}

try {
	await check("U15: idle home sends wayne-bot-turn without awaiting; busy or compacting leaves the fire", async () => {
		const bot = createBot("u15");
		const store = storeForBot(bot);
		writeTurn(store);
		const host = createHost(bot, { getCtx: () => undefined });
		const busy = ctxFor(bot, { idle: false });
		await syncHome(busy);
		await offer(host, store, at("2026-11-10 12:00"));
		const before = jobOf(store);
		ok(before.turn_fire && before.turn_fire.state === "waiting");
		homeRefresh(busy);
		await sleep(40);
		strictEqual(sent.length, 0);
		deepStrictEqual(jobOf(store).turn_fire, before.turn_fire);
		strictEqual(jobOf(store).next_fire, before.next_fire);

		setCompacting(true);
		busy.isIdle = () => true;
		homeRefresh(busy);
		await sleep(40);
		strictEqual(sent.length, 0);
		strictEqual(jobOf(store).next_fire, "2026-11-10 12:00");
		setCompacting(false);

		const pending = homeRefresh(busy);
		await Promise.resolve();
		strictEqual(sent.length, 1, "sendMessage returns before the turn is awaited");
		await pending;
		strictEqual(sent[0].message.customType, "wayne-bot-turn");
		strictEqual(sent[0].message.content, "say done");
		strictEqual(sent[0].message.display, true);
		strictEqual(sent[0].options.triggerTurn, true);
		strictEqual(sent[0].message.details.marker, "wake:2026-11-10T1200:1");
		host.close();
	});

	await check("U15: 29 min stays waiting, 30 min skips, and no home waits on the first offer", async () => {
		const bot = createBot("u15b");
		const store = storeForBot(bot);
		const host = createHost(bot, { getCtx: () => undefined });
		writeTurn(store, { deliver_within: 30 });
		releaseHome();
		const held = hold(leaseIds(bot).home, "kept");
		await held.ready();
		await offer(host, store, at("2026-11-10 12:00"));
		await offer(host, store, plus("2026-11-10 12:00", 29));
		strictEqual(jobOf(store).turn_fire?.state, "waiting", "29 min stays waiting");
		await offer(host, store, plus("2026-11-10 12:00", 30));
		strictEqual(jobOf(store).turn_fire, undefined);
		strictEqual(jobOf(store).last.status, "skipped");
		ok(jobOf(store).last.detail.includes("not delivered within 30 min"), jobOf(store).last.detail);
		strictEqual(live(store).length, 0, "a skipped fire writes no row");
		await held.kill();
		await until(async () => !(await listOwners()).some((o) => o.chatId === leaseIds(bot).home));

		writeTurn(store, { next_fire: "2026-11-10 13:00" });
		releaseHome();
		await offer(host, store, at("2026-11-10 13:00"));
		strictEqual(jobOf(store).turn_fire?.state, "waiting", "no home on the first offer: still waiting");
		ok(!String(jobOf(store).last?.detail ?? "").includes("no home session"));
		host.close();
	});

	await check("U16: a due turn writes one waiting fire and a fresh host re-offers it", async () => {
		const bot = createBot("u16");
		const store = storeForBot(bot);
		writeTurn(store);
		const ctx = ctxFor(bot, { idle: false });
		await syncHome(ctx);
		const host = createHost(bot, { getCtx: () => ctx });
		await offer(host, store, at("2026-11-10 12:00"));
		const job = jobOf(store);
		strictEqual(job.next_fire, "2026-11-10 12:00");
		deepStrictEqual(
			{ fire: job.turn_fire.fire, state: job.turn_fire.state, attempts: job.turn_fire.attempts },
			{ fire: "2026-11-10T1200", state: "waiting", attempts: 0 },
		);
		strictEqual(readFileSync(join(bot.inbox, "rules.yaml"), "utf8").includes("turn_fire:"), false);

		const host2 = createHost(bot, { getCtx: () => ctx });
		await offer(host2, store, at("2026-11-10 12:01"));
		strictEqual(jobOf(store).turn_fire.fire, "2026-11-10T1200");
		strictEqual(readFileSync(join(bot.inbox, "rules.yaml"), "utf8").includes("turn_fire:"), false);

		ctx.isIdle = () => true;
		homeRefresh(ctx);
		await sleep(40);
		strictEqual(sent.length, 1, "delivered on the first idle tick");
		strictEqual(jobOf(store).turn_fire.state, "running");
		host.close();
		host2.close();
	});

	await check("U33: a waiting turn fire is offered on onAgentEnd with no refresh call; the fire runs and nothing ticks", async () => {
		const bot = createBot("u33");
		const store = storeForBot(bot);
		writeTurn(store);
		const busyCtx = ctxFor(bot, { idle: false, id: "sess-33" });
		await syncHome(busyCtx);
		const host = createHost(bot, { getCtx: () => busyCtx });
		await offer(host, store, at("2026-11-10 12:00"));
		strictEqual(jobOf(store).turn_fire?.state, "waiting");
		strictEqual(sent.length, 0, "a busy session offers nothing");

		busyCtx.isIdle = () => true;
		onAgentEnd({ messages: [] }, busyCtx);
		// The inbox-dir watcher's debounce is 1 s and calls refresh: a send inside 100 ms can only come from the
		// agent_end path. The marker is this fire's own, minted by deliverTurn for attempt 1.
		await until(() => sent.length === 1, 100);
		strictEqual(sent[0].message.customType, "wayne-bot-turn");
		strictEqual(sent[0].message.details.marker, "wake:2026-11-10T1200:1", "the marker names this fire's first attempt");
		strictEqual(jobOf(store).turn_fire?.state, "running", "the fire runs once the agent_end offers it");
		host.close();
	});

	await check("U35: marker, ok and fail settlement, and a marker-less end", async () => {
		const bot = createBot("u35");
		const store = storeForBot(bot);
		writeTurn(store);
		const ctx = ctxFor(bot, { id: "sess-35" });
		await syncHome(ctx);
		const host = createHost(bot, { getCtx: () => ctx });
		await offer(host, store, at("2026-11-10 12:00"));
		homeRefresh(ctx);
		await sleep(40);
		const running = jobOf(store);
		strictEqual(running.turn_fire.state, "running");
		strictEqual(running.turn_fire.attempts, 1);
		strictEqual(running.turn_fire.pid, process.pid);
		strictEqual(running.turn_fire.session, "sess-35");
		ok(running.turn_fire.since);
		strictEqual(sent[0].message.details.marker, "wake:2026-11-10T1200:1");

		onAgentEnd({ messages: [{ role: "assistant", stopReason: "stop" }] }, ctx);
		await sleep(30);
		strictEqual(jobOf(store).turn_fire?.state, "running", "no marker leaves running");

		onAgentEnd(endEvent("wake:2026-11-10T1200:1", "error", "provider down"), ctx);
		await sleep(30);
		const failedJob = jobOf(store);
		strictEqual(failedJob.turn_fire, undefined);
		strictEqual(failedJob.last.status, "fail");
		ok(failedJob.next_fire !== "2026-11-10 12:00");
		ok(live(store).some((r) => r.key === "incident:wake"), "fail uses the incident path");

		writeTurn(store, { next_fire: "2026-11-10 14:00" });
		await offer(host, store, at("2026-11-10 14:00"));
		homeRefresh(ctx);
		await sleep(40);
		onAgentEnd(endEvent("wake:2026-11-10T1400:1"), ctx);
		await sleep(30);
		const settled = jobOf(store);
		strictEqual(settled.turn_fire, undefined);
		strictEqual(settled.last.status, "ok");
		const advanced = settled.next_fire;
		onAgentEnd(endEvent("wake:2026-11-10T1400:1"), ctx);
		await sleep(30);
		strictEqual(jobOf(store).next_fire, advanced, "a repeated agent_end does not advance again");
		strictEqual(readFileSync(join(bot.inbox, "rules.yaml"), "utf8").includes("turn_fire:"), false);
		host.close();
	});

	await check("U35: an agent_end holding an older marker settles only the running attempt", async () => {
		const bot = createBot("u35c");
		const store = storeForBot(bot);
		writeTurn(store);
		const ctx = ctxFor(bot, { id: "sess-35c" });
		await syncHome(ctx);
		const host = createHost(bot, { getCtx: () => ctx });
		await offer(host, store, at("2026-11-10 12:00"));
		homeRefresh(ctx);
		await sleep(40);
		// Attempt 1 ends in a crash-free requeue path: the fire goes back to waiting and is delivered again as attempt 2.
		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 2, pid: process.pid, session: "sess-35c", since: "2026-11-10 12:05:00" } }]);
		const both = {
			messages: [
				{ customType: "wayne-bot-turn", details: { marker: "wake:2026-11-10T1200:1" } },
				{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "first" }] },
				{ customType: "wayne-bot-turn", details: { marker: "wake:2026-11-10T1200:2" } },
				{ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "second" }] },
			],
		};
		onAgentEnd(both, ctx);
		await sleep(30);
		const settled = jobOf(store);
		strictEqual(settled.turn_fire, undefined, "the attempt-2 marker settles the running fire");
		strictEqual(settled.last.status, "ok");

		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 2, pid: process.pid, session: "sess-35c", since: "2026-11-10 12:06:00" }, last: undefined }]);
		onAgentEnd({ ...both, willContinue: true }, ctx);
		await sleep(30);
		strictEqual(jobOf(store).turn_fire?.state, "running", "a continuing loop is not the turn's end");
		onAgentEnd(both, ctx);
		await sleep(30);
		strictEqual(jobOf(store).turn_fire, undefined, "the final agent_end settles once");
		strictEqual(jobOf(store).last.status, "ok");
		strictEqual(readFileSync(join(bot.inbox, "rules.yaml"), "utf8").includes("turn_fire:"), false);
		host.close();
	});

	await check("U37: consecutive fires in one growing context each settle once", async () => {
		const bot = createBot("u37c");
		const store = storeForBot(bot);
		writeTurn(store, { next_fire: "2026-11-10 12:00" });
		const ctx = ctxFor(bot, { id: "sess-37c" });
		await syncHome(ctx);
		const host = createHost(bot, { getCtx: () => ctx });
		const context = [];
		const endWith = (marker) => {
			context.push({ customType: "wayne-bot-turn", details: { marker } });
			context.push({ role: "assistant", stopReason: "stop", content: [{ type: "text", text: "done" }] });
			onAgentEnd({ messages: [...context] }, ctx);
		};

		await offer(host, store, at("2026-11-10 12:00"));
		homeRefresh(ctx);
		await sleep(40);
		endWith("wake:2026-11-10T1200:1");
		await sleep(30);
		strictEqual(jobOf(store).last.status, "ok");
		strictEqual(jobOf(store).turn_fire, undefined);

		writeTurn(store, { next_fire: "2026-11-10 13:00" });
		await offer(host, store, at("2026-11-10 13:00"));
		homeRefresh(ctx);
		await sleep(40);
		strictEqual(jobOf(store).turn_fire.state, "running", "F2 was delivered");
		endWith("wake:2026-11-10T1300:1");
		await sleep(30);
		strictEqual(jobOf(store).turn_fire, undefined, "F2 settles despite F1's marker in context");
		strictEqual(jobOf(store).last.status, "ok");
		const advanced = jobOf(store).next_fire;
		endWith("wake:2026-11-10T1300:1");
		await sleep(30);
		strictEqual(jobOf(store).next_fire, advanced, "a repeated agent_end does not advance again");
		host.close();
	});

	await check("a long-running job does not block turn creation, expiry, or another due job", async () => {
		const bot = createBot("u-long");
		const store = storeForBot(bot);
		const shortMark = join(bot.inbox, "short-ran");
		seedJobs(store, [
			{ name: "long", enabled: true, every: 60, fires: 0, next_fire: "2026-11-10 12:00", action: { kind: "shell", argv: ["sleep", "5"] } },
			{ name: "short", enabled: true, every: 1, fires: 0, next_fire: "2026-11-10 12:30", action: { kind: "shell", argv: ["touch", shortMark] } },
			{ name: "wake", enabled: true, every: 60, fires: 0, next_fire: "2026-11-10 12:00", deliver_within: 30, action: { kind: "turn", text: "say done" } },
			{ name: "wake2", enabled: true, every: 60, fires: 0, next_fire: "2026-11-10 12:30", action: { kind: "turn", text: "say done again" } },
		]);
		const ctx = ctxFor(bot, { idle: false }); // a home exists but stays busy, so the fires keep waiting
		await syncHome(ctx);
		const host = createHost(bot, { getCtx: () => ctx });
		const hasClaim = () =>
			withRead(store.root, false, (db) =>
				Boolean(db.prepare("SELECT 1 FROM schedule_claims WHERE bot_slug = ? AND job = 'long' AND fire = '2026-11-10T1200'").get(store.slug)),
			);
		host.tick(at("2026-11-10 12:00"), undefined);
		await until(() => jobs.readJobs(store).find((j) => j.name === "wake")?.turn_fire?.state === "waiting" && hasClaim());
		ok(hasClaim(), "the long job is still running");

		host.tick(plus("2026-11-10 12:00", 30), undefined);
		await until(() => {
			const all = jobs.readJobs(store);
			return all.find((j) => j.name === "wake")?.turn_fire === undefined && all.find((j) => j.name === "wake2")?.turn_fire?.state === "waiting";
		});
		const all = jobs.readJobs(store);
		ok(String(all.find((j) => j.name === "wake").last.detail).includes("not delivered within 30 min"), all.find((j) => j.name === "wake").last.detail);
		strictEqual(all.find((j) => j.name === "wake2").turn_fire.state, "waiting", "a new turn fire is created while the long job runs");
		ok(existsSync(shortMark), "the short job started before the long job ended");
		ok(hasClaim(), "the long job is still running when the short one has started");
		await host.idle();
		host.close();
	});

	await check("U36: dead, switched, and leaseless owners requeue; a live owner stays; the cap fails", async () => {
		const bot = createBot("u36");
		const store = storeForBot(bot);
		const home = leaseIds(bot).home;
		const host = createHost(bot, { getCtx: () => undefined });
		writeTurn(store);

		const dead = hold(home, "dead-sess");
		await dead.ready();
		const deadPid = dead.pid;
		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 1, pid: deadPid, session: "dead-sess", since: "2026-11-10 12:00:01" } }]);
		await dead.kill();
		await offer(host, store, at("2026-11-10 12:01"));
		strictEqual(jobOf(store).turn_fire.state, "waiting");
		strictEqual(jobOf(store).turn_fire.attempts, 1);

		const other = hold(home, "other-sess", "other home");
		await other.ready();
		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 1, pid: other.pid, session: "recorded-sess", since: "2026-11-10 12:01:00" } }]);
		await offer(host, store, at("2026-11-10 12:02"));
		strictEqual(jobOf(store).turn_fire.state, "waiting", "home switched away");
		await other.kill();

		const alive = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
		await sleep(50);
		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 1, pid: alive.pid, session: "gone", since: "2026-11-10 12:02:00" } }]);
		await offer(host, store, at("2026-11-10 12:03"));
		strictEqual(jobOf(store).turn_fire.state, "waiting", "alive pid with no home lease");
		alive.kill("SIGKILL");

		const kept = hold(home, "kept-sess");
		await kept.ready();
		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 1, pid: kept.pid, session: "kept-sess", since: "2026-11-10 12:00:00" } }]);
		await offer(host, store, at("2026-11-10 12:04"));
		strictEqual(jobOf(store).turn_fire.state, "running");
		strictEqual(jobOf(store).turn_fire.session, "kept-sess");
		await kept.kill();

		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 2, pid: deadPid, session: "dead-sess", since: "2026-11-10 12:04:00" } }]);
		await offer(host, store, at("2026-11-10 12:05"));
		strictEqual(jobOf(store).turn_fire, undefined);
		strictEqual(jobOf(store).last.status, "fail");
		ok(jobOf(store).last.detail.includes("interrupted"), jobOf(store).last.detail);

		const ctx = ctxFor(bot, { id: "again" });
		await syncHome(ctx);
		seedJobs(store, [{ ...jobOf(store), next_fire: "2026-11-10 12:06", last: undefined, turn_fire: { fire: "2026-11-10T1206", state: "waiting", attempts: 1, since: "2026-11-10 12:06:00" } }]);
		homeRefresh(ctx);
		await sleep(40);
		strictEqual(sent.at(-1).message.details.marker, "wake:2026-11-10T1206:2");
		host.close();
	});

	await check("U36: a listOwners failure leaves the fire and shows the error", async () => {
		const bot = createBot("u36b");
		const store = storeForBot(bot);
		writeTurn(store);
		const fire = { fire: "2026-11-10T1200", state: "running", attempts: 1, pid: process.pid, session: "x", since: "2026-11-10 12:00:00" };
		seedJobs(store, [{ ...jobOf(store), turn_fire: fire }]);
		const host = createHost(bot, { getCtx: () => undefined, listOwners: async () => { throw new Error("proc unreadable"); } });
		await offer(host, store, at("2026-11-10 12:01"));
		deepStrictEqual(jobOf(store).turn_fire, fire);
		ok(String(host.error?.() ?? "").includes("proc unreadable"), String(host.error?.()));
		host.close();
	});

	await check("U37: one fire settles once and is sent at most twice", async () => {
		let n = 0;
		await fc.assert(
			fc.asyncProperty(
				fc.array(fc.constantFrom("kill", "restart", "resume", "switch", "deliver", "end-ok", "end-fail", "end-none", "expire"), { minLength: 1, maxLength: 10 }),
				async (steps) => {
					n++;
					const dir = mkdtempSync(join(tmpdir(), "wayne-turn-u37-"));
					const prevBots = process.env.WAYNE_BOTS_DIR;
					const prevHome = process.env.HOME;
					process.env.WAYNE_BOTS_DIR = join(dir, "bots");
					process.env.HOME = join(dir, "home");
					mkdirSync(process.env.HOME, { recursive: true });
					const localSent = [];
					configureHome({
						send: (message) => localSent.push(message),
						status: () => {},
					});
					try {
						const bot = createBot(`p${n}`);
						const store = storeForBot(bot);
						writeTurn(store, { deliver_within: 30 });
						const ctx = ctxFor(bot, { id: "prop-sess" });
						await syncHome(ctx);
						let homeBound = false;
						let h = createHost(bot, { getCtx: () => ctx });
						let minute = 0;
						const tickAt = async () => {
							h.tick(plus("2026-11-10 12:00", minute), undefined);
							await h.idle();
						};
						await offer(h, store, at("2026-11-10 12:00"));
						ok(jobOf(store).turn_fire, "a due turn must persist a fire before any step");
						for (const op of steps) {
							if (op === "expire") minute = 40;
							else minute += 1;
							if (op === "kill" || op === "restart") {
								h.close();
								if (op === "kill") {
									releaseHome();
									homeBound = false;
								}
								h = createHost(bot, { getCtx: () => ctx });
							} else if (op === "resume") {
								await syncHome(ctx);
								homeBound = true;
							} else if (op === "switch") {
								releaseHome();
								homeBound = false;
							} else if (op === "deliver" && homeBound) {
								ctx.isIdle = () => true;
								setCompacting(false);
								homeRefresh(ctx);
								await sleep(15);
							} else if (op.startsWith("end") && homeBound) {
								const stop = op === "end-fail" ? "error" : "stop";
								const tf = jobOf(store).turn_fire;
								const marker = op !== "end-none" && tf ? `wake:${tf.fire}:${tf.state === "waiting" ? tf.attempts + 1 : tf.attempts}` : undefined;
								onAgentEnd(
									{
										messages: [
											...(marker ? [{ customType: "wayne-bot-turn", details: { marker } }] : []),
											{ role: "assistant", stopReason: stop, errorMessage: stop === "error" ? "x" : undefined },
										],
									},
									ctx,
								);
								await sleep(15);
							}
							await tickAt();
						}
						minute = 90;
						releaseHome();
						await tickAt();
						// A fire the minute-90 tick requeued (running, home gone) counts its window from the requeue
						// time, so one more tick past deliver_within must settle it.
						minute += 31;
						await tickAt();
						// The 12:00 fire is settled. A recurring job may open a later slot on the way (a slot with no
						// home waits its own window), so the invariant is per fire, not "no fire pending".
						const job = jobOf(store);
						ok(job.turn_fire?.fire !== "2026-11-10T1200", `the 12:00 fire settled: ${JSON.stringify(job.turn_fire)}`);
						ok(["ok", "fail", "skipped"].includes(job.last?.status), JSON.stringify(job.last));
						const sends = localSent.filter((m) => m.customType === "wayne-bot-turn" && String(m.details?.marker).startsWith("wake:2026-11-10T1200:")).length;
						ok(sends <= 2, `sent ${sends}`);
						h.close();
						releaseHome();
					} finally {
						process.env.WAYNE_BOTS_DIR = prevBots;
						process.env.HOME = prevHome;
						configureHome({
							send: (message, options) => sent.push({ message, options }),
							status: (line) => statusLines.push(line),
						});
						await settleBoardAuto();
						rmSync(dir, { recursive: true, force: true });
					}
				},
			),
			{ numRuns: 15 },
		);
	});

	await check("U41: host process creates, home process delivers and settles, one send", async () => {
		const bot = createBot("wayne");
		const store = storeForBot(bot);
		writeTurn(store);
		const env = { ...process.env, HOME: process.env.HOME, WAYNE_BOTS_DIR: process.env.WAYNE_BOTS_DIR };
		const a = peer("host", env);
		const b = peer("home", env);
		await a.ready();
		await b.ready();
		try {
			const created = await a.ask("2026-11-10 12:00");
			strictEqual(created.line, "waiting");
			strictEqual(created.sent.length, 0, "the host never sends");
			strictEqual(jobOf(store).turn_fire.state, "waiting");
			const delivered = await b.ask("2026-11-10 12:00");
			strictEqual(delivered.sent.length, 1);
			strictEqual(delivered.sent[0].message.details.marker, "wake:2026-11-10T1200:1");
			strictEqual(delivered.sent[0].message.customType, "wayne-bot-turn");
			strictEqual(jobOf(store).turn_fire.state, "running");
			ok(jobOf(store).turn_fire.pid > 0 && jobOf(store).turn_fire.pid !== process.pid, String(jobOf(store).turn_fire.pid));
			strictEqual(jobOf(store).turn_fire.session, "home-sess");
			const settled = await b.ask("end wake:2026-11-10T1200:1 stop");
			strictEqual(settled.line, "settled");
			strictEqual(jobOf(store).turn_fire, undefined);
			strictEqual(jobOf(store).last.status, "ok");
			const again = await a.ask("2026-11-10 12:01");
			strictEqual(again.sent.length, 0);
			ok(!readFileSync(join(bot.inbox, "rules.yaml"), "utf8").includes("turn_fire:"));
		} finally {
			await a.kill();
			await b.kill();
		}
	});

	await check("U21: no home waits until deliver_within; a home bound at minute 10 delivers it", async () => {
		const bot = createBot("u21");
		const store = storeForBot(bot);
		const host = createHost(bot, { getCtx: () => undefined });
		writeTurn(store, { deliver_within: 30 });
		await offer(host, store, at("2026-11-10 12:00"));
		strictEqual(jobOf(store).turn_fire?.state, "waiting");
		await offer(host, store, plus("2026-11-10 12:00", 9));
		strictEqual(jobOf(store).turn_fire?.state, "waiting", "minute 9, no home");
		const ctx = ctxFor(bot, { id: "late-home" });
		// The bind is a delivery trigger: the home offers the waiting fire as it binds, at minute 10.
		await syncHome(ctx);
		strictEqual(sent.length, 1, "delivered to the home at bind, minute 10");
		strictEqual(sent[0].message.details.marker, "wake:2026-11-10T1200:1");
		strictEqual(jobOf(store).turn_fire.state, "running");
		await offer(host, store, plus("2026-11-10 12:00", 10));
		strictEqual(sent.length, 1, "the host's later offer sends nothing more");
		ok(!String(jobOf(store).last?.detail ?? "").includes("no home session"));
		host.close();
	});

	await check("U42: a requeued fire waits for /resume; a never-delivered fire waits out its window without a home", async () => {
		const bot = createBot("u42");
		const store = storeForBot(bot);
		const host = createHost(bot, { getCtx: () => undefined });
		writeTurn(store, { deliver_within: 30 });
		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 1, pid: 1 << 22, session: "dead", since: "2026-11-10 12:00:00" } }]);
		for (let m = 0; m <= 10; m++) {
			await offer(host, store, plus("2026-11-10 12:00", m));
			strictEqual(jobOf(store).turn_fire?.state, "waiting", `minute ${m}`);
			ok(!String(jobOf(store).last?.detail ?? "").includes("no home session"));
		}
		const ctx = ctxFor(bot, { id: "resumed" });
		await syncHome(ctx);
		homeRefresh(ctx);
		await sleep(40);
		strictEqual(sent.at(-1)?.message.details.marker, "wake:2026-11-10T1200:2");
		releaseHome();

		writeTurn(store, { next_fire: "2026-11-10 15:00", deliver_within: 30 });
		seedJobs(store, [{ ...jobOf(store), turn_fire: { fire: "2026-11-10T1500", state: "waiting", attempts: 1, since: "2026-11-10 15:00:00" } }]);
		await offer(host, store, plus("2026-11-10 15:00", 29));
		strictEqual(jobOf(store).turn_fire?.state, "waiting");
		await offer(host, store, plus("2026-11-10 15:00", 30));
		strictEqual(jobOf(store).turn_fire, undefined);
		ok(jobOf(store).last.detail.includes("not delivered within 30 min"), jobOf(store).last.detail);

		writeTurn(store, { next_fire: "2026-11-10 16:00", deliver_within: 30 });
		releaseHome();
		await offer(host, store, at("2026-11-10 16:00"));
		strictEqual(jobOf(store).turn_fire?.state, "waiting", "no home on the first offer: still waiting");
		await offer(host, store, plus("2026-11-10 16:00", 29));
		strictEqual(jobOf(store).turn_fire?.state, "waiting", "minute 29, still no home: still waiting");
		await offer(host, store, plus("2026-11-10 16:00", 30));
		strictEqual(jobOf(store).turn_fire, undefined);
		strictEqual(jobOf(store).last.status, "skipped");
		ok(jobOf(store).last.detail.includes("not delivered within 30 min"), jobOf(store).last.detail);
		host.close();
	});

	await check("I8: a turn settled late keeps its slot grid: next_fire comes from the fire time, for every and cron alike", async () => {
		for (const [name, outcome] of [
			["ok", { status: "ok" }],
			["fail", { status: "fail", detail: "boom" }],
			["skipped", { status: "skipped", detail: "judge skipped" }],
		]) {
			const bot = createBot(`i8-${name}`);
			const store = storeForBot(bot);
			writeTurn(store, { every: 60, next_fire: "2026-11-10 12:00", turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 1, since: "2026-11-10 12:00:00" } });
			jobs.settleTurnFire(store, "wake", "2026-11-10T1200", "running", 1, outcome, at("2026-11-10 12:25"));
			const settled = jobOf(store);
			strictEqual(settled.turn_fire, undefined, name);
			strictEqual(settled.next_fire, "2026-11-10 13:00", `${name}: every: the slot after 12:00, not 12:25 + 60`);
			strictEqual(settled.last.at, "2026-11-10 12:25", `${name}: last.at is the settle time`);
		}
	});

	await check("I8/D11: a cron turn whose next slot passed during its run stays due, so the next tick catches it up or logs it missed", async () => {
		// Fired 12:00 (every 15 min: 12:00, 12:15, 12:30), settled 12:40. The 12:15 and 12:30 slots passed while it ran.
		const bot = createBot("i8-cron");
		const store = storeForBot(bot);
		const cronJob = { name: "wake", enabled: true, cron: "*/15 * * * *", fires: 0, next_fire: "2026-11-10 12:00", action: { kind: "turn", text: "say done" }, turn_fire: { fire: "2026-11-10T1200", state: "running", attempts: 1, since: "2026-11-10 12:00:00" } };
		seedJobs(store, [cronJob]);
		jobs.settleTurnFire(store, "wake", "2026-11-10T1200", "running", 1, { status: "ok" }, at("2026-11-10 12:40"));
		const settled = jobOf(store);
		strictEqual(settled.next_fire, "2026-11-10 12:15", "the slot after the fire is still due, not 12:45 from the settle time");
		// The settle minute is the last.at guard: the next tick (12:41) sees the overdue slot.
		const due = jobs.dueJobs(jobs.readJobs(store), at("2026-11-10 12:41")).find((d) => d.job.name === "wake");
		ok(due, "the overdue cron slot is due on the next tick");
		strictEqual(due.fire, "run", "inside catch_up_window (default 120 min) it runs as a catch-up");
		const sentAt = jobs.prepareFire(store, "wake", "2026-11-10 12:15", "run", at("2026-11-10 12:41"));
		strictEqual(sentAt, "2026-11-10T1230", "the catch-up fire is the latest missed slot, 12:30");
	});
} finally {
	releaseHome();
	await settleBoardAuto();
	rmSync(tmp, { recursive: true, force: true });
	if (failed) {
		console.log(`\n${failed} failed`);
		process.exit(1);
	}
	console.log("\nall green");
}

