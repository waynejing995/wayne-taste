/**
 * U15–U21: the remote client (remote/remote-board.cjs) and its launcher (bin/remote-board), run as child processes
 * against a real bridge and the real bin/board.
 *
 * Runs under `unshare -rn` (loopback is brought up below). State lives under a mkdtemp root that HOME and
 * WAYNE_BOTS_DIR point at; nothing touches ~/.wayne.
 */
import { deepStrictEqual, ok, match, strictEqual } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

if (!networkInterfaces().lo) execFileSync("ip", ["link", "set", "lo", "up"]);

const origEmitWarning = process.emitWarning;
process.emitWarning = (warning, ...args) => {
	const msg = typeof warning === "string" ? warning : warning?.message ?? "";
	if (msg.includes("SQLite is an experimental feature")) return;
	return origEmitWarning.call(process, warning, ...args);
};

const here = dirname(fileURLToPath(import.meta.url));
const pkg = dirname(here);
const clientSource = join(pkg, "remote", "remote-board.cjs");
const launcher = join(pkg, "bin", "remote-board");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-remote-board-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });

const root = process.env.WAYNE_BOTS_DIR;
for (const slug of ["alfred", "trace-dev"]) {
	mkdirSync(join(root, slug), { recursive: true });
	writeFileSync(join(root, slug, "bot.yaml"), `id: ${slug}-id\nname: ${slug}\n`);
}

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { BotConfigError, listBots } = await jiti.import("../bots/registry.ts");
const { newToken, storeTokenHash } = await jiti.import("../remote/tokens.ts");
const { serveBridge, spawnBoard } = await jiti.import("../remote/bridge.ts");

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

function makeBots() {
	return new Set(listBots(root).flatMap((b) => (b instanceof BotConfigError ? [] : [b.slug])));
}

function writeSecret(file, content, mode = 0o600) {
	writeFileSync(file, content);
	chmodSync(file, mode);
	return file;
}

