/**
 * U27–U29: the remote board path end to end, in separate processes, under `unshare -rn`.
 *
 * U27: a temp coordinator HOME/bots root holds a real `alfred` bot; the test process owns alfred's
 * doorbell (`listenBell` + `drainWakes` with a recording send that also feeds the in-memory branch),
 * while `bin/bridge serve` and `bin/remote-board` run as separate children. A remote ask commits the
 * comment with author `<token host>:<label>`, rings the doorbell, and the recorded board-wake send
 * holds the question; the branch-holding ack drain then marks the row delivered with no second send.
 * The bridge log shows the request and no captured output contains the token.
 *
 * U28: no bell. A remote ask with `--title` creates the card and queues the wake offline; the pending
 * row drains exactly once — one send, then a no-send ack drain once the branch holds it.
 *
 * U29 (live omp, the E1 shape; prints a SKIP line only when `omp --version` fails): alfred's real
 * `omp --mode rpc` home session started exactly as tests/board-smoke.test.mjs starts it (temp
 * HOME/agent dirs, env scrub, `update.auto: false`, auto-retry off). The remote ask through the bridge
 * produces exactly one `board-wake` `message_end` frame containing the question, and the card settles
 * to `pending wakes: none` within 150 s (each triggered turn fails on an offline DNS timeout before
 * the next idle drain runs).
 *
 *   unshare -rn node tests/bridge-smoke.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

// Inside `unshare -rn` the loopback interface starts DOWN: binding works but connects fail.
if (!networkInterfaces().lo) execFileSync("ip", ["link", "set", "lo", "up"]);

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));

const ompOk = spawnSync("omp", ["--version"], { encoding: "utf8" });
const ompMissing = Boolean(ompOk.error || ompOk.status !== 0);

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-bridge-smoke-"));
const home = join(tmp, "home"); // coordinator HOME (bridge, board, token store)
const bots = join(tmp, "bots"); // WAYNE_BOTS_DIR: bot profiles + wayne-bot.sqlite + token hashes
const remoteHome = join(tmp, "remote-home"); // the remote host's HOME (remote-board, token file)
const sessions = join(tmp, "sessions");
const agentDir = join(tmp, "omp-agent");
for (const d of [home, bots, remoteHome, sessions, agentDir]) mkdirSync(d, { recursive: true });

const configOverlay = join(tmp, "config.yml");
writeFileSync(configOverlay, "update.auto: false\n");

/** Environment hygiene: drop everything that could steer a child's author, label, URL, or port. */
const STRIP = [
	"WAYNE_BOT",
	"WAYNE_BRIDGE_PORT",
	"WAYNE_BRIDGE_URL",
	"WAYNE_BRIDGE_TOKEN_FILE",
	"WAYNE_BRIDGE_TIMEOUT_MS",
	"WAYNE_BRIDGE_FROM",
	"WAYNE_AGENT_WATCH",
	"PI_SESSION_ID",
	"TERN_PANE",
	"TMUX_PANE",
	"HERDR_PANE_ID",
];

/** The coordinator side: bin/bot, bin/board, bin/bridge all read this board and token store. */
function coordEnv(extra = {}) {
	const env = { ...process.env };
	for (const k of STRIP) delete env[k];
	return { ...env, HOME: home, WAYNE_BOTS_DIR: bots, ...extra };
}

/** The remote host side: a different HOME, no WAYNE_BOTS_DIR, only the bridge settings set per call. */
function remoteEnv(extra = {}) {
	const env = { ...process.env };
	for (const k of STRIP) delete env[k];
	delete env.WAYNE_BOTS_DIR;
	return { ...env, HOME: remoteHome, ...extra };
}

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function pollFor(cond, ms) {
	const deadline = Date.now() + ms;
	while (Date.now() < deadline) {
		if (cond()) return true;
		await sleep(200);
	}
	return cond();
}

function collect(child) {
	let stdout = "";
	let stderr = "";
	child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
	child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
	return {
		stdout: () => stdout,
		stderr: () => stderr,
		done: new Promise((resolve, reject) => {
			child.on("error", reject);
			child.on("close", (code) => resolve({ code, stdout, stderr }));
		}),
	};
}

