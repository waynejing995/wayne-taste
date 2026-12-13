/**
 * U30 (I7): fast-check command property over daemon→session push delivery. A real daemon
 * (in-process `startDaemon`, restarted by the stop+start command) hosts two bots on a fresh root per
 * run; two fresh child processes per run hold the bots' real HomeBindings
 * (tests/helpers/daemon-home-prop.mjs), driven over stdin. Commands: daemon tick, daemon
 * stop+start, bind/unbind either home, busy/idle/compacting, add a pushed row / board wake / due
 * turn job, agent_end. After every command and at the end of each run:
 *   (1) every row, wake and turn created for bot X is delivered to X's home at least once
 *       (deliver_within is kept large, so a waiting fire never expires inside a run),
 *   (2) never delivered to the other bot's home,
 *   (3) within one binding no row id and no wake id is sent twice,
 *   (4) at most one process holds each bot's heartbeat lease at every step (listOwners).
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/daemon-delivery.prop.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { createJiti } from "./host.mjs";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createBot, leaseIds } = await jiti.import("../bots/registry.ts");
const { storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { recordAgentRow } = await jiti.import("../inbox/cli/agents.ts");
const { writeJobs, makeDue } = await jiti.import("../inbox/cli/jobs.ts");
const { createCard, openBoard } = await jiti.import("../state/board.ts");
const { openState } = await jiti.import("../state/db.ts");
const { readLive } = await jiti.import("../state/rows.ts");
const { PUSHED } = await jiti.import("../inbox/delivery.ts");
const { ringBell } = await jiti.import("../board/bell.ts");
const { startDaemon } = await jiti.import("../daemon/run.ts");
const { listOwners } = await jiti.import("pi-ext-m365/lease");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-push-prop-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;
delete process.env.WAYNE_INBOX_DIR;
delete process.env.WAYNE_BOTS_DIR;
delete process.env.WAYNE_BOT_PEERS_DIR;

const BOTS = ["a", "b"];
const OTHER = { a: "b", b: "a" };
const SEED = 20261213;
const NUM_RUNS = Number(process.env.PROP_RUNS ?? 200);
const HARNESS = join(PKG, "tests", "helpers", "daemon-home-prop.mjs");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const stubJudge = async () => ({ verdict: "SKIP", summary: "stub" });

/** One child process holding one bot's HomeBinding for a single fast-check run. */
class Home {
	constructor(bot, root, peers) {
		this.bot = bot;
		this.child = spawn(
			process.execPath,
			["--no-warnings", "--import", join(PKG, "bin", "strip-types.mjs"), HARNESS, join(root, bot)],
			{
				cwd: PKG,
				env: { ...process.env, WAYNE_BOTS_DIR: root, WAYNE_BOT_PEERS_DIR: peers },
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		this.child.stderr.on("data", (chunk) => (this.stderrText += chunk));
		let buf = "";
		this.child.stdout.on("data", (chunk) => {
			buf += chunk;
			for (;;) {
				const nl = buf.indexOf("\n");
				if (nl === -1) break;
				const line = buf.slice(0, nl).trim();
				buf = buf.slice(nl + 1);
				if (line) this.onEvent(JSON.parse(line));
			}
		});
		this.child.stdout.on("close", () => {
			if (this.waiters.length) this.waiters.shift().reject(new Error(`home ${bot} exited: ${this.stderrText.slice(-2000)}`));
		});
		this.gen = 0;
		this.genRows = new Set();
		this.genWakes = new Set();
		this.boundSlug = undefined;
		this.sentRows = new Set();
		this.sentWakes = new Set();
		this.sentTurns = new Set();
		this.messages = [];
		this.scanAt = 0;
		this.waiters = [];
		this.violations = [];
		this.errors = [];
		this.stderrText = "";
	}

	onEvent(ev) {
		if (ev.event === "binding") {
			this.gen++;
			this.genRows = new Set();
			this.genWakes = new Set();
			return;
		}
		if (ev.customType !== undefined) {
			this.onMessage(ev);
			return;
		}
		if (ev.event === "error") {
			this.errors.push(ev.message);
			const waiter = this.waiters.shift();
			if (waiter) waiter.reject(new Error(`home ${this.bot} error: ${ev.message}`));
			return;
		}
		if (ev.event === "bound") this.boundSlug = ev.res?.bound?.slug;
		if (ev.event === "unbound") this.boundSlug = undefined;
		const waiter = this.waiters[0];
		if (!waiter) return;
		if (waiter.want !== ev.event) {
			this.waiters.shift();
			waiter.reject(new Error(`home ${this.bot} answered ${ev.event}, expected ${waiter.want}; stderr: ${this.stderrText.slice(-2000)}`));
			return;
		}
		this.waiters.shift();
		waiter.resolve(ev);
	}

	onMessage(ev) {
		if (ev.customType === "inbox") {
			for (const raw of ev.details?.ids ?? []) {
				const id = Number(raw);
				if (this.genRows.has(id)) this.violations.push(`home ${this.bot} gen ${this.gen} sent row ${id} twice`);
				this.genRows.add(id);
				this.sentRows.add(id);
			}
		} else if (ev.customType === "board-wake") {
			for (const id of ev.details?.wakeIds ?? []) {
				if (this.genWakes.has(id)) this.violations.push(`home ${this.bot} gen ${this.gen} sent wake ${id} twice`);
				this.genWakes.add(id);
				this.sentWakes.add(id);
			}
		} else if (ev.customType === "wayne-bot-turn") {
			this.sentTurns.add(String(ev.details?.marker));
		}
		this.messages.push(ev);
	}

	send(cmd, want) {
		return new Promise((resolve, reject) => {
			const timer = setTimeout(
				() => reject(new Error(`home ${this.bot} did not answer ${JSON.stringify(cmd)} within 10s; stderr: ${this.stderrText.slice(-2000)}`)),
				10_000,
			);
			this.waiters.push({
				want,
				resolve: (ev) => {
					clearTimeout(timer);
					resolve(ev);
				},
				reject: (e) => {
					clearTimeout(timer);
					reject(e);
				},
			});
			this.child.stdin.write(`${JSON.stringify(cmd)}\n`);
		});
	}

	async stop() {
		if (this.child.exitCode === null && this.child.signalCode === null) {
			const closed = new Promise((resolve) => this.child.once("close", resolve));
			this.child.kill("SIGTERM");
			await Promise.race([
				closed,
				sleep(2000).then(() => {
					if (this.child.exitCode === null && this.child.signalCode === null) this.child.kill("SIGKILL");
				}),
			]);
		}
	}
}

function newRun(seq) {
	const root = join(tmp, `run-${seq}`);
	const peers = join(tmp, `peers-${seq}`);
	mkdirSync(root, { recursive: true });
	mkdirSync(peers, { recursive: true });
	const profiles = {};
	const stores = {};
	for (const bot of BOTS) {
		profiles[bot] = createBot(bot, { name: bot.toUpperCase() }, root);
		stores[bot] = storeForBot(profiles[bot]);
	}
	return {
		seq,
		root,
		peers,
		stores,
		homes: Object.fromEntries(BOTS.map((bot) => [bot, new Home(bot, root, peers)])),
		leaseIds: Object.fromEntries(BOTS.map((bot) => [bot, leaseIds(profiles[bot])])),
		daemon: undefined,
		knownRows: Object.fromEntries(BOTS.map((bot) => [bot, new Set()])),
		wakeTarget: new Map(),
		tokens: Object.fromEntries(BOTS.map((bot) => [bot, new Set()])),
		jobNames: Object.fromEntries(BOTS.map((bot) => [bot, new Set()])),
		jobs: Object.fromEntries(BOTS.map((bot) => [bot, []])),
		counts: Object.fromEntries(BOTS.map((bot) => [bot, { row: 0, card: 0, job: 0 }])),
	};
}

async function waitHosted(run, ms = 4000) {
	const deadline = Date.now() + ms;
	for (;;) {
		const status = run.daemon.status();
		if (BOTS.every((bot) => status.bots.some((b) => b.slug === bot && b.state === "hosted"))) return;
		if (Date.now() > deadline) throw new Error(`daemon did not host both bots: ${JSON.stringify(status.bots)}`);
		await sleep(25);
	}
}

function addRow(run, bot) {
	const n = ++run.counts[bot].row;
	const subject = `${bot}-row-${n}`;
	const out = recordAgentRow(run.stores[bot], {
		source: "agents",
		place: `prop-${bot}`,
		key: `agents:${bot}:prop:${run.seq}:${n}`,
		subject,
		fields: ["event=stalled"],
		note: "",
	});
	const made = /^notify (\d+)/.exec(out);
	ok(made, `row op did not record a notify row: ${out}`);
	run.tokens[bot].add(subject);
}

async function addWake(run, bot) {
	const n = ++run.counts[bot].card;
	const title = `card-${bot}-${n}`;
	const db = openBoard({ root: run.root, busyTimeoutMs: 5000, create: true });
	try {
		createCard(db, new Set(BOTS), "human", { title, owner: bot });
	} finally {
		db.close();
	}
	run.tokens[bot].add(title);
	// Ring the target's bell the way `wb board` does after committing the wake row.
	try {
		await ringBell(bot, run.root);
	} catch {}
}

function addTurn(run, bot) {
	const n = ++run.counts[bot].job;
	const name = `${bot}-t${n}`;
	run.jobNames[bot].add(name);
	run.tokens[bot].add(name);
	run.tokens[bot].add(`turn-${bot}-${n}`);
	run.jobs[bot].push({ name, enabled: true, every: 60, deliver_within: 600, action: { kind: "turn", text: `turn-${bot}-${n}` } });
	writeJobs(run.stores[bot], run.jobs[bot]);
	makeDue(run.stores[bot], name);
}

async function applyOp(run, op) {
	switch (op.t) {
		case "tick":
			run.daemon.tick();
			return;
		case "restart": {
			await run.daemon.stop("SIGTERM");
			run.daemon = await startDaemon({ root: run.root, judge: stubJudge, log: () => {} });
			return;
		}
		case "bind":
			await run.homes[op.bot].send({ cmd: "bind" }, "bound");
			return;
		case "unbind":
			await run.homes[op.bot].send({ cmd: "unbind" }, "unbound");
			return;
		case "busy":
			await run.homes[op.bot].send({ cmd: "flags", idle: false }, "flags");
			return;
		case "idle":
			await run.homes[op.bot].send({ cmd: "flags", idle: true }, "flags");
			return;
		case "compact":
			await run.homes[op.bot].send({ cmd: "flags", compacting: op.on }, "flags");
			return;
		case "row":
			addRow(run, op.bot);
			return;
		case "wake":
			await addWake(run, op.bot);
			return;
		case "turn":
			addTurn(run, op.bot);
			return;
		case "agentEnd":
			await run.homes[op.bot].send({ cmd: "agentEnd" }, "agentEnd");
			return;
		default:
			throw new Error(`unknown op ${JSON.stringify(op)}`);
	}
}

/** The delivery laws that must hold after every command, against the state so far. */
async function checkpoint(run, label) {
	const owners = await listOwners();
	for (const bot of BOTS) {
		const held = owners.filter((o) => o.chatId === run.leaseIds[bot].heartbeat);
		ok(held.length <= 1, `${label}: ${held.length} processes hold ${bot}'s heartbeat lease: ${JSON.stringify(held)}`);
		for (const row of readLive(run.stores[bot])) {
			if (PUSHED.has(row.action)) {
				run.knownRows[bot].add(Number(row.id));
				run.tokens[bot].add(row.subject);
			}
		}
	}
	const db = openState(run.root, { write: false, busyTimeoutMs: 2000 });
	if (db) {
		try {
			for (const w of db.prepare("SELECT id, target_bot FROM board_wakes").all()) run.wakeTarget.set(Number(w.id), String(w.target_bot));
		} finally {
			db.close();
		}
	}
	for (const bot of BOTS) {
		const home = run.homes[bot];
		for (const id of home.sentRows) ok(run.knownRows[bot].has(id), `${label}: home ${bot} sent row ${id} that was never a live row of ${bot}`);
		for (const id of home.sentWakes) strictEqual(run.wakeTarget.get(id), bot, `${label}: home ${bot} sent wake ${id} targeted at ${run.wakeTarget.get(id)}`);
		for (const marker of home.sentTurns) ok(run.jobNames[bot].has(marker.split(":")[0]), `${label}: home ${bot} sent turn ${marker} for a job it was not given`);
		deepStrictEqual(home.violations, [], `${label}: home ${bot} repeated a delivery within one binding`);
		deepStrictEqual(home.errors, [], `${label}: home ${bot} errored`);
	}
	scanTokens(run, label);
}

/** No home ever carries the other bot's subjects, job names, turn texts or card titles. */
function scanTokens(run, label) {
	for (const bot of BOTS) {
		const home = run.homes[bot];
		const banned = run.tokens[OTHER[bot]];
		if (banned.size === 0) continue;
		while (home.scanAt < home.messages.length) {
			const m = home.messages[home.scanAt++];
			const text = `${m.content ?? ""}\n${JSON.stringify(m.details ?? {})}`;
			for (const token of banned) ok(!text.includes(token), `${label}: home ${bot} message carries ${OTHER[bot]}'s token '${token}': ${JSON.stringify(m).slice(0, 300)}`);
		}
	}
}

function wakeRows(run, bot) {
	const db = openState(run.root, { write: false, busyTimeoutMs: 2000 });
	if (!db) return [];
	try {
		return db.prepare("SELECT id FROM board_wakes WHERE target_bot = ?").all(bot).map((r) => Number(r.id));
	} finally {
		db.close();
	}
}

function deliveredSoFar(run) {
	for (const bot of BOTS) {
		const home = run.homes[bot];
		for (const row of readLive(run.stores[bot])) {
			if (PUSHED.has(row.action) && !home.sentRows.has(Number(row.id))) return false;
		}
		if (wakeRows(run, bot).some((id) => !home.sentWakes.has(id))) return false;
		for (const name of run.jobNames[bot]) {
			if (![...home.sentTurns].some((marker) => marker.startsWith(`${name}:`))) return false;
		}
	}
	return true;
}

/** Bring both homes bound and idle, tick the daemon, and wait until every created item was delivered. */
async function drain(run) {
	for (const bot of BOTS) {
		if (!run.homes[bot].boundSlug) await run.homes[bot].send({ cmd: "bind" }, "bound");
		await run.homes[bot].send({ cmd: "flags", idle: true, compacting: false }, "flags");
	}
	await waitHosted(run);
	const deadline = Date.now() + 8000;
	let nextTick = 0;
	while (!deliveredSoFar(run)) {
		if (Date.now() > deadline) {
			const missing = [];
			for (const bot of BOTS) {
				const home = run.homes[bot];
				for (const row of readLive(run.stores[bot])) if (PUSHED.has(row.action) && !home.sentRows.has(Number(row.id))) missing.push(`${bot} row ${row.id} ${row.subject}`);
				for (const id of wakeRows(run, bot)) if (!home.sentWakes.has(id)) missing.push(`${bot} wake ${id}`);
				for (const name of run.jobNames[bot]) if (![...home.sentTurns].some((m) => m.startsWith(`${name}:`))) missing.push(`${bot} turn ${name} (sent: ${[...home.sentTurns].join(", ")})`);
			}
			throw new Error(`drain did not deliver everything within 8s: ${missing.join("; ") || "(none found?)"}`);
		}
		if (Date.now() >= nextTick) {
			run.daemon.tick();
			nextTick = Date.now() + 500;
		}
		await sleep(25);
	}
}

function assertDelivered(run) {
	for (const bot of BOTS) {
		const home = run.homes[bot];
		for (const row of readLive(run.stores[bot])) {
			if (!PUSHED.has(row.action)) continue;
			ok(home.sentRows.has(Number(row.id)), `row ${row.id} (${row.subject}) was never delivered to ${bot}`);
		}
		for (const id of wakeRows(run, bot)) ok(home.sentWakes.has(id), `wake ${id} was never delivered to ${bot}`);
		for (const name of run.jobNames[bot]) {
			ok([...home.sentTurns].some((marker) => marker.startsWith(`${name}:`)), `turn ${name} was never delivered to ${bot}`);
		}
	}
}

async function teardownRun(run) {
	await Promise.allSettled(BOTS.map((bot) => run.homes[bot].stop()));
	try {
		await run.daemon?.stop("SIGTERM");
	} catch {}
	rmSync(run.root, { recursive: true, force: true });
	rmSync(run.peers, { recursive: true, force: true });
}

try {
	const opArb = fc.oneof(
		fc.record({ t: fc.constant("tick") }),
		fc.record({ t: fc.constant("restart") }),
		fc.record({ t: fc.constant("bind"), bot: fc.constantFrom(...BOTS) }),
		fc.record({ t: fc.constant("unbind"), bot: fc.constantFrom(...BOTS) }),
		fc.record({ t: fc.constant("busy"), bot: fc.constantFrom(...BOTS) }),
		fc.record({ t: fc.constant("idle"), bot: fc.constantFrom(...BOTS) }),
		fc.record({ t: fc.constant("compact"), bot: fc.constantFrom(...BOTS), on: fc.boolean() }),
		fc.record({ t: fc.constant("row"), bot: fc.constantFrom(...BOTS) }),
		fc.record({ t: fc.constant("wake"), bot: fc.constantFrom(...BOTS) }),
		fc.record({ t: fc.constant("turn"), bot: fc.constantFrom(...BOTS) }),
		fc.record({ t: fc.constant("agentEnd"), bot: fc.constantFrom(...BOTS) }),
	);
	let seq = 0;
	const startedAt = Date.now();
	try {
		await fc.assert(
			fc.asyncProperty(fc.array(opArb, { minLength: 1, maxLength: 12 }), async (ops) => {
				const run = newRun(seq++);
				try {
					run.daemon = await startDaemon({ root: run.root, judge: stubJudge, log: () => {} });
					await waitHosted(run);
					for (const op of ops) {
						await applyOp(run, op);
						await checkpoint(run, `run ${run.seq} after ${op.t}(${op.bot ?? ""})`);
					}
					await drain(run);
					await checkpoint(run, `run ${run.seq} after drain`);
					assertDelivered(run);
				} finally {
					await teardownRun(run);
				}
			}),
			{ numRuns: NUM_RUNS, seed: SEED },
		);
	} catch (e) {
		console.error(`fast-check failed; seed ${SEED}, run ${seq}`);
		throw e;
	}
	console.log(`push prop: ${NUM_RUNS} runs green in ${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
