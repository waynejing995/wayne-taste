/**
 * U22–U26: the bridge coordinator command (bin/bridge, remote/cli.ts) and the systemd user unit templates
 * (deploy/): serve refusals and lifecycle, token issue/ls/revoke, install and check through a fake ssh that
 * runs the remote command under a fake HOME, and `systemd-analyze --user verify` on temp copies of the units.
 *
 * Runs under `unshare -rn` (isolated loopback). State lives under a mkdtemp root that HOME and WAYNE_BOTS_DIR
 * point at; nothing touches ~/.wayne. The fake `ssh` logs its argv and runs the last command words with
 * `bash -c` under HOME=$FAKE_REMOTE_HOME, stdin passed through; FAKE_SSH_FAIL_STEP makes it exit 255.
 */
import { ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

if (!networkInterfaces().lo) execFileSync("ip", ["link", "set", "lo", "up"]);

const here = dirname(fileURLToPath(import.meta.url));
const pkg = dirname(here);
const bridgeBin = join(pkg, "bin", "bridge");
const clientSource = join(pkg, "remote", "remote-board.cjs");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-bridge-cli-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });

const root = process.env.WAYNE_BOTS_DIR;
for (const slug of ["alfred", "trace-dev"]) {
	mkdirSync(join(root, slug), { recursive: true });
	writeFileSync(join(root, slug, "bot.yaml"), `id: ${slug}-id\nname: ${slug}\n`);
}

