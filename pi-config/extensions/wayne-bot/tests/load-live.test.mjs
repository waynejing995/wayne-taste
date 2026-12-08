/**
 * Live load (`local: true`): wayne-bot loads under real omp — live `omp --mode rpc`, no model call.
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
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));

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
const cwd = join(tmp, "cwd");
const agentDir = join(tmp, "omp-agent");
for (const d of [home, bots, inbox, sessions, cwd, agentDir]) mkdirSync(d, { recursive: true });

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
	WAYNE_INBOX_DIR: inbox,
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
			"--no-ui",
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
		const frames = [];
		let buf = "";
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (d) => {
			stdout += d;
			buf += d;
			let nl;
			while ((nl = buf.indexOf("\n")) !== -1) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				try {
					frames.push(JSON.parse(line));
				} catch {}
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (d) => (stderr += d));

		const watchdog = setTimeout(() => child.kill(), 120_000);
		try {
			const deadline = Date.now() + 120_000;
			// `available_commands_update` is pushed at startup, after extension discovery.
			while (!frames.some((f) => f.type === "available_commands_update")) {
				if (child.exitCode !== null) throw new Error(`omp rpc exited ${child.exitCode} before its command list; stderr=${stderr}`);
				if (Date.now() > deadline) throw new Error(`timed out waiting for available_commands_update; stderr=${stderr}`);
				await new Promise((r) => setTimeout(r, 100));
			}

			const loadErrors = [
				...frames.filter((f) => f.type === "extension_error" && String(f.extensionPath ?? "").includes("wayne-bot")).map((f) => JSON.stringify(f)),
				...(stderr + stdout).match(/Failed to load extension.*wayne-bot.*/g) ?? [],
			].filter(Boolean);
			ok(loadErrors.length === 0, `omp failed to load the wayne-bot extension: ${loadErrors.join(" | ")}`);

			const commands = frames.findLast((f) => f.type === "available_commands_update").commands ?? [];
			const bot = commands.find((c) => c.name === "bot" || c.name === "/bot");
			ok(bot, `the /bot command is not registered; commands: ${commands.map((c) => c.name).join(", ") || "none"}`);
		} finally {
			clearTimeout(watchdog);
			child.stdin.end();
			child.kill();
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
