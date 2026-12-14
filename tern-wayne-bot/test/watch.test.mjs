import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import * as readline from "node:readline";
import test from "node:test";
import { makeSandbox, NODE_BIN, runBoard, runSeed, TWB_MJS } from "./helpers.mjs";

function startWatch(env) {
	const child = spawn(NODE_BIN, ["--no-warnings", TWB_MJS, "watch"], {
		env,
		stdio: ["pipe", "pipe", "pipe"],
	});
	const rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
	const lines = [];
	const waiters = [];
	let stderr = "";

	child.stderr.setEncoding("utf8");
	child.stderr.on("data", (chunk) => {
		stderr += chunk;
	});

	rl.on("line", (line) => {
		if (waiters.length > 0) {
			const resolve = waiters.shift();
			resolve(line);
		} else {
			lines.push(line);
		}
	});

	function nextLine(timeoutMs = 2000) {
		if (lines.length > 0) {
			return Promise.resolve(JSON.parse(lines.shift()));
		}
		return new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				const idx = waiters.indexOf(onLine);
				if (idx >= 0) waiters.splice(idx, 1);
				reject(new Error(`Timed out waiting for watch line after ${timeoutMs}ms (stderr=${stderr})`));
			}, timeoutMs);
			function onLine(line) {
				clearTimeout(timer);
				resolve(JSON.parse(line));
			}
			waiters.push(onLine);
		});
	}

	async function stop(timeoutMs = 1000) {
		if (child.exitCode !== null) return child.exitCode;
		const exited = new Promise((resolve, reject) => {
			const timer = setTimeout(() => {
				child.kill("SIGKILL");
				reject(new Error(`Watch process did not exit within ${timeoutMs}ms of stdin EOF`));
			}, timeoutMs);
			child.once("exit", (code) => {
				clearTimeout(timer);
				resolve(code);
			});
		});
		child.stdin.end();
		const code = await exited;
		rl.close();
		return code;
	}

	return { child, nextLine, stop, queuedCount: () => lines.length };
}

test("U8: watch emits initial snapshot and pushes comment changes within 2s", async () => {
	const sb = makeSandbox();
	let proc;
	try {
		runSeed([sb.root], sb.env);
		proc = startWatch(sb.env);

		const initial = await proc.nextLine(2000);
		assert.equal(initial.v, 2);
		assert.equal(initial.board.state, "ok");
		const targetCard = initial.cards[0];
		assert.ok(targetCard);

		const marker = `watch-comment-${Date.now()}`;
		runBoard(sb.env, ["comment", String(targetCard.id), "--", marker]);

		// Drain until we see the comment (coalesced or immediate) within 2s
		const deadline = Date.now() + 2000;
		let found = false;
		while (Date.now() < deadline) {
			const remaining = Math.max(50, deadline - Date.now());
			const snap = await proc.nextLine(remaining);
			const updated = snap.cards.find((c) => c.id === targetCard.id);
			if (updated && updated.timeline.some((e) => e.type === "comment" && e.text === marker)) {
				found = true;
				break;
			}
		}
		assert.equal(found, true);

		const exitCode = await proc.stop(1000);
		assert.equal(exitCode, 0);
	} finally {
		if (proc) await proc.stop(1000).catch(() => {});
		sb.cleanup();
	}
});

test("U9: unrelated touch emits nothing; refresh line emits unconditionally; stdin EOF exits within 1s", async () => {
	const sb = makeSandbox();
	let proc;
	try {
		runSeed([sb.root], sb.env);
		proc = startWatch(sb.env);

		const initial = await proc.nextLine(2000);
		assert.equal(initial.v, 2);

		// Touch unrelated file inside watched botsDir
		fs.writeFileSync(path.join(sb.botsDir, "unrelated.txt"), "hello\n");
		await new Promise((r) => setTimeout(r, 1000));
		assert.equal(proc.queuedCount(), 0);

		// Send refresh on stdin -> emits a snapshot even though nothing changed
		proc.child.stdin.write("refresh\n");
		const refreshed = await proc.nextLine(1000);
		assert.equal(refreshed.v, 2);
		assert.equal(refreshed.cards.length, initial.cards.length);

		// EOF -> exit 0 within 1s
		const exitCode = await proc.stop(1000);
		assert.equal(exitCode, 0);
	} finally {
		if (proc) await proc.stop(1000).catch(() => {});
		sb.cleanup();
	}
});

test("watch does not enter self-trigger rebuild loop when idle after refresh", async () => {
	const sb = makeSandbox();
	let proc;
	try {
		runSeed([sb.root], sb.env);
		proc = startWatch(sb.env);

		const initial = await proc.nextLine(2000);
		assert.equal(initial.v, 2);

		proc.child.stdin.write("refresh\n");
		const refreshed = await proc.nextLine(1000);
		assert.equal(refreshed.v, 2);

		await new Promise((r) => setTimeout(r, 600));
		const shmPath = path.join(sb.botsDir, "wayne-bot.sqlite-shm");
		const mtimeBefore = fs.statSync(shmPath).mtimeMs;

		await new Promise((r) => setTimeout(r, 2000));
		const mtimeAfter = fs.statSync(shmPath).mtimeMs;
		assert.equal(mtimeAfter, mtimeBefore);

		const exitCode = await proc.stop(1000);
		assert.equal(exitCode, 0);
	} finally {
		if (proc) await proc.stop(1000).catch(() => {});
		sb.cleanup();
	}
});