const tokenDir = join(root, "bridge", "tokens");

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
function childEnv(extra = {}) {
	const env = { ...process.env };
	for (const k of STRIP) delete env[k];
	return { ...env, ...extra };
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

function runBridge(args, extraEnv = {}) {
	const child = spawn(bridgeBin, args, { env: childEnv(extraEnv) });
	return collect(child).done;
}

/** A serve child that either prints the listening line or exits; `listening` holds the port. */
function spawnServe(args, extraEnv = {}) {
	const child = spawn(bridgeBin, args, { env: childEnv(extraEnv) });
	const c = collect(child);
	const listening = new Promise((resolve, reject) => {
		child.stdout.on("data", () => {
			const m = /bridge listening on 127\.0\.0\.1:(\d+)/.exec(c.stdout());
			if (m) resolve(Number(m[1]));
		});
		child.on("error", reject);
		child.on("close", () => reject(new Error(`serve exited before listening\nstdout: ${c.stdout()}\nstderr: ${c.stderr()}`)));
	});
	return { child, listening, done: c.done };
}

function request(port, { method = "GET", path: urlPath = "/healthz", headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request({ host: "127.0.0.1", port, method, path: urlPath, headers, agent: false }, (res) => {
			const chunks = [];
			res.on("data", (chunk) => chunks.push(chunk));
			res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
		});
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

const fakeBin = join(tmp, "fake-bin");
const remoteHome = join(tmp, "remote-home");
const sshLog = join(tmp, "ssh-argv.log");
mkdirSync(fakeBin, { recursive: true });
mkdirSync(remoteHome, { recursive: true });
writeFileSync(
	join(fakeBin, "ssh"),
	[
		"#!/bin/sh",
		"set -e",
		"echo \"$*\" >>\"$FAKE_SSH_LOG\"",
		"while [ \"$#\" -gt 0 ]; do",
		"\tcase \"$1\" in",
		"\t-o) shift 2 ;;",
		"\t-*) shift ;;",
		"\t*) break ;;",
		"\tesac",
		"done",
		"host=$1",
		"shift",
		"if [ -n \"$FAKE_SSH_FAIL_STEP\" ]; then",
		"\tcase \"$*\" in",
		"\t*\"$FAKE_SSH_FAIL_STEP\"*) cat >/dev/null; exit 255 ;;",
		"\tesac",
		"fi",
		"[ \"$#\" -gt 0 ] || exit 255",
		"HOME=\"$FAKE_REMOTE_HOME\" exec bash -c \"$*\"",
		"",
	].join("\n"),
);
chmodSync(join(fakeBin, "ssh"), 0o755);

/** Env that routes any `ssh` the child spawns at the fake, under the fake remote HOME. */
function sshEnv(extra = {}) {
	return childEnv({ PATH: `${fakeBin}:${process.env.PATH}`, FAKE_SSH_LOG: sshLog, FAKE_REMOTE_HOME: remoteHome, ...extra });
}

const hashFile = join(tokenDir, "trace-srdc.sha256");
let serve = null;
let bridgePort = 0;
let installedToken = "";

try {
	await check("U22: serve refuses a missing, empty, or loose token store, and serves one valid host", async () => {
		// missing token store
		let r = await runBridge(["serve", "--port", "0"]);
		strictEqual(r.code, 1, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
		ok(r.stderr.startsWith("Error:"), r.stderr);
		ok(r.stderr.includes(tokenDir), r.stderr);

		// empty token store
		mkdirSync(tokenDir, { recursive: true });
		r = await runBridge(["serve", "--port", "0"]);
		strictEqual(r.code, 1, r.stderr);
		ok(r.stderr.startsWith("Error:") && r.stderr.includes(tokenDir), r.stderr);

		// valid hash but a loose directory
		const out = join(tmp, "u22-token");
		r = await runBridge(["token", "issue", "trace-srdc", "--out", out]);
		strictEqual(r.code, 0, r.stderr);
		chmodSync(tokenDir, 0o755);
		r = await runBridge(["serve", "--port", "0"]);
		strictEqual(r.code, 1, r.stderr);
		ok(r.stderr.startsWith("Error:") && r.stderr.includes(tokenDir), r.stderr);
		chmodSync(tokenDir, 0o700);

		// one valid host: listening line, /healthz, ask through the real serve, SIGTERM exit 0
		const u22Token = readFileSync(out, "utf8");
		const s = spawnServe(["serve", "--port", "0"]);
		const port = await s.listening;
		const health = await request(port);
		strictEqual(health.status, 200, health.text);
		strictEqual(JSON.parse(health.text).ok, true);

		// ask walks serve's bots() and the board runner under strip-types: a value import dropped
		// from cli.ts would surface here as a 500, not in any in-process test
		const ask = await request(port, {
			method: "POST",
			path: "/v1/ask",
			headers: { Authorization: `Bearer ${u22Token}`, "Content-Type": "application/json" },
			body: JSON.stringify({ from: "trace-srdc:fix-demo", title: "need a decision", question: "retry cap for the tailer?" }),
		});
		strictEqual(ask.status, 200, ask.text);
		const askJson = JSON.parse(ask.text);
		strictEqual(askJson.ok, true);
		ok(typeof askJson.card === "number" && askJson.card >= 1, ask.text);
		ok(askJson.stdout.includes("created #"), askJson.stdout);
		ok(askJson.stdout.includes("wake alfred:"), askJson.stdout);

		s.child.kill("SIGTERM");
		const end = await s.done;
		strictEqual(end.code, 0, `stdout: ${end.stdout}\nstderr: ${end.stderr}`);
	});

	await check("U23: token issue writes both files, ls lists the mode, revoke removes the hash", async () => {
		const file = join(tmp, "u23-token");
		const r = await runBridge(["token", "issue", "trace-srdc", "--out", file]);
		strictEqual(r.code, 0, r.stderr);
		const token = readFileSync(file, "utf8");
		ok(/^[A-Za-z0-9_-]{43}$/.test(token), `not a 43-char base64url token: '${token}'`);
		strictEqual(statSync(file).mode & 0o777, 0o600);
		ok(r.stdout.includes(file), r.stdout);
		ok(r.stdout.includes(hashFile), r.stdout);
		ok(!r.stdout.includes(token) && !r.stderr.includes(token), "token printed");

		const again = await runBridge(["token", "issue", "trace-srdc", "--out", file]);
		strictEqual(again.code, 1, again.stdout);
		ok(again.stderr.startsWith("Error:") && again.stderr.includes("exists"), again.stderr);

		const ls = await runBridge(["token", "ls"]);
		strictEqual(ls.code, 0, ls.stderr);
		ok(ls.stdout.includes("trace-srdc 600"), ls.stdout);

		const revoke = await runBridge(["token", "revoke", "trace-srdc"]);
		strictEqual(revoke.code, 0, revoke.stderr);
		ok(revoke.stdout.includes("revoked trace-srdc"), revoke.stdout);

		const revokeAgain = await runBridge(["token", "revoke", "trace-srdc"]);
		strictEqual(revokeAgain.code, 1, revokeAgain.stdout);
		ok(revokeAgain.stderr.startsWith("Error:"), revokeAgain.stderr);
	});

	await check("U24: install pushes client, launcher, and token over ssh stdin; failure leaves the old hash", async () => {
		// a previous hash for the failure cases
		const prev = join(tmp, "u24-prev-token");
		let r = await runBridge(["token", "issue", "trace-srdc", "--out", prev]);
		strictEqual(r.code, 0, r.stderr);
		const prevHash = readFileSync(hashFile);

		// step 1 (client push) fails: exit 1 naming the step, hash byte-identical
		r = await runBridge(["install", "trace-srdc"], sshEnv({ FAKE_SSH_FAIL_STEP: "remote-board.cjs" }));
		strictEqual(r.code, 1, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
		ok(r.stderr.startsWith("Error:"), r.stderr);
		ok(r.stderr.includes("step 1"), r.stderr);
		ok(prevHash.equals(readFileSync(hashFile)), "hash changed on step-1 failure");

		// step 3 (token push) fails the same way
		r = await runBridge(["install", "trace-srdc"], sshEnv({ FAKE_SSH_FAIL_STEP: "bridge-token" }));
		strictEqual(r.code, 1, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
		ok(r.stderr.startsWith("Error:"), r.stderr);
		ok(r.stderr.includes("step 3"), r.stderr);
		ok(prevHash.equals(readFileSync(hashFile)), "hash changed on step-3 failure");

		// a successful install against a live bridge
		serve = spawnServe(["serve", "--port", "0"]);
		bridgePort = await serve.listening;
		r = await runBridge(["install", "trace-srdc"], sshEnv({ WAYNE_BRIDGE_URL: `http://127.0.0.1:${bridgePort}` }));
		strictEqual(r.code, 0, r.stderr);

		const remoteTokenFile = join(remoteHome, ".config", "wayne-bot", "bridge-token");
		installedToken = readFileSync(remoteTokenFile, "utf8");
		ok(/^[A-Za-z0-9_-]{43}$/.test(installedToken), `remote token file: '${installedToken}'`);
		strictEqual(statSync(remoteTokenFile).mode & 0o777, 0o600);
		const launcher = join(remoteHome, ".local", "bin", "remote-board");
		strictEqual(statSync(launcher).mode & 0o777, 0o755);
		strictEqual(
			readFileSync(launcher, "utf8"),
			'#!/bin/sh\nexec node "$HOME/.local/share/wayne-bot/remote-board.cjs" "$@"\n',
		);
		ok(
			readFileSync(join(remoteHome, ".local", "share", "wayne-bot", "remote-board.cjs")).equals(readFileSync(clientSource)),
			"pushed client differs from remote/remote-board.cjs",
		);

		// the raw token appears in no argv and no output
		const argvLog = readFileSync(sshLog, "utf8");
		ok(!argvLog.includes(installedToken), `token leaked into ssh argv:\n${argvLog}`);
		ok(!r.stdout.includes(installedToken) && !r.stderr.includes(installedToken), "token printed by install");

		// the local hash matches the pushed remote token
		const hashHex = createHash("sha256").update(installedToken).digest("hex");
		strictEqual(readFileSync(hashFile, "utf8"), `${hashHex}\n`);

		// the installed client works against the live bridge
		const child = spawn(launcher, ["whoami"], {
			env: childEnv({ HOME: remoteHome, WAYNE_BRIDGE_URL: `http://127.0.0.1:${bridgePort}` }),
		});
		const who = await collect(child).done;
		strictEqual(who.code, 0, who.stderr);
		strictEqual(who.stdout.trim(), "trace-srdc:cli", who.stdout);
	});

	await check("U25: check reports both ends; revoke takes effect on the next request, no restart", async () => {
		ok(serve !== null, "U24 must have left the bridge serving");

		// both ends healthy
		let r = await runBridge(["check", "trace-srdc", "--port", String(bridgePort)], sshEnv({ WAYNE_BRIDGE_URL: `http://127.0.0.1:${bridgePort}` }));
		strictEqual(r.code, 0, `stdout: ${r.stdout}\nstderr: ${r.stderr}`);
		ok(r.stdout.includes("bridge ok"), r.stdout);
		ok(r.stdout.includes("remote ok as trace-srdc:cli"), r.stdout);

		// the remote whoami step fails
		r = await runBridge(["check", "trace-srdc", "--port", String(bridgePort)], sshEnv({ FAKE_SSH_FAIL_STEP: "whoami", WAYNE_BRIDGE_URL: `http://127.0.0.1:${bridgePort}` }));
		strictEqual(r.code, 1, `stdout: ${r.stdout}`);
		ok(r.stderr.startsWith("Error:"), r.stderr);
		ok(r.stderr.includes("whoami"), r.stderr);

		// revoke while the bridge runs: the next request with the old token is 401
		r = await runBridge(["token", "revoke", "trace-srdc"]);
		strictEqual(r.code, 0, r.stderr);
		const refused = await request(bridgePort, {
			method: "POST",
			path: "/v1/whoami",
			headers: { Authorization: `Bearer ${installedToken}`, "Content-Type": "application/json" },
		});
		strictEqual(refused.status, 401, refused.text);

		// bridge stopped: the local /healthz step fails and is named
		serve.child.kill("SIGTERM");
		const end = await serve.done;
		strictEqual(end.code, 0, `stdout: ${end.stdout}\nstderr: ${end.stderr}`);
		r = await runBridge(["check", "trace-srdc", "--port", String(bridgePort)], sshEnv({ WAYNE_BRIDGE_URL: `http://127.0.0.1:${bridgePort}` }));
		strictEqual(r.code, 1, `stdout: ${r.stdout}`);
		ok(r.stderr.startsWith("Error:"), r.stderr);
		ok(r.stderr.includes("/healthz"), r.stderr);
	});

	await check("U26: deploy unit templates carry the design directives and verify with systemd-analyze", async () => {
		const deployDir = join(pkg, "deploy");
		const bridgeUnit = readFileSync(join(deployDir, "wayne-bot-bridge.service"), "utf8");
		const tunnelUnit = readFileSync(join(deployDir, "wayne-bot-remote-tunnel@.service"), "utf8");
		ok(bridgeUnit.includes("KillMode=mixed"), bridgeUnit);
		ok(tunnelUnit.includes("-R 127.0.0.1:18741:127.0.0.1:18741"), tunnelUnit);
		ok(tunnelUnit.includes("ExitOnForwardFailure=yes"), tunnelUnit);
		ok(tunnelUnit.includes("Restart=always"), tunnelUnit);

		const dir = mkdtempSync(join(tmpdir(), "wayne-bot-deploy-"));
		const bridgeCopy = bridgeUnit.replace("%h/.omp/plugins/node_modules/pi-ext-wayne-bot/bin/bridge", join(pkg, "bin", "bridge"));
		ok(bridgeCopy !== bridgeUnit, "ExecStart rewrite failed");
		writeFileSync(join(dir, "wayne-bot-bridge.service"), bridgeCopy);
		writeFileSync(join(dir, "wayne-bot-remote-tunnel@trace-srdc.service"), tunnelUnit);
		const r = spawnSync("systemd-analyze", ["--user", "verify", join(dir, "wayne-bot-bridge.service"), join(dir, "wayne-bot-remote-tunnel@trace-srdc.service")], { encoding: "utf8" });
		if (r.error && r.error.code === "ENOENT") {
			console.log("SKIP U26: systemd-analyze not available");
			return;
		}
		strictEqual(r.status, 0, `systemd-analyze verify failed:\n${r.stdout}\n${r.stderr}`);
	});
} finally {
	if (serve && serve.child.exitCode === null) serve.child.kill("SIGTERM");
	rmSync(tmp, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