function runSync(bin, args, extraEnv = {}) {
	return spawnSync(bin, args, { encoding: "utf8", env: coordEnv(extraEnv) });
}

function boardRun(args) {
	return runSync(join(PKG, "bin", "board"), args);
}

/** A serve child that either prints the listening line or exits; `listening` holds the port. */
function spawnServe(args) {
	const child = spawn(join(PKG, "bin", "bridge"), args, { env: coordEnv() });
	const c = collect(child);
	const listening = new Promise((resolve, reject) => {
		child.stdout.on("data", () => {
			const m = /bridge listening on 127\.0\.0\.1:(\d+)/.exec(c.stdout());
			if (m) resolve(Number(m[1]));
		});
		child.on("error", reject);
		child.on("close", () => reject(new Error(`serve exited before listening\nstdout: ${c.stdout()}\nstderr: ${c.stderr()}`)));
	});
	return { child, listening, done: c.done, stdout: c.stdout, stderr: c.stderr };
}

// ---- live omp helpers (copied from tests/board-smoke.test.mjs) ----

/** The alfred home session's env: temp HOME/agent dirs, scrubbed OMP_/PI_ overrides, grace 0. */
const ompEnv = (() => {
	const env = { ...process.env };
	for (const key of Object.keys(env)) if (/^(OMP|PI)_/.test(key)) delete env[key];
	for (const k of STRIP) delete env[k];
	Object.assign(env, {
		HOME: home,
		XDG_DATA_HOME: join(tmp, "xdg-data"),
		XDG_STATE_HOME: join(tmp, "xdg-state"),
		XDG_CACHE_HOME: join(tmp, "xdg-cache"),
		PI_CODING_AGENT_DIR: agentDir,
		WAYNE_BOTS_DIR: bots,
		// The bound home session publishes its peer record here, not over the live /tmp/wayne-bot-peers/alfred.json.
		WAYNE_BOT_PEERS_DIR: join(tmp, "peers"),
		// The daemon broker outlives the rpc child by this grace (default 3s) and keeps writing
		// into the tmp HOME, racing the teardown rmSync; 0 shuts it down as soon as we disconnect.
		OMP_DAEMON_IDLE_GRACE_MS: "0",
	});
	delete env.WAYNE_BOT;
	return env;
})();

/** Every board-wake message a run emitted — one entry per message (`message_end` carries the complete message). */
const wakeMessagesOf = (run) => run.frames.filter((f) => f.type === "message_end" && f.message?.customType === "board-wake").map((f) => f.message);

const runs = [];

/** One live omp as alfred, in the bot folder, collecting every rpc frame from its stdout. */
function startAlfred() {
	const child = spawn(
		"omp",
		["--mode", "rpc", "--no-extensions", "--config", configOverlay, "-e", join(PKG, "index.ts"), "--cwd", join(bots, "alfred"), "--session-dir", sessions],
		{ stdio: ["pipe", "pipe", "pipe"], env: ompEnv },
	);
	const run = { child, frames: [], stderr: "", buf: "", waiters: new Set() };
	const failWaiters = (why) => {
		for (const w of run.waiters) w.reject(new Error(why));
		run.waiters.clear();
	};
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (d) => {
		run.buf += d;
		let nl;
		while ((nl = run.buf.indexOf("\n")) !== -1) {
			const line = run.buf.slice(0, nl);
			run.buf = run.buf.slice(nl + 1);
			if (!line.trim()) continue;
			let frame;
			try {
				frame = JSON.parse(line);
			} catch (e) {
				failWaiters(`omp rpc emitted an unparseable frame: ${e.message}: ${line.slice(0, 400)}`);
				return;
			}
			run.frames.push(frame);
			for (const w of [...run.waiters]) {
				if (run.frames.some(w.pred)) {
					run.waiters.delete(w);
					w.settle();
				}
			}
		}
	});
	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (d) => (run.stderr += d));
	child.on("error", (e) => failWaiters(`failed to spawn omp: ${e.message}`));
	child.on("close", (code, signal) => {
		if (run.buf.trim()) failWaiters(`omp rpc emitted a partial trailing frame (no newline): ${run.buf.slice(0, 400)}`);
		if (run.waiters.size > 0) failWaiters(`omp rpc exited ${signal ?? "with code " + code} before the awaited frame; stderr=${run.stderr.slice(0, 2000)}`);
	});
	runs.push(run);
	return run;
}