const CLIENT_ENV = [
	"NODE_PATH",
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

function run(file, args, { env = {}, cwd = tmp } = {}) {
	const base = { ...process.env };
	for (const k of CLIENT_ENV) delete base[k];
	return new Promise((resolve, reject) => {
		const child = spawn(file, args, { env: { ...base, ...env }, cwd, stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
		child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
		child.on("error", reject);
		child.on("close", (code) => resolve({ code, stdout, stderr }));
	});
}

const client = (args, env = {}) => run(process.execPath, [clientSource, ...args], { env });

function exitIs(r, code) {
	strictEqual(r.code, code, `exit ${r.code} (want ${code})\nstdout: ${r.stdout}\nstderr: ${r.stderr}`);
	return r;
}

function createdId(stdout) {
	const m = /^created #(\d+)$/m.exec(stdout);
	ok(m, stdout);
	return m[1];
}

function closedPort() {
	return new Promise((resolve, reject) => {
		const s = net.createServer();
		s.once("error", reject);
		s.listen(0, "127.0.0.1", () => {
			const { port } = s.address();
			s.close(() => resolve(port));
		});
	});
}

/** Accepts and immediately closes every connection, counting them: proof that nothing was sent. */
async function countingServer() {
	let count = 0;
	const server = net.createServer((sock) => {
		count++;
		sock.destroy();
	});
	await new Promise((r) => server.listen(0, "127.0.0.1", r));
	return {
		port: server.address().port,
		count: () => count,
		close: () => new Promise((r) => server.close(r)),
	};
}

const token = newToken();
storeTokenHash("trace-srdc", token, root);
const tokenFile = writeSecret(join(tmp, "token"), token);

const srv = await serveBridge({
	port: 0,
	deps: { runner: spawnBoard, root, bots: makeBots, log: () => {} },
});
const url = `http://127.0.0.1:${srv.port}`;
const base = { WAYNE_BRIDGE_URL: url, WAYNE_BRIDGE_TOKEN_FILE: tokenFile };
const probe = await countingServer();

try {
	await check("U15: copied remote-board runs ping, whoami, create, list, show, update, comment, ask against the real bridge and board; launcher is 755 and pings", async () => {
		const solo = join(tmp, "solo");
		mkdirSync(solo);
		copyFileSync(clientSource, join(solo, "remote-board"));
		const script = join(solo, "remote-board");
		const defaultTokenDir = join(process.env.HOME, ".config", "wayne-bot");
		mkdirSync(defaultTokenDir, { recursive: true });
		writeSecret(join(defaultTokenDir, "bridge-token"), token);
		const soloRun = (args) => run(process.execPath, [script, ...args], { cwd: solo, env: { WAYNE_BRIDGE_URL: url } });

		strictEqual((exitIs(await soloRun(["ping"]), 0)).stdout, "ok\n");
		strictEqual((exitIs(await soloRun(["whoami", "--from", "fix-demo"]), 0)).stdout, "trace-srdc:fix-demo\n");
		const id = createdId(exitIs(await soloRun(["create", "--from", "fix-demo", "remote card"]), 0).stdout);
		match(exitIs(await soloRun(["list"]), 0).stdout, new RegExp(`^#${id}\\s`, "m"));
		const shown = exitIs(await soloRun(["show", id]), 0).stdout;
		strictEqual(shown.split("\n")[0], `#${id} remote card`);
		match(shown, /created .* by trace-srdc:fix-demo/);
		match(exitIs(await soloRun(["update", id, "--title", "renamed"]), 0).stdout, new RegExp(`^updated #${id}$`, "m"));
		match(exitIs(await soloRun(["comment", "--from", "fix-demo", id, "--", "looks", "fine"]), 0).stdout, new RegExp(`^comment #\\d+ on #${id}$`, "m"));
		match(exitIs(await soloRun(["ask", "--card", id, "need", "decision"]), 0).stdout, new RegExp(`^comment #\\d+ on #${id}$`, "m"));

		strictEqual(statSync(launcher).mode & 0o777, 0o755);
		strictEqual(exitIs(await run(launcher, ["ping"], { env: base }), 0).stdout, "ok\n");
	});

	await check("U16: ask carries reply-to metadata from pane env; author label follows --from, WAYNE_BRIDGE_FROM, WAYNE_AGENT_WATCH, PI_SESSION_ID, cli", async () => {
		const id = createdId(exitIs(await client(["create", "meta card"], base), 0).stdout);
		exitIs(await client(["ask", "--card", id, "tern asks"], { ...base, TERN_PANE: "p1", PI_SESSION_ID: "abcdef123456" }), 0);
		exitIs(await client(["ask", "--card", id, "tmux asks"], { ...base, TMUX_PANE: "%3" }), 0);
		const shown = exitIs(await client(["show", id], base), 0).stdout;
		ok(shown.includes(": [reply-to host=trace-srdc mux=tern pane=p1 session=abcdef123456]"), shown);
		ok(shown.includes(": [reply-to host=trace-srdc mux=tmux pane=%3]"), shown);

		const who = async (args, env) => exitIs(await client(["whoami", ...args], { ...base, ...env }), 0).stdout;
		strictEqual(await who([], { WAYNE_AGENT_WATCH: "watch1" }), "trace-srdc:watch1\n");
		strictEqual(await who([], { WAYNE_BRIDGE_FROM: "lbl", WAYNE_AGENT_WATCH: "watch1" }), "trace-srdc:lbl\n");
		strictEqual(await who([], { PI_SESSION_ID: "abcdef123456" }), "trace-srdc:abcdef12\n");
		strictEqual(await who([], {}), "trace-srdc:cli\n");
		strictEqual(await who(["--from", "x"], { WAYNE_BRIDGE_FROM: "lbl" }), "trace-srdc:x\n");
	});

	await check("U9: remote-board --kind/--agent/--pr map to kind/agentName/prRef; list --kind filters; update --pr empty clears", async () => {
		const id = createdId(exitIs(await client(["create", "--kind", "decision", "--agent", "a1", "--pr", "o/r#1", "--", "T"], base), 0).stdout);
		const listed = exitIs(await client(["list", "--kind", "decision"], base), 0).stdout;
		ok(listed.split("\n").some((l) => l.startsWith(`#${id}  open  decision  -  T`)), listed);
		const other = exitIs(await client(["list", "--kind", "alert"], base), 0).stdout;
		ok(!other.split("\n").some((l) => l.includes(`#${id}  `)), other);
		const shown = exitIs(await client(["show", id], base), 0).stdout;
		ok(shown.split("\n").includes("kind: decision"), shown);
		ok(shown.split("\n").includes("agent: a1 (not watched)"), shown);
		ok(shown.split("\n").includes("pr: o/r#1 (not watched)"), shown);
		match(exitIs(await client(["update", id, "--pr", ""], base), 0).stdout, new RegExp(`^updated #${id}$`, "m"));
		const afterClear = exitIs(await client(["show", id], base), 0).stdout;
		ok(afterClear.split("\n").includes("pr: -"), afterClear);
	});

	await check("U23: --wake-at, --wake-cron, --wake-note and update --wake-clear send wakeAt, wakeCron, wakeNote and wakeClear: true", async () => {
		const bodies = [];
		const capture = net.createServer((sock) => {
			const chunks = [];
			let done = false;
			sock.on("error", () => {});
			sock.on("data", (c) => {
				if (done) return;
				chunks.push(c);
				const buf = Buffer.concat(chunks);
				const sep = buf.indexOf("\r\n\r\n");
				if (sep < 0) return;
				const length = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("latin1"))?.[1] ?? 0);
				if (buf.length < sep + 4 + length) return;
				done = true;
				bodies.push(JSON.parse(buf.subarray(sep + 4, sep + 4 + length).toString("utf8")));
				const payload = JSON.stringify({ stdout: "ok\n" });
				sock.end(
					`HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\nConnection: close\r\n\r\n${payload}`,
				);
			});
		});
		await new Promise((r) => capture.listen(0, "127.0.0.1", r));
		try {
			const env = { WAYNE_BRIDGE_URL: `http://127.0.0.1:${capture.address().port}`, WAYNE_BRIDGE_TOKEN_FILE: tokenFile };
			exitIs(await client(["create", "--wake-at", "+2h", "--wake-cron", "0 9 * * *", "--wake-note", "n", "--", "T"], env), 0);
			exitIs(await client(["update", "9", "--wake-clear"], env), 0);
			exitIs(await client(["update", "9", "--wake-at", "+2h", "--wake-note", ""], env), 0);
			deepStrictEqual(bodies, [
				{ title: "T", wakeAt: "+2h", wakeCron: "0 9 * * *", wakeNote: "n" },
				{ id: 9, wakeClear: true },
				{ id: 9, wakeAt: "+2h", wakeNote: "" },
			]);
		} finally {
			await new Promise((r) => capture.close(r));
		}
	});

	await check("U17: an unreachable bridge exits 3 with the tunnel diagnostic on stderr, nothing on stdout, and no outcome-unknown line when nothing was sent", async () => {
		const port = await closedPort();
		const env = { WAYNE_BRIDGE_URL: `http://127.0.0.1:${port}`, WAYNE_BRIDGE_TOKEN_FILE: tokenFile };
		const r = exitIs(await client(["list"], env), 3);
		strictEqual(r.stdout, "");
		ok(r.stderr.includes(`cannot reach the coordinator bridge at http://127.0.0.1:${port} (ECONNREFUSED)`), r.stderr);
		ok(r.stderr.includes("wayne-bot-remote-tunnel@"), r.stderr);
		const m = exitIs(await client(["comment", "1", "--", "hi"], env), 3);
		ok(!m.stderr.includes("outcome unknown"), m.stderr);
	});

	await check("U18: a bridge that reads the whole request then drops the socket: mutations report outcome unknown, reads do not", async () => {
		let requests = 0;
		const dropper = net.createServer((sock) => {
			const chunks = [];
			let done = false;
			sock.on("error", () => {});
			sock.on("data", (c) => {
				if (done) return;
				chunks.push(c);
				const buf = Buffer.concat(chunks);
				const sep = buf.indexOf("\r\n\r\n");
				if (sep < 0) return;
				const length = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, sep).toString("latin1"))?.[1] ?? 0);
				if (buf.length < sep + 4 + length) return;
				done = true;
				requests++;
				sock.destroy();
			});
		});
		await new Promise((r) => dropper.listen(0, "127.0.0.1", r));
		try {
			const env = { WAYNE_BRIDGE_URL: `http://127.0.0.1:${dropper.address().port}`, WAYNE_BRIDGE_TOKEN_FILE: tokenFile };
			const comment = exitIs(await client(["comment", "1", "--", "hi"], env), 3);
			ok(comment.stderr.includes("outcome unknown: run remote-board show/list before retrying"), comment.stderr);
			const list = exitIs(await client(["list"], env), 3);
			ok(!list.stderr.includes("outcome unknown"), list.stderr);
			strictEqual(requests, 2);
		} finally {
			await new Promise((r) => dropper.close(r));
		}
	});

	await check("U19: wrong token, 403 from mismatch, loose token file, non-loopback or https URL, and missing token file refuse with exit 2; loose file, URL and missing-file cases open no connection", async () => {
		const wrongToken = writeSecret(join(tmp, "wrong-token"), newToken());
		const wrong = exitIs(await client(["list", "--from", "trace-srdc:fix-demo"], { WAYNE_BRIDGE_URL: url, WAYNE_BRIDGE_TOKEN_FILE: wrongToken }), 2);
		ok(wrong.stderr.includes("token rejected by the bridge (401); reinstall with bin/bridge install trace-srdc on the coordinator"), wrong.stderr);

		const other = exitIs(await client(["list", "--from", "other:x"], base), 2);
		ok(other.stderr.includes("token rejected by the bridge (403): from host does not match token; reinstall with bin/bridge install other on the coordinator"), other.stderr);
		ok(!other.stderr.includes(token), other.stderr);

		const loose = writeSecret(join(tmp, "loose-token"), token, 0o644);
		const looseR = exitIs(await client(["list"], { WAYNE_BRIDGE_URL: `http://127.0.0.1:${probe.port}`, WAYNE_BRIDGE_TOKEN_FILE: loose }), 2);
		ok(looseR.stderr.includes(join(tmp, "loose-token")) && looseR.stderr.includes("0644"), looseR.stderr);

		for (const bad of [`http://10.1.2.3:${probe.port}`, `https://127.0.0.1:${probe.port}`]) {
			exitIs(await client(["list"], { WAYNE_BRIDGE_URL: bad, WAYNE_BRIDGE_TOKEN_FILE: tokenFile }), 2);
		}

		const missing = exitIs(await client(["list"], { WAYNE_BRIDGE_URL: `http://127.0.0.1:${probe.port}`, WAYNE_BRIDGE_TOKEN_FILE: join(tmp, "no-such-token") }), 2);
		ok(missing.stderr.includes(join(tmp, "no-such-token")), missing.stderr);
		strictEqual(probe.count(), 0);
	});

	await check("U20: board refusal exits 1 with the board's Error line, unknown verb exits 1 without connecting, bridge 5xx exits 3", async () => {
		const show99 = exitIs(await client(["show", "99"], base), 1);
		ok(show99.stderr.includes("Error: no card #99"), show99.stderr);

		const frob = exitIs(await client(["frob"], { WAYNE_BRIDGE_URL: `http://127.0.0.1:${probe.port}`, WAYNE_BRIDGE_TOKEN_FILE: tokenFile }), 1);
		ok(frob.stderr.startsWith("remote-board:"), frob.stderr);
		strictEqual(probe.count(), 0);

		const linkOnCard = exitIs(await client(["ask", "--card", "1", "--link", "L", "--", "x"], { WAYNE_BRIDGE_URL: `http://127.0.0.1:${probe.port}`, WAYNE_BRIDGE_TOKEN_FILE: tokenFile }), 1);
		ok(linkOnCard.stderr.includes("--link applies only with --title"), linkOnCard.stderr);
		strictEqual(probe.count(), 0);

		const failing = await serveBridge({
			port: 0,
			deps: {
				runner: async () => ({ code: 2, signal: null, stdout: "", stderr: "boom" }),
				root,
				bots: makeBots,
				log: () => {},
			},
		});
		try {
			const r = exitIs(await client(["list"], { WAYNE_BRIDGE_URL: `http://127.0.0.1:${failing.port}`, WAYNE_BRIDGE_TOKEN_FILE: tokenFile }), 3);
			ok(r.stderr.includes("boom"), r.stderr);
			ok(r.stderr.includes(`cannot reach the coordinator bridge at http://127.0.0.1:${failing.port} (500)`), r.stderr);
		} finally {
			await failing.close();
		}
	});

	await check("U21: remote-board.cjs requires only the four node: builtins and has no import statement", async () => {
		const src = readFileSync(clientSource, "utf8");
		const args = [...src.matchAll(/require\(([^)]*)\)/g)].map((m) => m[1].trim());
		ok(args.length > 0);
		for (const a of args) match(a, /^"node:(http|fs|os|path)"$/);
		ok(!/^\s*import\b/m.test(src));
	});
} finally {
	await srv.close();
	await probe.close();
	rmSync(tmp, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
