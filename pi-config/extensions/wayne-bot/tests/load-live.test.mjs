/**
 * (`local: true`) wayne-bot loads under real omp — live `omp --mode rpc`, no model call.
 *
 * The bug this guards against (f26b4cd): `bots/cli.ts` ran an "am I the entry file" check at module
 * evaluation (`fs.existsSync(process.argv[1]) && fs.realpathSync(...) === self`). Inside omp,
 * `process.argv[1]` is the bun virtual path `/$bunfs/root/omp-linux-x64`, where realpathSync
 * throws ENOENT at lstat — so loading the extension failed (`Failed to load extension`), and
 * `/bot` never registered. Library modules must not self-detect at evaluation time.
 *
 * Skipped (exit 0) when omp is not on PATH; the tmp HOME/bots/inbox dirs keep the run off the
 * live ~/.wayne and ~/.omp, and `update.auto: false` (config overlay) keeps the binary untouched.
 */
import { ok } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createJiti, PI } from "./host.mjs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));

// The lease table is one abstract-socket namespace per network namespace. Run in a fresh one so the
// wayne-inbox-schedule: check sees only this test's omp, never another session's heartbeat on the host.
if (!process.env.WAYNE_LOAD_LIVE_NS) {
	const self = spawnSync("unshare", ["-rn", process.execPath, fileURLToPath(import.meta.url)], {
		stdio: "inherit",
		env: { ...process.env, WAYNE_LOAD_LIVE_NS: "1" },
	});
	if (self.error) throw self.error;
	process.exit(self.status ?? 1);
}
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

const ompOk = spawnSync("omp", ["--version"], { encoding: "utf8" });
if (ompOk.error || ompOk.status !== 0) {
	console.log(`SKIP  load-live needs a working omp on PATH: ${ompOk.error ?? ompOk.stderr}`);
	process.exit(0);
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-load-live-"));
const home = join(tmp, "home");
const bots = join(tmp, "bots");
const inbox = join(tmp, "inbox");
const sessions = join(tmp, "sessions");
const cwd = join(bots, "live");
const agentDir = join(tmp, "omp-agent");
for (const d of [home, bots, inbox, sessions, agentDir]) mkdirSync(d, { recursive: true });

// The bot whose folder the rpc session starts in: its home lease must be held by the omp process.
process.env.WAYNE_BOTS_DIR = bots;
const { createBot, leaseIds } = await jiti.import(join(PKG, "bots", "registry.ts"));
const { listOwners } = await jiti.import("pi-ext-m365/lease");
const liveBot = createBot("live", { name: "Live" }, bots);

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
	WAYNE_INBOX_DIR: inbox,
	// The daemon broker outlives the rpc child by this grace (default 3s) and keeps writing
	// into the tmp HOME, racing the teardown rmSync; 0 shuts it down as soon as we disconnect.
	OMP_DAEMON_IDLE_GRACE_MS: "0",
});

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

try {
	await check("real omp loads the wayne-bot extension and registers /bot", async () => {
		const child = spawn(
			"omp",
			[
				"--mode",
				"rpc",
				"--no-extensions",
				"--config",
				configOverlay,
				"-e",
				join(PKG, "index.ts"),
				"--cwd",
				cwd,
				"--session-dir",
				sessions,
			],
			{ stdio: ["pipe", "pipe", "pipe"], env },
		);
		let stdout = "";
		let stderr = "";
		let buf = "";
		const frames = [];
		const waiters = new Set();

		const failWaiters = (why) => {
			for (const w of waiters) w.reject(new Error(why));
			waiters.clear();
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (d) => {
			stdout += d;
			buf += d;
			let nl;
			while ((nl = buf.indexOf("\n")) !== -1) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				let frame;
				try {
					frame = JSON.parse(line);
				} catch (e) {
					failWaiters(`omp rpc emitted an unparseable frame: ${e.message}: ${line.slice(0, 400)}`);
					return;
				}
				frames.push(frame);
				for (const w of [...waiters]) {
					if (frames.some(w.pred)) {
					waiters.delete(w);
					w.settle();
				}
				}
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", (e) => failWaiters(`failed to spawn omp: ${e.message}`));
		child.on("close", (code, signal) => {
			if (buf.trim()) failWaiters(`omp rpc emitted a partial trailing frame (no newline): ${buf.slice(0, 400)}`);
			if (waiters.size > 0) failWaiters(`omp rpc exited ${signal ?? "with code " + code} before its command list; stderr=${stderr.slice(0, 2000)}`);
		});

		/** Resolve on the first frame matching `pred` (event-driven; no polling). */
		const waitForFrame = (pred, ms = 120_000) =>
				new Promise((resolve, reject) => {
					const w = { pred, settle: () => resolve(frames.find(pred)) };
					if (frames.some(pred)) return resolve(frames.find(pred));
					const timer = setTimeout(() => {
						waiters.delete(w);
						reject(new Error(`timed out waiting for ${pred.name} after ${ms}ms; stderr=${stderr.slice(0, 2000)}`));
					}, ms);
					w.settle = () => {
						clearTimeout(timer);
						resolve(frames.find(pred));
					};
					w.reject = (e) => {
						clearTimeout(timer);
						reject(e);
					};
					waiters.add(w);
				});

		try {
			// `available_commands_update` is pushed at startup, after extension discovery.
			const isCommands = (f) => f.type === "available_commands_update";
			await waitForFrame(isCommands);

			const loadErrors = [
				...frames.filter((f) => f.type === "extension_error" && String(f.extensionPath ?? "").includes("wayne-bot")).map((f) => JSON.stringify(f)),
				...(stderr + stdout).match(/Failed to load extension.*wayne-bot.*/g) ?? [],
			].filter(Boolean);
			ok(loadErrors.length === 0, `omp failed to load the wayne-bot extension: ${loadErrors.join(" | ")}`);

			const commands = frames.findLast(isCommands).commands ?? [];
			const bot = commands.find((c) => c.name === "bot" || c.name === "/bot");
			ok(bot, `the /bot command is not registered; commands: ${commands.map((c) => c.name).join(", ") || "none"}`);

			// The rpc session starts in the bot's folder: its home lease is held by the omp process. No pid holds a
			// schedule lease: the schedule runs in wayne-botd, not in an omp session.
			const owners = await listOwners();
			const home = owners.find((o) => o.chatId === leaseIds(liveBot).home);
			ok(home && home.pid === child.pid, `the home lease ${leaseIds(liveBot).home} is owned by omp pid ${child.pid}: ${JSON.stringify(home)}`);
			const schedule = owners.filter((o) => o.chatId.startsWith("wayne-inbox-schedule:"));
			ok(schedule.length === 0, `no wayne-inbox-schedule: lease is held by any pid: ${JSON.stringify(schedule)}`);
		} finally {
			// Close stdin (normal shutdown) and wait for the process to be fully gone — with a
			// kill escalation — before the tmp dirs are removed, so it never writes into a deleted path.
			child.stdin.end();
			await new Promise((resolve) => {
					if (child.exitCode !== null || child.signalCode !== null) return resolve();
					const killTimer = setTimeout(() => child.kill("SIGKILL"), 10_000);
					child.once("close", () => {
						clearTimeout(killTimer);
						resolve();
					});
				});
		}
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