/** Resolve on the first frame matching `pred` (event-driven; no polling). */
function waitForFrame(run, pred, ms = 150_000) {
	return new Promise((resolve, reject) => {
		if (run.frames.some(pred)) return resolve(run.frames.find(pred));
		const timer = setTimeout(() => {
			run.waiters.delete(w);
			reject(new Error(`timed out after ${ms}ms; frame types so far: ${run.frames.map((f) => f.type).join(",")}; stderr=${run.stderr.slice(0, 2000)}`));
		}, ms);
		const w = {
			pred,
			settle: () => {
				clearTimeout(timer);
				run.waiters.delete(w);
				resolve(run.frames.find(pred));
			},
			reject: (e) => {
				clearTimeout(timer);
				run.waiters.delete(w);
				reject(e);
			},
		};
		run.waiters.add(w);
	});
}

const send = (run, obj) => run.child.stdin.write(`${JSON.stringify(obj)}\n`);

/** Boot one session to interactive readiness: ready frame, auto-retry off, commands list. */
async function startSession() {
	const run = startAlfred();
	await waitForFrame(run, (f) => f.type === "ready");
	send(run, { id: "no-retry", type: "set_auto_retry", enabled: false });
	await waitForFrame(run, (f) => f.id === "no-retry" && f.success === true, 30_000);
	await waitForFrame(run, (f) => f.type === "available_commands_update");
	return run;
}

/** Close stdin (normal shutdown) and wait for the process to be fully gone — SIGKILL after 10 s. */
async function stopSession(run) {
	run.child.stdin.end();
	await new Promise((resolve) => {
		if (run.child.exitCode !== null || run.child.signalCode !== null) return resolve();
		const killTimer = setTimeout(() => run.child.kill("SIGKILL"), 10_000);
		run.child.once("close", () => {
			clearTimeout(killTimer);
			resolve();
		});
	});
}

/**
 * U29's settle step: poll `bin/board show <id>` until it reports `pending wakes: none` (150 s bound).
 * Two-phase ack (D13) marks the wake row only on the drain after the session branch holds the
 * `board-wake` message, and each triggered turn fails on a ~45 s offline DNS timeout before the next
 * idle drain runs. The poll tolerates a `show` that loses an open race with omp's drain transactions.
 */
async function settle(cardId) {
	const deadline = Date.now() + 150_000;
	let settled = "";
	while (Date.now() < deadline) {
		const r = spawnSync(join(PKG, "bin", "board"), ["show", cardId, "--author", "alfred"], { encoding: "utf8", env: coordEnv() });
		if (r.status === 0) {
			settled = r.stdout.trimEnd();
			if (settled.includes("pending wakes: none")) break;
		}
		await sleep(2000);
	}
	return settled;
}

// ---- board modules, loaded the way pi loads them ----

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openBoard, pendingWakes } = await jiti.import("../state/board.ts");
const { drainWakes, wakeIdsInBranch } = await jiti.import("../board/wake.ts");
const { listenBell } = await jiti.import("../board/bell.ts");

const closeServer = (server) => new Promise((resolve) => server.close(() => resolve()));

let db;
let serveHandle;
let port;
let token;

