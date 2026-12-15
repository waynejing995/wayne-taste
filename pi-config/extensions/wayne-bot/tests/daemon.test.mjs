import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";
import { once } from "node:events";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WB = join(PKG, "bin", "wb");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createBot, leaseIds } = await jiti.import("../bots/registry.ts");
const { listenBell } = await jiti.import("../board/bell.ts");
const { callDaemon } = await jiti.import("../daemon/control.ts");
const { listOwners, claim } = await jiti.import("pi-ext-m365/lease");
const { storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { makeDue, readJobs, writeJobs } = await jiti.import("../inbox/cli/jobs.ts");
const { doneRows } = await jiti.import("../inbox/cli/ledger.ts");
const { SCHEMA_VERSION, stateDbPath } = await jiti.import("../state/db.ts");
const { runStates } = await jiti.import("../state/schedule.ts");
const { readArchive, readLive } = await jiti.import("../state/rows.ts");

const temp = mkdtempSync(join(tmpdir(), "wayne-bot-daemon-"));
const root = join(temp, "bots");
const peers = join(temp, "peers");
const home = join(temp, "home");
process.env.WAYNE_BOTS_DIR = root;
process.env.WAYNE_BOT_PEERS_DIR = peers;
process.env.HOME = home;
delete process.env.WAYNE_INBOX_DIR;
const env = { ...process.env, WAYNE_BOTS_DIR: root, WAYNE_BOT_PEERS_DIR: peers, HOME: home };
const children = [];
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

function command(args, extraEnv = {}) {
	const child = spawn(WB, args, { env: { ...env, ...extraEnv }, stdio: ["ignore", "pipe", "pipe"] });
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stderr += chunk));
	return { child, result: once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr })) };
}

