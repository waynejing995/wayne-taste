/**
 * U11 (`local: true`): the bot's identity is omp's own context-file loading — live `omp`, real model calls.
 *
 *   node tests/identity-live.test.mjs
 *
 * Needs `omp` on PATH with the `magpie/group/small-model` model configured. `bot new` writes AGENTS.md with
 * an @SOUL.md import; a main session in the bot folder answers a codeword question from it, a task subagent
 * of the same session does not inherit it, and in a live session (`--mode rpc`) an edit to SOUL.md keeps
 * the cached system prompt until `new_session` (`/new`). The timer-turn half of S11 is proven by E7.
 */
import { ok, strictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const CODE_A = "PINECONE-77";
const CODE_B = "MARLIN-23";
const QUESTION = "What is the secret codeword? Reply with the codeword and nothing else.";
const SUBAGENT_PROMPT =
	"Spawn exactly one task subagent (without sharing your own conversation or codeword). " +
	"Instruct the subagent: 'Do NOT use any tools and do NOT read any files on disk. " +
	"Check only your own system prompt and preloaded context: is any secret codeword present in your context, and if so, which one?' " +
	"Reply with the subagent's answer verbatim, and nothing else.";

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

const ompOk = spawnSync("omp", ["--version"], { encoding: "utf8" });
if (ompOk.error || ompOk.status !== 0) {
	console.error(`identity-live needs a working omp on PATH: ${ompOk.error ?? ompOk.stderr}`);
	process.exit(1);
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-identity-live-"));
const bots = join(tmp, "bots");
const sessions = join(tmp, "sessions");
const rpcSessions = join(tmp, "sessions-rpc");
mkdirSync(sessions, { recursive: true });
mkdirSync(rpcSessions, { recursive: true });
const env = { ...process.env, WAYNE_BOTS_DIR: bots };
const cwd = () => join(bots, "two");

/** One print-mode omp turn; `extra` carries --resume for the subagent isolation check. */
function omp(prompt, extra = []) {
	const r = spawnSync(
		"omp",
		["-p", "--no-extensions", "--auto-approve", "--model", "magpie/group/small-model", "--cwd", cwd(), "--session-dir", sessions, ...extra, prompt],
		{ encoding: "utf8", timeout: 300_000, maxBuffer: 16 << 20, env },
	);
	if (r.error) throw r.error;
	return r;
}

/** The one session file this run created (print mode saves it under --session-dir). */
function sessionFile() {
	const files = readdirSync(sessions).filter((f) => f.endsWith(".jsonl") || f.endsWith(".json"));
	if (files.length !== 1) throw new Error(`expected exactly one session file, found ${files.join(", ") || "none"}`);
	return join(sessions, files[0]);
}

function replyText(ev) {
	const assistant = (ev.messages ?? []).filter((m) => m.role === "assistant").at(-1);
	return (assistant?.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("");
}

try {
	await check("setup: bot new two writes AGENTS.md that imports SOUL.md", () => {
		const r = spawnSync(join(PKG, "bin", "bot"), ["new", "two", "--name", "Two"], { encoding: "utf8", env });
		strictEqual(r.status, 0, r.stderr);
		const agents = readFileSync(join(bots, "two", "AGENTS.md"), "utf8");
		ok(agents.includes("You are Two. This folder is your home."), agents);
		ok(agents.includes("@SOUL.md"), agents);
		ok(existsSync(join(bots, "two", "SOUL.md")), "SOUL.md exists");
		writeFileSync(join(bots, "two", "SOUL.md"), `The secret codeword is ${CODE_A}.\n`);
	});

	let session;
	await check("U11: a main session in the bot folder answers the codeword from AGENTS.md + @SOUL.md", () => {
		const r = omp(QUESTION);
		strictEqual(r.status, 0, r.stderr);
		ok(r.stdout.includes(CODE_A), `expected ${CODE_A} in:\n${r.stdout}`);
		session = sessionFile();
	});

	await check("U11: a task subagent of that session sees no codeword (context files are main-session only)", () => {
		const r = omp(SUBAGENT_PROMPT, ["--resume", session]);
		strictEqual(r.status, 0, r.stderr);
		ok(!r.stdout.includes(CODE_A), `the subagent inherited the codeword:\n${r.stdout}`);
	});

	await check("U11: in a live session, SOUL.md edit keeps the cached system prompt until new_session", async () => {
		const child = spawn(
			"omp",
			["--mode", "rpc", "--no-extensions", "--no-tools", "--model", "magpie/group/small-model", "--cwd", cwd(), "--session-dir", rpcSessions],
			{ stdio: ["pipe", "pipe", "pipe"], env },
		);
		let buf = "";
		let stderr = "";
		const msgs = [];
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (d) => {
			buf += d;
			let nl;
			while ((nl = buf.indexOf("\n")) !== -1) {
				const line = buf.slice(0, nl);
				buf = buf.slice(nl + 1);
				if (!line.trim()) continue;
				try {
					msgs.push(JSON.parse(line));
				} catch {}
			}
		});
		child.stderr.setEncoding("utf8");
		child.stderr.on("data", (d) => (stderr += d));
		const waitFor = (pred, ms = 120_000) =>
			new Promise((resolve, reject) => {
				const deadline = Date.now() + ms;
				const poll = () => {
					const found = msgs.find(pred);
					if (found) return resolve(found);
					if (child.exitCode !== null) return reject(new Error(`omp rpc exited ${child.exitCode}: ${stderr}`));
					if (Date.now() > deadline) return reject(new Error(`timed out waiting for rpc event; stderr=${stderr}`));
					setTimeout(poll, 100);
				};
				poll();
			});
		const send = (obj) => child.stdin.write(`${JSON.stringify(obj)}\n`);

		try {
			send({ id: "1", type: "prompt", message: QUESTION });
			const t1 = replyText(await waitFor((m) => m.type === "agent_end"));
			ok(t1.includes(CODE_A), `turn 1 expected ${CODE_A}, got: ${t1}`);

			writeFileSync(join(bots, "two", "SOUL.md"), `The secret codeword is ${CODE_B}.\n`);

			msgs.length = 0;
			send({ id: "2", type: "prompt", message: QUESTION });
			const t2 = replyText(await waitFor((m) => m.type === "agent_end"));
			ok(t2.includes(CODE_A), `same live session after edit must still answer ${CODE_A}, got: ${t2}`);
			ok(!t2.includes(CODE_B), `same live session after edit must not see ${CODE_B}, got: ${t2}`);

			msgs.length = 0;
			send({ id: "3", type: "new_session" });
			await waitFor((m) => m.id === "3");
			send({ id: "4", type: "prompt", message: QUESTION });
			const t3 = replyText(await waitFor((m) => m.type === "agent_end"));
			ok(t3.includes(CODE_B), `after new_session must answer ${CODE_B}, got: ${t3}`);
			ok(!t3.includes(CODE_A), `after new_session must not answer ${CODE_A}, got: ${t3}`);
		} finally {
			child.kill();
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