try {
	for (const slug of ["alfred", "trace-dev"]) {
		const r = runSync(join(PKG, "bin", "bot"), ["new", slug]);
		strictEqual(r.status, 0, `bin/bot new ${slug}: ${r.stderr}`);
	}

	const tokenFile = join(remoteHome, ".config", "wayne-bot", "bridge-token");
	const issue = runSync(join(PKG, "bin", "bridge"), ["token", "issue", "trace-srdc", "--out", tokenFile]);
	strictEqual(issue.status, 0, `bin/bridge token issue: ${issue.stderr}`);
	token = readFileSync(tokenFile, "utf8").trim();

	serveHandle = spawnServe(["serve", "--port", "0"]);
	port = await serveHandle.listening;

	await check("U27: a remote ask through the bridge reaches the doorbell in a separate process", async () => {
		const created = boardRun(["create", "retry cap", "--author", "trace-dev"]);
		strictEqual(created.status, 0, created.stderr);
		strictEqual(created.stdout.trimEnd(), "created #1", `unexpected create output:\n${created.stdout}`);
		db = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
		if (!db) throw new Error("openBoard(create: false) returned undefined after bin/board create");

		let server;
		try {
			const sends = [];
			const branch = [];
			const sent = new Set();
			const recordSend = (message, options) => {
				sends.push({ message, options });
				branch.push(message);
			};
			server = await listenBell("alfred", () => drainWakes(db, "alfred", recordSend, sent, () => wakeIdsInBranch(branch)), bots);

			const client = spawn(
				join(PKG, "bin", "remote-board"),
				["ask", "--from", "trace-srdc:fix-demo", "--card", "1", "--", "@alfred need decision"],
				{ env: remoteEnv({ WAYNE_BRIDGE_URL: `http://127.0.0.1:${port}`, TERN_PANE: "p-77", PI_SESSION_ID: "0123456789ab" }) },
			);
			const c = collect(client);
			const done = await c.done;
			strictEqual(done.code, 0, `remote-board exited ${done.code}\nstdout: ${done.stdout}\nstderr: ${done.stderr}`);
			ok(/^comment #1 on #1\nwake alfred: delivered$/.test(done.stdout.trimEnd()), `unexpected remote-board stdout:\n${done.stdout}`);
			strictEqual(done.stderr, "");
			ok(!done.stdout.includes(token) && !done.stderr.includes(token), "remote-board output leaks the token");

			const show = boardRun(["show", "1"]);
			strictEqual(show.status, 0, show.stderr);
			ok(show.stdout.includes("trace-srdc:fix-demo"), `comment author missing from show:\n${show.stdout}`);
			ok(show.stdout.includes("[reply-to host=trace-srdc mux=tern pane=p-77 session=0123456789ab]"), `reply-to line missing from show:\n${show.stdout}`);

			strictEqual(sends.length, 1, `expected exactly one recorded board-wake send, got ${JSON.stringify(sends.map((s) => s.message.details))}`);
			strictEqual(sends[0].message.customType, "board-wake");
			strictEqual(sends[0].options.triggerTurn, true);
			ok(sends[0].message.content.includes("need decision"), `wake message misses the question:\n${sends[0].message.content}`);

			// Two-phase ack: the branch now holds the message, so the next drain marks the row delivered without a second send.
			const second = drainWakes(db, "alfred", recordSend, sent, () => wakeIdsInBranch(branch));
			deepStrictEqual(second, { state: "idle-empty", delivered: [] });
			strictEqual(sends.length, 1, "the ack drain must not send again");
			strictEqual(pendingWakes(db, "alfred").length, 0, "the wake row must be marked delivered");
		} finally {
			if (server) await closeServer(server);
		}

		ok(
			await pollFor(() => /trace-srdc POST \/v1\/ask 200 \d+ms/.test(serveHandle.stdout()), 10_000),
			`bridge stdout has no 'trace-srdc POST /v1/ask 200' line:\n${serveHandle.stdout()}`,
		);
		ok(!serveHandle.stdout().includes(token), "bridge stdout leaks the token");
		ok(!serveHandle.stderr().includes(token), "bridge stderr leaks the token");
	});

	await check("U28: with no bell, a remote --title ask queues offline and drains exactly once", async () => {
		const client = spawn(
				join(PKG, "bin", "remote-board"),
				["ask", "--from", "trace-srdc:fix-demo", "--title", "deploy blocker", "--", "need approval"],
				{ env: remoteEnv({ WAYNE_BRIDGE_URL: `http://127.0.0.1:${port}` }) },
		);
		const c = collect(client);
		const done = await c.done;
		strictEqual(done.code, 0, `remote-board exited ${done.code}\nstdout: ${done.stdout}\nstderr: ${done.stderr}`);
		ok(/^created #2\ncomment #2 on #2\nwake alfred: queued \(offline\)$/.test(done.stdout.trimEnd()), `unexpected remote-board stdout:\n${done.stdout}`);

		const pending = pendingWakes(db, "alfred");
		strictEqual(pending.length, 1, `expected one pending wake, got ${JSON.stringify(pending)}`);
		const wakeId = pending[0].wakeId;

		const sends = [];
		const branch = [];
		const sent = new Set();
		const recordSend = (message, options) => {
			sends.push({ message, options });
			branch.push(message);
		};
		const first = drainWakes(db, "alfred", recordSend, sent, () => wakeIdsInBranch(branch));
		strictEqual(sends.length, 1, "the first drain must send exactly once");
		deepStrictEqual(first, { state: "delivered", delivered: [pending[0].eventId] });
		deepStrictEqual(sends[0].message.details.wakeIds, [wakeId], "the send must carry the queued wake id");
		ok(sends[0].message.content.includes("need approval"), `wake message misses the question:\n${sends[0].message.content}`);

		const second = drainWakes(db, "alfred", recordSend, sent, () => wakeIdsInBranch(branch));
		deepStrictEqual(second, { state: "idle-empty", delivered: [] });
		strictEqual(sends.length, 1, "the second drain must not send again");
		strictEqual(pendingWakes(db, "alfred").length, 0, "the wake row must be marked delivered");
	});

	if (ompMissing) {
		console.log(`SKIP U29: board-smoke shape needs a working omp on PATH: ${ompOk.error ?? ompOk.stderr}`);
	} else {
		await check("U29: a remote ask through the bridge wakes a live omp alfred home exactly once", async () => {
			const run = await startSession();
			try {
				const client = spawn(
					join(PKG, "bin", "remote-board"),
					["ask", "--from", "trace-srdc:live-check", "--title", "live bridge check", "--", "need decision"],
					{ env: remoteEnv({ WAYNE_BRIDGE_URL: `http://127.0.0.1:${port}` }) },
				);
				const c = collect(client);
				const done = await c.done;
				strictEqual(done.code, 0, `remote-board exited ${done.code}\nstdout: ${done.stdout}\nstderr: ${done.stderr}`);
				ok(/^created #\d+\ncomment #\d+ on #\d+\nwake alfred: \S/.test(done.stdout.trimEnd()), `unexpected remote-board stdout:\n${done.stdout}`);
				const cardId = /^created #(\d+)/.exec(done.stdout.trimEnd())?.[1];

				await waitForFrame(run, (f) => f.type === "message_end" && f.message?.customType === "board-wake");
				const wakes = wakeMessagesOf(run);
				strictEqual(wakes.length, 1, `expected exactly one board-wake, got ${JSON.stringify(wakes.map((m) => m.details))}`);
				ok(wakes[0].content.includes("need decision"), `wake message misses the question:\n${wakes[0].content}`);

				const settled = await settle(cardId);
				ok(settled.includes("pending wakes: none"), `alfred's session did not settle within 150 s:\n${settled}`);
			} finally {
				await stopSession(run);
			}
		});
	}
} finally {
	for (const run of runs) await stopSession(run);
	if (serveHandle && serveHandle.child.exitCode === null && serveHandle.child.signalCode === null) {
		serveHandle.child.kill("SIGTERM");
		await new Promise((resolve) => {
			const killTimer = setTimeout(() => serveHandle.child.kill("SIGKILL"), 10_000);
			serveHandle.child.once("close", () => {
				clearTimeout(killTimer);
				resolve();
			});
		});
	}
	db?.close();
	// Retries cover ENOTEMPTY/EBUSY: omp's daemon broker may still be flushing its shutdown
	// into the tmp HOME right after the child exits (OMP_DAEMON_IDLE_GRACE_MS=0 makes it brief).
	try {
		rmSync(tmp, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
	} catch (e) {
		failed++;
		console.log(`FAIL teardown: could not remove ${tmp}: ${e.message}`);
	}
}

process.exit(failed === 0 ? 0 : 1);
