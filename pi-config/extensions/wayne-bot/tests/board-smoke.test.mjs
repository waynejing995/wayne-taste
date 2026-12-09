/**
 * U22 (`local: true`): the two-bot board path through real omp — live `omp --mode rpc` sessions as alfred,
 * `bin/board` as trace-dev, no model (the temp HOME has no provider credentials).
 *
 * Frame observation (this test's mandated first step, recorded): the injected `board-wake` custom message
 * reaches the rpc client on `message_start` and `message_end` frames whose `message.role === "custom"` and
 * `message.customType === "board-wake"`; one messageId per wake message, so collecting `message_end` frames
 * sees each message exactly once. No other frame shape carries it. The turn each wake triggers cannot run
 * ("No internet connection", no provider in the temp HOME); its frames — assistant messages with
 * `stopReason: "error"`, `turn_end`, `agent_end` — are ignored here. The test disables auto-retry at startup
 * (`set_auto_retry`, a rpc client frame): with retries on, omp keeps the session non-idle in a backoff loop
 * and a wake queued as `queued (busy)` would not drain within the test window.
 *
 * Two-phase acknowledgement (D13): rows are marked delivered only on the drain after the session branch
 * holds the `board-wake` message, so this test polls `bin/board show` until `pending wakes: none` before
 * asserting settled state or stopping a session (stopping before the ack causes the next new session to
 * re-send the wake). Each triggered turn fails on a ~45 s offline DNS timeout before the next idle drain
 * runs, so the settle bound is 150 s.
 *
 * Skipped (exit 0) when omp is not on PATH; the tmp HOME/bots/agent dirs keep the run off the live ~/.wayne,
 * ~/.omp and the pi install, and `update.auto: false` (config overlay) keeps the binary untouched.
 *
 *   unshare -rn node tests/board-smoke.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));

const ompOk = spawnSync("omp", ["--version"], { encoding: "utf8" });
if (ompOk.error || ompOk.status !== 0) {
	console.log(`SKIP  board-smoke needs a working omp on PATH: ${ompOk.error ?? ompOk.stderr}`);
	process.exit(0);
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-smoke-"));
const home = join(tmp, "home");
const bots = join(tmp, "bots");
const sessions = join(tmp, "sessions");
const agentDir = join(tmp, "omp-agent");
for (const d of [home, bots, sessions, agentDir]) mkdirSync(d, { recursive: true });

const configOverlay = join(tmp, "config.yml");
writeFileSync(configOverlay, "update.auto: false\n");

const env = { ...process.env };
for (const key of Object.keys(env)) if (/^(OMP|PI)_/.test(key)) delete env[key];
Object.assign(env, {
	HOME: home,
	XDG_DATA_HOME: join(tmp, "xdg-data"),
	XDG_STATE_HOME: join(tmp, "xdg-state"),
	XDG_CACHE_HOME: join(tmp, "xdg-cache"),
	PI_CODING_AGENT_DIR: agentDir,
	WAYNE_BOTS_DIR: bots,
	// The bound home session publishes its peer record here, not over the live /tmp/wayne-bot-peers/<slug>.json.
	WAYNE_BOT_PEERS_DIR: join(tmp, "peers"),
	// The daemon broker outlives the rpc child by this grace (default 3s) and keeps writing
	// into the tmp HOME, racing the teardown rmSync; 0 shuts it down as soon as we disconnect.
	OMP_DAEMON_IDLE_GRACE_MS: "0",
});
delete env.WAYNE_BOT;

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

function botNew(args) {
	const r = spawnSync(join(PKG, "bin", "bot"), args, { encoding: "utf8", env });
	strictEqual(r.status, 0, `bin/bot ${args.join(" ")}: ${r.stderr}`);
}

function board(args) {
	const r = spawnSync(join(PKG, "bin", "board"), args, { encoding: "utf8", env });
	strictEqual(r.status, 0, `bin/board ${args.join(" ")}: ${r.stderr}`);
	return r.stdout.trimEnd();
}

/** Every board-wake message a run emitted — one entry per message (`message_end` carries the complete message). */
const wakeMessagesOf = (run) => run.frames.filter((f) => f.type === "message_end" && f.message?.customType === "board-wake").map((f) => f.message);

const runs = [];

