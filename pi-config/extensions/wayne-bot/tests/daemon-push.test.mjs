/**
 * U17 (I7): daemon→session push end to end. A real daemon (in-process `startDaemon`) on a temp bots
 * root with bot `a`, and a real HomeBinding for `a` bound in a child process
 * (tests/helpers/daemon-home-harness.mjs). A pushed row (`wb --bot a inbox add`), a due `turn` job
 * (writeJobs + makeDue) and a board card owned by `a` (`wb --bot a board create`) must each reach the
 * bound home exactly once: one `inbox` card, one `wayne-bot-turn` with the fire `running` in schedule
 * state, and one `board-wake`.
 *
 *   WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/daemon-push.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { once } from "node:events";
import { createJiti } from "./host.mjs";

const PKG = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const WB = join(PKG, "bin", "wb");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createBot } = await jiti.import("../bots/registry.ts");
const { storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { writeJobs, makeDue, readJobs } = await jiti.import("../inbox/cli/jobs.ts");
const { startDaemon } = await jiti.import("../daemon/run.ts");

const temp = mkdtempSync(join(tmpdir(), "wayne-bot-push-"));
const root = join(temp, "bots");
const peers = join(temp, "peers");
process.env.HOME = join(temp, "home");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;
delete process.env.WAYNE_INBOX_DIR;
const env = { ...process.env, WAYNE_BOTS_DIR: root, WAYNE_BOT_PEERS_DIR: peers };

const bot = createBot("a", { name: "A" }, root);
const store = storeForBot(bot);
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

function command(args) {
	const child = spawn(WB, args, { env, stdio: ["ignore", "pipe", "pipe"] });
	children.push(child);
	let stdout = "";
	let stderr = "";
	child.stdout.on("data", (chunk) => (stdout += chunk));
	child.stderr.on("data", (chunk) => (stderr += chunk));
	return once(child, "close").then(([code]) => ({ code, stdout, stderr }));
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
	const daemon = await startDaemon({ root, judge: async () => ({ verdict: "SKIP", summary: "stub" }), log: () => {} });
	const harness = spawn(
		process.execPath,
		["--no-warnings", "--import", join(PKG, "bin", "strip-types.mjs"), join(PKG, "tests", "helpers", "daemon-home-harness.mjs"), bot.home],
		{ env, cwd: PKG, stdio: ["ignore", "pipe", "pipe"] },
	);
	children.push(harness);
	let harnessErr = "";
	const events = [];
	let lineBuf = "";
	harness.stderr.on("data", (chunk) => (harnessErr += chunk));
	harness.stdout.on("data", (chunk) => {
		lineBuf += chunk;
		for (;;) {
			const nl = lineBuf.indexOf("\n");
			if (nl === -1) break;
			const line = lineBuf.slice(0, nl).trim();
			lineBuf = lineBuf.slice(nl + 1);
			if (line) events.push(JSON.parse(line));
		}
	});

	await check("U17: daemon pushes inbox row, turn fire and board wake to the bound home exactly once", async () => {
		const bindDeadline = Date.now() + 5000;
		while (!events.some((e) => e.event === "bound") && Date.now() < bindDeadline) {
			if (harness.exitCode !== null) throw new Error(`harness exited early (${harness.exitCode}): ${harnessErr}`);
			await sleep(25);
		}
		ok(events.some((e) => e.event === "bound"), `harness did not bind: ${harnessErr}`);
		const hostedDeadline = Date.now() + 3000;
		while (!daemon.status().bots.some((b) => b.slug === "a" && b.state === "hosted") && Date.now() < hostedDeadline) await sleep(25);
		strictEqual(daemon.status().bots.find((b) => b.slug === "a")?.state, "hosted");

		const add = await command(["--bot", "a", "inbox", "add", "--source", "agents", "--place", "u17", "--key", "u17-row", "--subject", "u17 push", "--field", "event=stalled"]);
		strictEqual(add.code, 0, add.stderr);
		const rowMatch = /^notify (\d+)/.exec(add.stdout);
		ok(rowMatch, `expected a notify row, got: ${add.stdout}`);
		const rowId = Number(rowMatch[1]);

		writeJobs(store, [{ name: "u17turn", enabled: true, every: 60, deliver_within: 600, action: { kind: "turn", text: "hi" } }]);
		makeDue(store, "u17turn");

		const cardRes = await command(["--bot", "a", "board", "create", "u17 card", "--owner", "a", "--author", "b"]);
		strictEqual(cardRes.code, 0, cardRes.stderr);
		const cardMatch = /^created #(\d+)\b/m.exec(cardRes.stdout);
		ok(cardMatch, `expected created #<id> in:\n${cardRes.stdout}`);
		const cardId = Number(cardMatch[1]);

		daemon.tick();
		const deadline = Date.now() + 2000;
		while (Date.now() < deadline) {
			const types = events.filter((e) => e.customType).map((e) => e.customType);
			if (types.includes("inbox") && types.includes("wayne-bot-turn") && types.includes("board-wake")) break;
			await sleep(25);
		}
		const msgs = events.filter((e) => e.customType);
		const inbox = msgs.filter((m) => m.customType === "inbox");
		const turns = msgs.filter((m) => m.customType === "wayne-bot-turn");
		const wakes = msgs.filter((m) => m.customType === "board-wake");
		strictEqual(inbox.length, 1, JSON.stringify(msgs));
		strictEqual(turns.length, 1, JSON.stringify(msgs));
		strictEqual(wakes.length, 1, JSON.stringify(msgs));
		deepStrictEqual(inbox[0].details.ids.map(Number), [rowId]);
		strictEqual(turns[0].content, "hi");
		ok(/^u17turn:/.test(String(turns[0].details.marker)), `unexpected turn marker ${JSON.stringify(turns[0].details)}`);
		deepStrictEqual(wakes[0].details.cardIds, [cardId]);
		ok(wakes[0].details.wakeIds.length >= 1, JSON.stringify(wakes[0].details));

		const job = readJobs(store).find((j) => j.name === "u17turn");
		strictEqual(job.turn_fire?.state, "running", JSON.stringify(job));
		strictEqual(events.filter((e) => e.event === "bound").length, 1, "harness re-bound unexpectedly");
	});

	await daemon.stop("SIGTERM");
} finally {
	for (const child of children) {
		if (child.exitCode === null && child.signalCode === null) {
			child.kill("SIGTERM");
		}
	}
	await Promise.race([Promise.allSettled(children.map((child) => once(child, "close"))), new Promise((resolve) => setTimeout(resolve, 3000))]);
	for (const child of children) if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
	rmSync(temp, { recursive: true, force: true });
}
console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed ? 1 : 0);
