/**
 * U1, U2, U3, U4, U29: Heartbeat arming, switch survival (fast-check), stop/re-entrancy/error
 * containment, fs.watch dir-change tick, non-blocking BotHost.tick, and zero mail/outlook fetch.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { createJiti, PI } from "./host.mjs";

const req = createRequire(import.meta.url);

const WAYNE_BOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

const { Heartbeat, TICK_MS } = await jiti.import("../bots/heartbeat.ts");
const { createHost } = await jiti.import("../bots/host.ts");
const { createBot } = await jiti.import("../bots/registry.ts");
const { storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { makeDue, parseStamp, writeJobs } = await jiti.import("../inbox/cli/jobs.ts");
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

function timerDeps(overrides = {}, timers = new Map()) {
	let nextId = 1;
	let wall = 1_700_000_000_000;
	let mono = 10_000;
	return {
		bots: () => [],
		claim: async () => ({ close: () => {} }),
		host: (bot) => ({ bot, tick: () => {}, close: () => {} }),
		now: () => ({ wall: (wall += 15_000), mono: (mono += 15_000) }),
		status: () => {},
		setInterval(fn, ms) {
			const handle = { id: nextId++, fn, ms };
			timers.set(handle.id, handle);
			return handle;
		},
		clearInterval(handle) {
			if (handle && typeof handle === "object") timers.delete(handle.id);
		},
		...overrides,
	};
}
const makeDeps = timerDeps;

await check("U1: start arms once with 15s interval and ticks immediately", () => {
	const timers = new Map();
	let ticks = 0;
	const hb = new Heartbeat(timerDeps({ status: () => { ticks++; } }, timers));
	hb.start();
	strictEqual(timers.size, 1);
	strictEqual([...timers.values()][0].ms, TICK_MS);
	strictEqual(TICK_MS, 15_000);
	strictEqual(ticks, 1);
	hb.start();
	strictEqual(timers.size, 1);
	strictEqual(ticks, 1);
	hb.stop();
	strictEqual(timers.size, 0);
});

await check("U2: Invariant 4 — one live timer through start/tick/stop sequences", () => {
	fc.assert(
		fc.property(
			fc.array(fc.constantFrom("start", "tick", "stop"), { minLength: 5, maxLength: 60 }),
			(ops) => {
				const timers = new Map();
				let armed = false;
				let ticks = 0;
				const hb = new Heartbeat(timerDeps({ status: (line) => { if (line !== undefined) ticks++; } }, timers));
				for (const op of ops) {
					if (op === "start") {
						const before = ticks;
						hb.start();
						strictEqual(ticks, before + (armed ? 0 : 1));
						armed = true;
					} else if (op === "tick") {
						const before = ticks;
						hb.tick("timer");
						strictEqual(ticks, before + 1);
					} else {
						hb.stop();
						armed = false;
					}
					strictEqual(timers.size, armed ? 1 : 0);
				}
				hb.stop();
				strictEqual(timers.size, 0);
			},
		),
		{ numRuns: 100 },
	);
});

await check("U3: stop clears timer, closes leases/watchers; re-entrant tick dropped; throwing host isolated", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-u3-"));
	const origErr = console.error;
	const errs = [];
	console.error = (...args) => errs.push(args.map(String).join(" "));
	try {
		const botsDir = join(tmp, "bots");
		const b1 = createBot("alpha", { name: "Alpha" }, botsDir);
		const b2 = createBot("beta", { name: "Beta" }, botsDir);
		const timers = new Map();
		const closedLeases = [];
		const ticked = [];
		let reentered = false;

		let hb;
		hb = new Heartbeat(
			makeDeps({
				bots: () => [b1, b2],
				claim: async (id) => ({ close: () => closedLeases.push(id) }),
				host: (bot) => ({
					bot,
					tick() {
						ticked.push(bot.slug);
						if (!reentered) {
							reentered = true;
							hb.tick("timer"); // must be dropped by re-entrancy guard
						}
						if (bot.slug === "alpha") throw new Error("boom-alpha");
					},
					close() {},
				}),
			}),
		);

		hb.start();
		await new Promise((r) => setTimeout(r, 30)); // let async claim resolve and mount both hosts
		ticked.length = 0;
		reentered = false;

		hb.tick("timer");
		// Both alpha and beta ran once (not twice from re-entrant tick), even though alpha threw
		deepStrictEqual(ticked, ["alpha", "beta"]);
		ok(errs.some((e) => e.includes("boom-alpha")), errs.join("\n"));

		hb.stop();
		strictEqual(timers.size, 0);
		strictEqual(closedLeases.length, 2);
	} finally {
		console.error = origErr;
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U4: fs.watch dir-change ticks within debounce and BotHost.tick does not await a 5s job", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-u4-"));
	try {
		const botsDir = join(tmp, "bots");
		const bot = createBot("alpha", { name: "Alpha" }, botsDir);
		const store = storeForBot(bot);
		const pidFile = join(tmp, "sleeper.pid");
		writeJobs(store, [
			{
				name: "sleeper",
				enabled: true,
				every: 1,
				action: {
					kind: "shell",
					argv: ["node", "-e", `require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));setTimeout(() => console.log('woke'), 5000)`],
				},
			},
		]);
		patchRunState(store, "sleeper", () => ({ next_fire: "2099-01-01 00:00" }));

		const host = createHost(bot, {});
		// Part A: direct BotHost.tick with a due 5s job returns in < 10 ms
		const dueAt = parseStamp("2099-01-01 00:00");
		const t0 = performance.now();
		host.tick(dueAt, undefined);
		const elapsed = performance.now() - t0;
		ok(elapsed < 10, `BotHost.tick took ${elapsed.toFixed(2)} ms (>= 10 ms)`);
		const pidDeadline = Date.now() + 2000;
		while (!existsSync(pidFile) && Date.now() < pidDeadline) await new Promise((r) => setTimeout(r, 20));
		ok(existsSync(pidFile), "sleeper child actually started");
		const childPid = Number(readFileSync(pidFile, "utf8"));
		host.close();
		try {
			process.kill(childPid, "SIGKILL");
		} catch {}
		await new Promise((r) => setTimeout(r, 50));
		// Wait briefly for runDue's spawn to settle or let test finish; let's reset next_fire far in future for Part B
		writeJobs(store, [
			{
				name: "quick",
				enabled: true,
				every: 1,
				action: { kind: "shell", argv: ["echo", "fast-trigger"] },
			},
		]);
		patchRunState(store, "quick", () => ({ next_fire: "2099-01-01 00:00" }));

		// Part B: Heartbeat watches bot.inbox and triggers a dir-change tick on makeDue within ~1s debounce (never 15s)
		const reasons = [];
		const hb = new Heartbeat(
			makeDeps({
				bots: () => [bot],
				claim: async () => ({ close: () => {} }),
				host: (b) => ({
					bot: b,
					tick() {},
					close() {},
				}),
			}),
		);
		const origTick = hb.tick.bind(hb);
		hb.tick = (reason) => {
			reasons.push({ reason, at: Date.now() });
			origTick(reason);
		};

		hb.start();
		await new Promise((r) => setTimeout(r, 50)); // mount host and attach fs.watch
		const before = Date.now();
		makeDue(store, "quick");

		const deadline = Date.now() + 2500;
		while (!reasons.some((r) => r.reason === "dir-change") && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 50));
		}
		const hit = reasons.find((r) => r.reason === "dir-change");
		ok(hit, `expected dir-change tick, got ${JSON.stringify(reasons)}`);
		ok(hit.at - before < 2500, `dir-change took ${hit.at - before}ms`);
		hb.stop();
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U29: BotHost ignores top-level outlook: section (zero fetch calls) and index.ts graph omits outlook/mailbox.ts", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-u29-"));
	const origFetch = globalThis.fetch;
	const fetchCalls = [];
	globalThis.fetch = async (url) => {
		fetchCalls.push(String(url));
		throw new Error(`unexpected fetch: ${url}`);
	};
	try {
		const botsDir = join(tmp, "bots");
		const bot = createBot("mailcheck", { name: "MailCheck" }, botsDir);
		const store = storeForBot(bot);
		writeFileSync(
			store.file("rules.yaml"),
			[
				"outlook:",
				"  Inbox:",
				"    - when: {}",
				"      action: notify",
				"      tag: mail",
				"schedule: []",
				"",
			].join("\n"),
		);

		const host = createHost(bot, {});
		host.tick(new Date(), undefined);
		await new Promise((r) => setTimeout(r, 80));
		host.close();
		deepStrictEqual(fetchCalls, []);

		// Static + transitive module graph walk from index.ts must not contain outlook/mailbox.ts
		const m365Pkg = JSON.parse(readFileSync(resolve(WAYNE_BOT, "..", "m365", "package.json"), "utf8"));
		const visited = new Set();
		const queue = [resolve(WAYNE_BOT, "index.ts")];
		while (queue.length > 0) {
			const file = queue.pop();
			if (visited.has(file)) continue;
			visited.add(file);
			const src = readFileSync(file, "utf8");
			for (const m of src.matchAll(/(?:from|import\s*\()\s*["']([^"']+)["']/g)) {
				const spec = m[1];
				let target;
				if (spec.startsWith(".")) {
					target = resolve(dirname(file), spec);
				} else if (spec.startsWith("pi-ext-m365")) {
					const sub = spec === "pi-ext-m365" ? "." : `./${spec.slice("pi-ext-m365/".length)}`;
					const rel = m365Pkg.exports[sub];
					if (rel) target = resolve(WAYNE_BOT, "..", "m365", rel);
				}
				if (target && !visited.has(target)) queue.push(target);
			}
		}
		const loaded = [...visited].map((p) => p.replace(/\\/g, "/"));
		ok(!loaded.some((p) => p.includes("outlook/mailbox.ts")), `found outlook/mailbox.ts in ${loaded.join("\n")}`);
		ok(!Object.keys(req.cache ?? {}).some((p) => p.includes("outlook/mailbox")), "require.cache must not contain outlook/mailbox");
	} finally {
		globalThis.fetch = origFetch;
		rmSync(tmp, { recursive: true, force: true });
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