async function waitForStatus(deadline = Date.now() + 3000) {
	while (Date.now() < deadline) {
		const reply = await callDaemon(root, { cmd: "status" }, 1000);
		// The control socket answers before the first tick's lease claims settle; ready means no bot still claiming.
		if ("ok" in reply && reply.ok && reply.bots.every((bot) => bot.state !== "claiming")) return reply;
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	throw new Error("daemon did not become ready");
}

async function stop(child, signal = "SIGTERM") {
	child.kill(signal);
	const result = await Promise.race([
		once(child, "close"),
		new Promise((_, reject) => setTimeout(() => reject(new Error("daemon did not stop in 2s")), 2000)),
	]);
	return result[0];
}

/** A foreign process that holds `chatId`'s lease (the U7 holder) until it is killed. Resolves once it holds it. */
function spawnLeaseHolder(chatId) {
	const holder = spawn(process.execPath, ["--no-warnings", "--import", join(PKG, "bin", "strip-types.mjs"), "-e", `import('pi-ext-m365/lease').then(async m=>{const r=await m.claim({chatId:${JSON.stringify(chatId)},label:'foreign',pid:process.pid,sessionId:'foreign-session',cwd:${JSON.stringify(realpathSync(root))},since:new Date().toISOString()});if('owner'in r)process.exit(2);console.log('READY');setInterval(()=>{},1000)})`], { env, cwd: PKG, stdio: ["ignore", "pipe", "pipe"] });
	return new Promise((resolve, reject) => {
		let out = "";
		holder.stdout.on("data", (c) => {
			out += c;
			if (out.includes("READY")) resolve(holder);
		});
		holder.once("close", (code) => reject(new Error(`lease holder exited ${code}`)));
	});
}

try {
	const alpha = createBot("alpha", { name: "Alpha" }, root);
	const beta = createBot("beta", { name: "Beta" }, root);
	const daemon = command(["daemon", "run"]);
	children.push(daemon.child);
	await check("U4/U6/U14: daemon starts, hosts every bot, exposes leases and status/tick protocol", async () => {
		const first = await waitForStatus();
		strictEqual(first.pid, daemon.child.pid);
		strictEqual(first.root, realpathSync(root));
		ok(first.startedAt && first.build && Array.isArray(first.bots));
		deepStrictEqual(first.bots.map((bot) => bot.slug), ["alpha", "beta"]);
		deepStrictEqual(first.bots.map((bot) => bot.state), ["hosted", "hosted"]);
		ok(Array.isArray(first.configErrors));
		const owners = (await listOwners()).filter((owner) => [leaseIds(alpha).heartbeat, leaseIds(beta).heartbeat].includes(owner.chatId));
		strictEqual(owners.length, 2);
		ok(owners.every((owner) => owner.sessionId === "wayne-botd" && owner.cwd === realpathSync(root)));
		const all = await callDaemon(root, { cmd: "tick" });
		deepStrictEqual(all, { ok: true, ticked: ["alpha", "beta"], standby: [] });
		deepStrictEqual(await callDaemon(root, { cmd: "tick", slug: "alpha" }), { ok: true, ticked: ["alpha"], standby: [] });
		const unknown = await callDaemon(root, { cmd: "tick", slug: "missing" });
		strictEqual(unknown.ok, false);
		strictEqual(unknown.error, "unknown bot missing (known: alpha, beta)");
		const second = command(["daemon", "run"]);
		children.push(second.child);
		const secondResult = await Promise.race([second.result, new Promise((_, reject) => setTimeout(() => reject(new Error("second daemon hung")), 2000))]);
		strictEqual(secondResult.code, 3);
		strictEqual(secondResult.stderr, `wayne-botd already running for ${realpathSync(root)}: pid ${daemon.child.pid} since ${first.startedAt}\n`);
		const root2 = join(temp, "bots2");
		createBot("gamma", {}, root2);
		const other = spawn(WB, ["daemon", "run"], { env: { ...env, WAYNE_BOTS_DIR: root2 }, stdio: ["ignore", "pipe", "pipe"] });
		children.push(other);
		let otherReady = false;
		const otherDeadline = Date.now() + 3000;
		while (!otherReady && Date.now() < otherDeadline) {
			const reply = await callDaemon(root2, { cmd: "status" }, 1000);
			otherReady = "ok" in reply && reply.ok;
		}
		ok(otherReady, "daemon on another root did not start");
		await stop(other);
	});

	await check("U16: offline status and tick report the standard message", async () => {
		const otherRoot = join(temp, "offline");
		const before = { ...env, WAYNE_BOTS_DIR: otherRoot };
		for (const args of [["daemon", "status"], ["daemon", "status", "--json"], ["daemon", "tick"]]) {
			const child = spawn(WB, args, { env: before, stdio: ["ignore", "pipe", "pipe"] });
			let stdout = ""; child.stdout.on("data", (c) => (stdout += c));
			const [code] = await once(child, "close");
			strictEqual(code, 1);
			if (args.includes("--json")) deepStrictEqual(JSON.parse(stdout), { running: false, root: otherRoot });
			else strictEqual(stdout, `wayne-botd not running for ${otherRoot} (start: systemctl --user start wayne-botd)\n`);
		}
	});

	await check("U7/U14: standby tick names holder and takeover after holder exits", async () => {
		await stop(daemon.child);
		const holder = spawn(process.execPath, ["--no-warnings", "--import", join(PKG, "bin", "strip-types.mjs"), "-e", `import('pi-ext-m365/lease').then(async m=>{const r=await m.claim({chatId:${JSON.stringify(leaseIds(beta).heartbeat)},label:'foreign',pid:process.pid,sessionId:'foreign-session',cwd:${JSON.stringify(realpathSync(root))},since:new Date().toISOString()});if('owner'in r)process.exit(2);console.log('READY');setInterval(()=>{},1000)})`], { env, cwd: PKG, stdio: ["ignore", "pipe", "pipe"] });
		children.push(holder);
		let ready = ""; holder.stdout.on("data", (c) => { ready += c; });
		while (!ready.includes("READY")) await new Promise((resolve) => setTimeout(resolve, 20));
		const next = command(["daemon", "run"]);
		children.push(next.child);
		await waitForStatus();
		const status = await callDaemon(root, { cmd: "status" });
		const b = status.bots.find((bot) => bot.slug === "beta");
		strictEqual(b.state, "standby");
		match(b.owner, /session foreign-/);
		const blocked = await callDaemon(root, { cmd: "tick", slug: "beta" });
		strictEqual(blocked.ok, false);
		strictEqual(blocked.error, `beta is standby, held by ${b.owner}`);
		holder.kill("SIGTERM"); await once(holder, "close");
		await callDaemon(root, { cmd: "tick" });
		let now;
		for (let i = 0; i < 100; i++) {
			now = await callDaemon(root, { cmd: "status" });
			if (now.bots.find((bot) => bot.slug === "beta")?.state === "hosted") break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		strictEqual(now.bots.find((bot) => bot.slug === "beta").state, "hosted");
		await stop(next.child, "SIGTERM");
	});

	await check("U5/U9: SIGTERM drains a running shell and leaves the fire due", async () => {
		const store = storeForBot(alpha);
		const pidFile = join(temp, "sleep.pid");
		writeJobs(store, [{ name: "long", enabled: true, every: 1, action: { kind: "shell", argv: [process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},30000)`] } }]);
		const run = (await import("../inbox/cli/jobs.ts")).makeDue;
		run(store, "long");
		const lastBefore = readJobs(store)[0].last;
		const next = command(["daemon", "run"]);
		children.push(next.child);
		await waitForStatus();
		await callDaemon(root, { cmd: "tick" });
		const deadline = Date.now() + 2000;
		while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		ok(existsSync(pidFile), "long job did not start");
		const childPid = Number(readFileSync(pidFile, "utf8"));
		const started = Date.now();
		strictEqual(await stop(next.child, "SIGTERM"), 0);
		ok(Date.now() - started < 2000);
		await new Promise((resolve) => setTimeout(resolve, 100));
		let live = true; try { process.kill(childPid, 0); } catch (e) { live = e.code !== "ESRCH"; }
		strictEqual(live, false);
		deepStrictEqual(readJobs(store)[0].last, lastBefore);
		ok(!readLive(store).some((row) => row.key === "long" || row.key?.startsWith("incident:")));
		const owners = (await listOwners()).filter((owner) => owner.chatId === leaseIds(alpha).heartbeat);
		strictEqual(owners.length, 0);
		const states = runStates(store);
		strictEqual(states.get("long")?.fires, undefined);
	});

	await check("U10: a later daemon reruns the unsettled fire once", async () => {
		const store = storeForBot(alpha);
		const marker = join(temp, "once");
		writeJobs(store, [{ name: "short", enabled: true, every: 1, action: { kind: "shell", argv: [process.execPath, "-e", `require('fs').appendFileSync(${JSON.stringify(marker)},'x')`] } }]);
		const { makeDue } = await import("../inbox/cli/jobs.ts");
		makeDue(store, "short");
		const next = command(["daemon", "run"]);
		children.push(next.child);
		await waitForStatus();
		await callDaemon(root, { cmd: "tick" });
		const deadline = Date.now() + 2000;
		while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
		ok(existsSync(marker));
		let rows = [];
		for (let i = 0; i < 100; i++) {
			rows = [...readLive(store), ...readArchive(store)].filter((row) => row.key?.includes(":short:"));
			if (rows.length === 1) break;
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		await stop(next.child, "SIGINT");
		rows = [...readLive(store), ...readArchive(store)].filter((row) => row.key?.includes(":short:"));
		strictEqual(rows.length, 1, `${JSON.stringify({ live: readLive(store), archived: readArchive(store), job: readJobs(store)[0] })}`);
	});

	await check("U8: bot disable drops beta's heartbeat lease and removes beta from status.bots on next tick", async () => {
		const next = command(["daemon", "run"]);
		children.push(next.child);
		try {
			await waitForStatus();
			const before = await callDaemon(root, { cmd: "status" });
			deepStrictEqual(before.bots.map((bot) => bot.slug), ["alpha", "beta"]);
			const betaLeaseId = leaseIds(beta).heartbeat;
			ok((await listOwners()).some((owner) => owner.chatId === betaLeaseId), "beta heartbeat lease should be held initially");

			const dis = await command(["bot", "disable", "beta"]).result;
			strictEqual(dis.code, 0, dis.stderr);
			const tick = await command(["daemon", "tick"]).result;
			strictEqual(tick.code, 0, tick.stderr);

			const deadline = Date.now() + 2000;
			while ((await listOwners()).some((owner) => owner.chatId === betaLeaseId) && Date.now() < deadline) {
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			ok(!(await listOwners()).some((owner) => owner.chatId === betaLeaseId), "beta heartbeat lease still held after disable + tick");
			const after = await callDaemon(root, { cmd: "status" });
			deepStrictEqual(after.bots.map((bot) => bot.slug), ["alpha"]);

			const en = await command(["bot", "enable", "beta"]).result;
			strictEqual(en.code, 0, en.stderr);
			const retick = await command(["daemon", "tick"]).result;
			strictEqual(retick.code, 0, retick.stderr);
			const reDeadline = Date.now() + 2000;
			let reStatus;
			while (Date.now() < reDeadline) {
				reStatus = await callDaemon(root, { cmd: "status" });
				if (reStatus.bots.find((bot) => bot.slug === "beta")?.state === "hosted") break;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			strictEqual(reStatus.bots.find((bot) => bot.slug === "beta")?.state, "hosted");
		} finally {
			await stop(next.child, "SIGTERM");
		}
	});

	await check("U11: SIGINT drains a running shell job within 2s, kills its process, clears schedule_claims, and leaves no FAILED/incident row", async () => {
		const store = storeForBot(alpha);
		const pidFile = join(temp, "sigint-sleep.pid");
		writeJobs(store, [{ name: "long-sigint", enabled: true, every: 1, action: { kind: "shell", argv: [process.execPath, "-e", `require('fs').writeFileSync(${JSON.stringify(pidFile)},String(process.pid));setTimeout(()=>{},30000)`] } }]);
		makeDue(store, "long-sigint");
		const lastBefore = readJobs(store)[0].last;
		const next = command(["daemon", "run"]);
		children.push(next.child);
		try {
			await waitForStatus();
			await callDaemon(root, { cmd: "tick" });
			const deadline = Date.now() + 2000;
			while (!existsSync(pidFile) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 20));
			ok(existsSync(pidFile), "long-sigint job did not start");
			const childPid = Number(readFileSync(pidFile, "utf8"));
			const started = Date.now();
			strictEqual(await stop(next.child, "SIGINT"), 0);
			ok(Date.now() - started <= 2000, "daemon took > 2s on SIGINT");
			await new Promise((resolve) => setTimeout(resolve, 100));
			let live = true;
			try { process.kill(childPid, 0); } catch (e) { live = e.code !== "ESRCH"; }
			strictEqual(live, false, "shell job child process still alive");
			deepStrictEqual(readJobs(store)[0].last, lastBefore);
			const allRows = [...readLive(store), ...readArchive(store)];
			ok(!allRows.some((row) => row.key?.startsWith("incident:") || row.key?.includes("long-sigint") || row.subject?.includes("FAILED")), JSON.stringify(allRows));
			const db = new DatabaseSync(stateDbPath(root), { readOnly: true });
			try {
				const claims = db.prepare("SELECT * FROM schedule_claims WHERE bot_slug = ? AND job = ?").all("alpha", "long-sigint");
				strictEqual(claims.length, 0, `expected empty schedule_claims, got ${JSON.stringify(claims)}`);
			} finally {
				db.close();
			}
		} finally {
			writeJobs(store, []);
			if (next.child.exitCode === null && next.child.signalCode === null) await stop(next.child, "SIGKILL").catch(() => {});
		}
	});

	await check("U20: ringer only rings bells whose bot holds a home lease and has pending pushed work", async () => {
		const storeA = storeForBot(alpha);
		const storeB = storeForBot(beta);
		for (const s of [storeA, storeB]) {
			const ids = readLive(s).map((r) => r.id);
			if (ids.length) doneRows(s, ids, "pre-u20 cleanup");
		}
		const next = command(["daemon", "run"]);
		children.push(next.child);
		const rings = { alpha: 0, beta: 0 };
		let homeLease;
		let bellA;
		let bellB;
		try {
			await waitForStatus();
			const claimed = await claim({ chatId: leaseIds(alpha).home, label: "test home", pid: process.pid, sessionId: "t", cwd: alpha.home, since: new Date().toISOString() });
			ok("lease" in claimed, `expected home lease claim, got ${JSON.stringify(claimed)}`);
			homeLease = claimed.lease;
			bellA = await listenBell("alpha", () => { rings.alpha++; return { state: "idle-empty", delivered: [] }; }, root);
			bellB = await listenBell("beta", () => { rings.beta++; return { state: "idle-empty", delivered: [] }; }, root);

			strictEqual((await command(["daemon", "tick"]).result).code, 0);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			strictEqual(rings.alpha, 0, "alpha rung with nothing pending");

			const addBeta = await command(["--bot", "beta", "inbox", "add", "--source", "agents", "--place", "u20", "--key", "u20-beta", "--subject", "u20 beta notify", "--field", "event=stalled"]).result;
			strictEqual(addBeta.code, 0, addBeta.stderr);
			ok(addBeta.stdout.startsWith("notify "), addBeta.stdout);
			strictEqual((await command(["daemon", "tick"]).result).code, 0);
			await new Promise((resolve) => setTimeout(resolve, 1500));
			strictEqual(rings.beta, 0, "beta rung without holding its home lease");

			const addAlpha = await command(["--bot", "alpha", "inbox", "add", "--source", "agents", "--place", "u20", "--key", "u20-alpha", "--subject", "u20 alpha notify", "--field", "event=stalled"]).result;
			strictEqual(addAlpha.code, 0, addAlpha.stderr);
			ok(addAlpha.stdout.startsWith("notify "), addAlpha.stdout);
			strictEqual((await command(["daemon", "tick"]).result).code, 0);
			const deadline = Date.now() + 1500;
			while (rings.alpha < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
			ok(rings.alpha >= 1, `expected rings.alpha >= 1, got ${rings.alpha}`);
		} finally {
			bellA?.close();
			bellB?.close();
			homeLease?.close();
			await stop(next.child, "SIGTERM");
			for (const s of [storeA, storeB]) {
				const ids = readLive(s).map((r) => r.id);
				if (ids.length) doneRows(s, ids, "post-u20 cleanup");
			}
		}
	});

	await check("U22: hot restart with a bound home delivers inbox, board-wake, and turn once without rebinding within 3s", async () => {
		const storeA = storeForBot(alpha);
		const liveIds = readLive(storeA).map((r) => r.id);
		if (liveIds.length) doneRows(storeA, liveIds, "pre-u22 cleanup");
		writeJobs(storeA, []);

		const first = command(["daemon", "run"]);
		children.push(first.child);
		const harness = spawn(
			process.execPath,
			["--no-warnings", "--import", join(PKG, "bin", "strip-types.mjs"), join(PKG, "tests", "helpers", "daemon-home-harness.mjs"), alpha.home],
			{ env, cwd: PKG, stdio: ["ignore", "pipe", "pipe"] },
		);
		children.push(harness);
		let harnessErr = "";
		const events = [];
		let lineBuf = "";
		harness.stderr.on("data", (c) => { harnessErr += c; });
		harness.stdout.on("data", (c) => {
			lineBuf += c;
			for (;;) {
				const nl = lineBuf.indexOf("\n");
				if (nl === -1) break;
				const line = lineBuf.slice(0, nl).trim();
				lineBuf = lineBuf.slice(nl + 1);
				if (line) events.push(JSON.parse(line));
			}
		});

		let second;
		try {
			await waitForStatus();
			const bindDeadline = Date.now() + 5000;
			while (!events.some((e) => e.event === "bound") && Date.now() < bindDeadline) {
				if (harness.exitCode !== null) throw new Error(`harness exited early (${harness.exitCode}): ${harnessErr}`);
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			ok(events.some((e) => e.event === "bound"), `harness did not bind: ${harnessErr}`);
			const homeId = leaseIds(alpha).home;
			const homeBefore = (await listOwners()).find((o) => o.chatId === homeId);
			strictEqual(homeBefore?.pid, harness.pid, "harness must hold alpha home lease");

			const sigtermAt = Date.now();
			await stop(first.child, "SIGTERM");

			const addRes = await command(["--bot", "alpha", "inbox", "add", "--source", "agents", "--place", "u22", "--key", "u22-notify", "--subject", "u22 inbox card", "--field", "event=stalled"]).result;
			strictEqual(addRes.code, 0, addRes.stderr);
			const cardRes = await command(["--bot", "alpha", "board", "create", "u22 card", "--owner", "alpha", "--author", "beta"]).result;
			strictEqual(cardRes.code, 0, cardRes.stderr);
			writeJobs(storeA, [{ name: "u22turn", enabled: true, every: 60, action: { kind: "turn", text: "hello" } }]);
			makeDue(storeA, "u22turn");

			second = command(["daemon", "run"]);
			const msgDeadline = Date.now() + 5000;
			children.push(second.child);
			const hbIds = [leaseIds(alpha).heartbeat, leaseIds(beta).heartbeat];
			let takeoverMs;
			const hbDeadline = Date.now() + 3000;
			while (Date.now() < hbDeadline) {
				const held = (await listOwners()).filter((o) => hbIds.includes(o.chatId) && o.pid === second.child.pid);
				if (held.length === 2) {
					takeoverMs = Date.now() - sigtermAt;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 20));
			}
			ok(takeoverMs !== undefined && takeoverMs <= 3000, `heartbeat takeover exceeded 3000 ms (elapsed ${Date.now() - sigtermAt} ms)`);
			console.log(`U22 SIGTERM->both heartbeat leases held: ${takeoverMs} ms`);

			let deliveredWithinWindow = false;
			while (Date.now() <= msgDeadline) {
				const types = events.filter((e) => e.customType).map((e) => e.customType);
				if (types.includes("inbox") && types.includes("board-wake") && types.includes("wayne-bot-turn")) {
					deliveredWithinWindow = true;
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			ok(deliveredWithinWindow, `messages did not all arrive within 5 s of second daemon start: ${JSON.stringify(events)}`);
			const msgs = events.filter((e) => e.customType);
			strictEqual(msgs.filter((m) => m.customType === "inbox").length, 1, JSON.stringify(msgs));
			strictEqual(msgs.filter((m) => m.customType === "board-wake").length, 1, JSON.stringify(msgs));
			strictEqual(msgs.filter((m) => m.customType === "wayne-bot-turn").length, 1, JSON.stringify(msgs));
			strictEqual(events.filter((e) => e.event === "bound").length, 1, "harness re-bound unexpectedly");
			const homeAfter = (await listOwners()).find((o) => o.chatId === homeId);
			strictEqual(homeAfter?.pid, harness.pid);
			strictEqual(homeAfter?.since, homeBefore.since);
		} finally {
			writeJobs(storeA, []);
			await stop(harness, "SIGTERM").catch(() => {});
			if (second && second.child.exitCode === null && second.child.signalCode === null) await stop(second.child, "SIGTERM").catch(() => {});
			if (first.child.exitCode === null && first.child.signalCode === null) await stop(first.child, "SIGTERM").catch(() => {});
			const ids = readLive(storeA).map((r) => r.id);
			if (ids.length) doneRows(storeA, ids, "post-u22 cleanup");
		}
	});

	await check("U25: wb bot ls preserves column layout and shows daemon host lease", async () => {
		const next = command(["daemon", "run"]);
		children.push(next.child);
		try {
			await waitForStatus();
			const ls = await command(["bot", "ls"]).result;
			strictEqual(ls.code, 0, ls.stderr);
			const lines = ls.stdout.trim().split("\n");
			strictEqual(lines[0], "slug  name  enabled  inbox  host  home  incidents");
			const alphaLine = lines.find((line) => line.startsWith("alpha "));
			ok(alphaLine, `missing alpha line in:\n${ls.stdout}`);
			const cols = alphaLine.split(/  +/);
			strictEqual(cols.length, 7, `expected 7 columns, got ${JSON.stringify(cols)}`);
			strictEqual(cols[0], "alpha");
			strictEqual(cols[1], "Alpha");
			strictEqual(cols[2], "enabled");
			strictEqual(cols[3], alpha.inbox);
			ok(cols[4].startsWith("host "), cols[4]);
			ok(cols[4].includes(`pid ${next.child.pid}, session wayne-bo, ${realpathSync(root)}`), cols[4]);
			ok(cols[5].startsWith("home "), cols[5]);
			ok(cols[6].startsWith("incidents "), cols[6]);
		} finally {
			await stop(next.child, "SIGTERM");
		}
	});

	await check("U29: schema and PRAGMA user_version 4 stay identical before and after a daemon run with job, rows, and wake", async () => {
		const storeA = storeForBot(alpha);
		readJobs(storeA);
		const snap = () => {
			const db = new DatabaseSync(stateDbPath(root), { readOnly: true });
			try {
				const schema = db.prepare("SELECT type, name, tbl_name, sql FROM sqlite_master ORDER BY name").all().map((r) => ({ ...r }));
				const version = Number(db.prepare("PRAGMA user_version").get().user_version);
				return { schema, version };
			} finally {
				db.close();
			}
		};
		const before = snap();
		strictEqual(before.version, SCHEMA_VERSION);

		const marker = join(temp, "u29-done");
		writeJobs(storeA, [{ name: "u29job", enabled: true, every: 1, action: { kind: "shell", argv: [process.execPath, "-e", `console.log('u29-out');require('fs').writeFileSync(${JSON.stringify(marker)},'1')`] } }]);
		makeDue(storeA, "u29job");
		const next = command(["daemon", "run"]);
		children.push(next.child);
		let u29CardId;
		try {
			await waitForStatus();
			await callDaemon(root, { cmd: "tick" });
			const deadline = Date.now() + 3000;
			while (Date.now() < deadline) {
				if (existsSync(marker) && readJobs(storeA)[0]?.last?.status === "ok") break;
				await new Promise((resolve) => setTimeout(resolve, 25));
			}
			strictEqual(readJobs(storeA)[0]?.last?.status, "ok");
			const cardRes = await command(["--bot", "alpha", "board", "create", "u29 wake card", "--owner", "alpha", "--author", "beta"]).result;
			strictEqual(cardRes.code, 0, cardRes.stderr);
			const cardMatch = /^created #(\d+)\b/m.exec(cardRes.stdout);
			ok(cardMatch, `expected created #<id> in:\n${cardRes.stdout}`);
			u29CardId = Number(cardMatch[1]);
			ok(readLive(storeA).some((row) => row.key?.startsWith("schedule:u29job:")), "expected u29job row");
		} finally {
			await stop(next.child, "SIGTERM");
			writeJobs(storeA, []);
		}

		const after = snap();
		strictEqual(after.version, SCHEMA_VERSION);
		deepStrictEqual(after.schema, before.schema);
		const wakeDb = new DatabaseSync(stateDbPath(root), { readOnly: true });
		try {
			const wakeCount = Number(wakeDb.prepare("SELECT COUNT(*) AS n FROM board_wakes WHERE card_id = ? AND target_bot = 'alpha'").get(u29CardId).n);
			strictEqual(wakeCount, 1, `expected 1 board_wakes row for card #${u29CardId}`);
		} finally {
			wakeDb.close();
		}
	});

	await check("F2: a standby bot's bound home is still rung", async () => {
		const storeB = storeForBot(beta);
		const preIds = readLive(storeB).map((r) => r.id);
		if (preIds.length) doneRows(storeB, preIds, "pre-f2 cleanup");
		const holder = await spawnLeaseHolder(leaseIds(beta).heartbeat);
		children.push(holder);
		const next = command(["daemon", "run"]);
		children.push(next.child);
		let homeLease;
		let bellB;
		let rings = 0;
		try {
			const ready = await waitForStatus();
			strictEqual(ready.bots.find((bot) => bot.slug === "beta")?.state, "standby");
			// Stand-in home: this process holds beta's home lease and listens on its bell, so the only ring can come from the daemon.
			// (A child HomeBinding would not discriminate: its own inbox watcher flushes an inbox row without any ring.)
			const claimed = await claim({ chatId: leaseIds(beta).home, label: "f2 home", pid: process.pid, sessionId: "f2", cwd: beta.home, since: new Date().toISOString() });
			ok("lease" in claimed, `expected home lease claim, got ${JSON.stringify(claimed)}`);
			homeLease = claimed.lease;
			bellB = await listenBell("beta", () => { rings++; return { state: "idle-empty", delivered: [] }; }, root);

			const add = await command(["--bot", "beta", "inbox", "add", "--source", "agents", "--place", "f2", "--key", "f2-beta", "--subject", "f2 beta notify", "--field", "event=stalled"]).result;
			strictEqual(add.code, 0, add.stderr);
			ok(add.stdout.startsWith("notify "), add.stdout);
			strictEqual((await command(["daemon", "tick"]).result).code, 0);
			const deadline = Date.now() + 3000;
			while (rings < 1 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 25));
			ok(rings >= 1, `standby beta's bound home was not rung (rings ${rings})`);
		} finally {
			bellB?.close();
			homeLease?.close();
			await stop(next.child, "SIGTERM").catch(() => {});
			holder.kill("SIGTERM");
			await once(holder, "close").catch(() => {});
			const ids = readLive(storeB).map((r) => r.id);
			if (ids.length) doneRows(storeB, ids, "post-f2 cleanup");
		}
	});

	await check("F4/F3: daemon status text lists config errors; a claim that cannot finish is the bot's error", async () => {
		const root3 = join(temp, "bots3");
		const gamma = createBot("gamma", { name: "Gamma" }, root3);
		mkdirSync(join(root3, "broken"), { recursive: true });
		writeFileSync(join(root3, "broken", "bot.yaml"), "id: [1]\nname: Broken\n");
		// A process that holds gamma's watch name and never answers makes claim() wait out its ask timeout and throw.
		const holdName = `\0pi-teams-watch:${process.getuid()}:${createHash("sha1").update(leaseIds(gamma).heartbeat).digest("hex")}`;
		const silent = net.createServer(() => {});
		await new Promise((resolve, reject) => {
			silent.once("error", reject);
			silent.listen(holdName, resolve);
		});
		const env3 = { WAYNE_BOTS_DIR: root3 };
		const next = command(["daemon", "run"], env3);
		children.push(next.child);
		try {
			let gammaStatus;
			const deadline = Date.now() + 6000;
			while (Date.now() < deadline) {
				const reply = await callDaemon(root3, { cmd: "status" });
				gammaStatus = "ok" in reply && reply.ok ? reply.bots.find((bot) => bot.slug === "gamma") : undefined;
				if (gammaStatus?.error) break;
				await new Promise((resolve) => setTimeout(resolve, 50));
			}
			strictEqual(gammaStatus?.state, "claiming");
			match(gammaStatus?.error ?? "", /did not answer within 2000 ms/);
			const text = await command(["daemon", "status"], env3).result;
			strictEqual(text.code, 0, text.stderr);
			match(text.stdout, /^config error: .*broken/m);
			match(text.stdout, /^gamma\s+claiming ⚠ lease: /m);
		} finally {
			await stop(next.child, "SIGTERM");
			silent.close();
		}
	});
} finally {
	for (const child of children) if (child.exitCode === null && child.signalCode === null) { child.kill("SIGKILL"); }
	rmSync(temp, { recursive: true, force: true });
}
console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed ? 1 : 0);