/** One live omp as alfred, in the bot folder, collecting every rpc frame from its stdout. */
function startAlfred() {
	const child = spawn(
		"omp",
		["--mode", "rpc", "--no-extensions", "--config", configOverlay, "-e", join(PKG, "index.ts"), "--cwd", join(bots, "alfred"), "--session-dir", sessions],
		{ stdio: ["pipe", "pipe", "pipe"], env },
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
 * E1/E2's settle step: poll `bin/board show <id>` until it reports `pending wakes: none` (150 s bound).
 * Two-phase ack (D13) marks a wake row only on the drain after the session branch holds its message, and
 * in this offline environment each triggered turn fails on a ~45 s DNS timeout before that drain runs;
 * the E contract's "waits ... for the session to settle" step, sized for a live provider, needs that
 * slack here. The poll tolerates a `show` that loses an open race with omp's short drain transactions;
 * only the final reading is returned.
 */
async function settle(cardId) {
	const deadline = Date.now() + 150_000;
	let settled = "";
	while (Date.now() < deadline) {
		const r = spawnSync(join(PKG, "bin", "board"), ["show", cardId, "--author", "alfred"], { encoding: "utf8", env });
		if (r.status === 0) {
			settled = r.stdout.trimEnd();
			if (settled.includes("pending wakes: none")) break;
		}
		await sleep(2000);
	}
	return settled;
}

try {
	botNew(["new", "alfred"]);
	botNew(["new", "trace-dev"]);

	await check("E1 shape: trace-dev's create and @alfred comment wake alfred's live session exactly once each", async () => {
		const run = await startSession();
		try {
			const create = board(["create", "Fix CI flake", "--owner", "alfred", "--author", "trace-dev"]);
			ok(/^created #1\nwake alfred: (delivered|queued \(busy\))$/.test(create), `unexpected create output:\n${create}`);
			const comment = board(["comment", "1", "--author", "trace-dev", "--", "@alfred can you take this?"]);
			ok(/^comment #1 on #1\nwake alfred: .+$/.test(comment), `unexpected comment output:\n${comment}`);

			// Event 1 drains at the doorbell ring; event 2 — queued busy behind the turn the first wake
			// triggered — drains when that turn fails and the session goes idle again (auto-retry is off).
			await waitForFrame(run, () => {
				const ids = new Set(wakeMessagesOf(run).flatMap((m) => m.details.eventIds));
				return ids.has(1) && ids.has(2);
			});
			const wakeIds = wakeMessagesOf(run).flatMap((m) => m.details.eventIds);
			deepStrictEqual([...wakeIds].sort((a, b) => a - b), [1, 2], `board-wake event ids: ${JSON.stringify(wakeMessagesOf(run).map((m) => m.details))}`);
			strictEqual(new Set(wakeIds).size, wakeIds.length, "an event id was delivered twice");

			// E1's settle step: wait for the session's marks (two-phase ack lands them on the next idle drain).
			const settled = await settle("1");
			ok(settled.includes("owner: alfred"), settled);
			ok(settled.includes("@alfred can you take this?"), settled);
			ok(settled.includes("pending wakes: none"), `alfred's session did not settle within 150 s:\n${settled}`);
		} finally {
			await stopSession(run);
		}
	});

	await check("E2 shape: an offline create queues (offline) and wakes exactly once on the next bind", async () => {
		const create = board(["create", "Rotate token", "--owner", "alfred", "--author", "trace-dev"]);
		ok(/^created #2\nwake alfred: queued \(offline\)$/.test(create), `unexpected offline create output:\n${create}`);

		const first = await startSession();
		try {
			await waitForFrame(first, (f) => wakeMessagesOf(first).length > 0, 60_000);
			const wakes = wakeMessagesOf(first);
			strictEqual(wakes.length, 1, `expected exactly one board-wake, got ${JSON.stringify(wakes.map((m) => m.details))}`);
			deepStrictEqual(wakes[0].details.eventIds, [3]);
			// Two-phase ack (D13): the row is marked on the drain after the session holds the message, so wait
			// for `show 2` to report none before stopping — a stop before the ack would make the next (new)
			// session correctly re-send the wake, failing the "no board-wake on the start after" step.
			await settle("2");
		} finally {
			await stopSession(first);
		}

		const second = await startSession();
		try {
			await sleep(20_000);
			strictEqual(wakeMessagesOf(second).length, 0, `no board-wake on the start after: ${JSON.stringify(wakeMessagesOf(second).map((m) => m.details))}`);
		} finally {
			await stopSession(second);
		}
	});

	await check("added coverage: an offline comment queues (offline) and wakes exactly once on the next bind", async () => {
		const comment = board(["comment", "2", "--author", "trace-dev", "--", "@alfred rotating now"]);
		ok(/^comment #2 on #2\nwake alfred: queued \(offline\)$/.test(comment), `unexpected offline comment output:\n${comment}`);

		const first = await startSession();
		try {
			await waitForFrame(first, (f) => wakeMessagesOf(first).length > 0, 60_000);
			const wakes = wakeMessagesOf(first);
			strictEqual(wakes.length, 1, `expected exactly one board-wake, got ${JSON.stringify(wakes.map((m) => m.details))}`);
			deepStrictEqual(wakes[0].details.eventIds, [4]);
			await settle("2"); // two-phase ack: let the session mark the row before it stops
		} finally {
			await stopSession(first);
		}

		const second = await startSession();
		try {
			await sleep(20_000);
			strictEqual(wakeMessagesOf(second).length, 0, `no board-wake on the start after: ${JSON.stringify(wakeMessagesOf(second).map((m) => m.details))}`);
		} finally {
			await stopSession(second);
		}
	});

	await check("exactly once end to end: every board event woke alfred exactly once across all sessions; nothing pending", async () => {
		const everyWake = runs.flatMap((run) => wakeMessagesOf(run)).flatMap((m) => m.details.eventIds);
		deepStrictEqual(everyWake.sort((a, b) => a - b), [1, 2, 3, 4], `all board-wake event ids: ${JSON.stringify(everyWake)}`);
		const show1 = board(["show", "1", "--author", "alfred"]);
		const show2 = board(["show", "2", "--author", "alfred"]);
		ok(show1.includes("pending wakes: none"), show1);
		ok(show2.includes("pending wakes: none"), show2);
	});
} finally {
	// Retries cover ENOTEMPTY/EBUSY: omp's daemon broker may still be flushing its shutdown
	// into the tmp HOME right after the child exits (OMP_DAEMON_IDLE_GRACE_MS=0 makes it brief).
	try {
		rmSync(tmp, { recursive: true, force: true, maxRetries: 40, retryDelay: 250 });
	} catch (e) {
		// Fail loud, but leave the tmp dir for inspection and say where it is.
		failed++;
		console.log(`FAIL teardown: could not remove ${tmp}: ${e.message}`);
	}
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
