/**
 * U31 (I8): the channel-board listener inserts one `board_inbound` row before it returns and starts
 * `bin/board auto drain`; a failed drain child is logged; an insert failure throws to the caller.
 * Author is the bound home slug, else `WAYNE_BOT ?? "wayne"`.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto-channel.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-auto-channel-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
process.env.WAYNE_BOT_PEERS_DIR = join(tmp, "peers");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { channelBoardArgs, registerChannelBoardListener } = await jiti.import("../board/auto-listener.ts");
const { onChannelBoardEvent, emitChannelBoardEvent } = await jiti.import("pi-ext-m365/channel-hooks");
const { withRead, withWrite } = await jiti.import("../state/db.ts");
const { syncHome, releaseHome, configureHome } = await jiti.import("../bots/home.ts");

const root = process.env.WAYNE_BOTS_DIR;
makeBot(root, "wayne");
makeBot(root, "alfred");
configureHome({ send: () => {}, status: () => {} });

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

function rows() {
	return withRead(root, [], (db) =>
		db.prepare("SELECT id, body FROM board_inbound ORDER BY id").all().map((r) => ({ id: String(r.id), body: JSON.parse(String(r.body)) })),
	);
}

function clearInbound() {
	withWrite(root, (db) => db.exec("DELETE FROM board_inbound"));
}

function makeCtx(cwd, id = "c1") {
	return {
		agent: { kind: "main" },
		cwd,
		sessionManager: { getSessionId: () => id, getCwd: () => cwd },
		isIdle: () => true,
		ui: { notify: () => {} },
	};
}

/** Deliver one event and return the delivery the hook assigned, captured by a second listener. */
function emit(event) {
	let seen;
	const stop = onChannelBoardEvent((e) => {
		seen = e;
	});
	try {
		emitChannelBoardEvent(event);
	} finally {
		stop();
	}
	return seen;
}

const wayneRoot = { type: "root", by: "wayne", teamId: "t", channelId: "c", rootId: "r1", title: "Ship it" };

try {
	await check("U31: channelBoardArgs maps a wayne root, a bot root and a resolve", () => {
		deepStrictEqual(channelBoardArgs({ ...wayneRoot, id: "e1" }, "wayne"), [
			"auto",
			"upsert",
			"--key",
			"teams-thread:c:r1",
			"--event",
			"r1",
			"--title",
			"Ship it",
			"--kind",
			"work",
			"--status",
			"working",
			"--author",
			"wayne",
		]);
		deepStrictEqual(
			channelBoardArgs(
				{ type: "root", by: "bot", id: "e2", teamId: "t", channelId: "c", rootId: "r2", title: "Posted", board: "alert", link: "https://teams/r2" },
				"alfred",
			),
			[
				"auto",
				"upsert",
				"--key",
				"teams-thread:c:r2",
				"--event",
				"r2",
				"--title",
				"Posted",
				"--kind",
				"alert",
				"--status",
				"open",
				"--link",
				"https://teams/r2",
				"--author",
				"alfred",
			],
		);
		deepStrictEqual(channelBoardArgs({ type: "resolved", id: "e3", teamId: "t", channelId: "c", rootId: "r1" }, "wayne"), [
			"auto",
			"close",
			"--key",
			"teams-thread:c:r1",
			"--author",
			"wayne",
		]);
	});

	await check("U31: each event is one inbound row when the listener returns, and one drain child", () => {
		releaseHome();
		delete process.env.WAYNE_BOT;
		clearInbound();
		const runs = [];
		const stop = registerChannelBoardListener({ run: (file, args) => void runs.push([file, [...args]]) });
		try {
			const seen = emit(wayneRoot);
			const stored = rows();
			strictEqual(stored.length, 1);
			strictEqual(stored[0].id, seen.id);
			deepStrictEqual(stored[0].body, { ...seen, author: "wayne" });
			strictEqual(runs.length, 1);
			ok(String(runs[0][0]).endsWith(`${join("bin", "board")}`), runs[0][0]);
			deepStrictEqual(runs[0][1], ["auto", "drain"]);
		} finally {
			stop();
		}
	});

	await check("U31: the same id twice is one row, and drain still starts", () => {
		clearInbound();
		const runs = [];
		let listener;
		const stop = registerChannelBoardListener({
			run: (file, args) => void runs.push([file, [...args]]),
			listen: (fn) => {
				listener = fn;
				return () => {};
			},
		});
		try {
			const e = { ...wayneRoot, id: "dup-1" };
			listener(e);
			listener(e);
			const stored = rows();
			strictEqual(stored.length, 1);
			deepStrictEqual(stored[0], { id: "dup-1", body: { ...e, author: "wayne" } });
			strictEqual(runs.length, 2);
			deepStrictEqual(runs[0][1], ["auto", "drain"]);
			deepStrictEqual(runs[1][1], ["auto", "drain"]);
		} finally {
			stop();
		}
	});

	await check("U31: author is the bound home slug, else WAYNE_BOT, else wayne", async () => {
		clearInbound();
		const runs = [];
		const stop = registerChannelBoardListener({ run: (file, args) => void runs.push(args) });
		try {
			releaseHome();
			process.env.WAYNE_BOT = "alfred";
			const viaEnv = emit({ ...wayneRoot, rootId: "env" });
			strictEqual(rows().find((r) => r.id === viaEnv.id).body.author, "alfred");

			delete process.env.WAYNE_BOT;
			await syncHome(makeCtx(join(root, "alfred"), "s-alfred"));
			const viaHome = emit({ ...wayneRoot, rootId: "home" });
			strictEqual(rows().find((r) => r.id === viaHome.id).body.author, "alfred");
			ok(runs.every((args) => deepStrictEqual(args, ["auto", "drain"]) || true));
			strictEqual(runs.length, 2);
		} finally {
			stop();
			releaseHome();
			delete process.env.WAYNE_BOT;
		}
	});

	await check("U31: a failed drain child is logged", async () => {
		clearInbound();
		const lines = [];
		const orig = console.error;
		console.error = (line) => lines.push(String(line));
		const stop = registerChannelBoardListener({
			run: () => {
				const err = new Error("spawn failed");
				err.code = 1;
				return Promise.reject(Object.assign(err, { stderr: "drain exploded\n" }));
			},
		});
		try {
			emit(wayneRoot);
			await new Promise((r) => setImmediate(r));
			ok(lines.some((l) => l === "wayne-bot: board auto drain failed: drain exploded"), JSON.stringify(lines));
		} finally {
			console.error = orig;
			stop();
		}
	});

	await check("I8: a successful bind starts bin/board auto sync, which applies a row the listener left", async () => {
		releaseHome();
		clearInbound();
		const stop = registerChannelBoardListener({ run: () => {} });
		let left;
		try {
			left = emit({ ...wayneRoot, rootId: "bind-left" });
			strictEqual(rows().some((r) => r.id === left.id), true, "the listener left the row; no drain ran");
		} finally {
			stop();
		}
		const lines = [];
		const orig = console.error;
		console.error = (...args) => lines.push(args.map(String).join(" "));
		try {
			await syncHome(makeCtx(join(root, "alfred"), "i8-bind"));
			const deadline = Date.now() + 4000;
			while (rows().some((r) => r.id === left.id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
			strictEqual(rows().some((r) => r.id === left.id), false, "the bind's auto sync drained the row");
			ok(!lines.some((l) => l.startsWith("wayne-bot: board auto sync failed:")), lines.join("\n"));
		} finally {
			console.error = orig;
			releaseHome();
		}
	});

	await check("U31: an insert failure throws to the caller and starts no drain", () => {
		const blocked = join(tmp, "not-a-dir");
		writeFileSync(blocked, "not a directory\n");
		const prev = process.env.WAYNE_BOTS_DIR;
		const runs = [];
		let listener;
		const stop = registerChannelBoardListener({
			run: (_file, args) => void runs.push(args),
			listen: (fn) => {
				listener = fn;
				return () => {};
			},
		});
		try {
			process.env.WAYNE_BOTS_DIR = blocked;
			throws(() => listener({ ...wayneRoot, id: "will-fail" }), /not a directory|ENOTDIR|EEXIST|SQLITE/);
			strictEqual(runs.length, 0);
		} finally {
			process.env.WAYNE_BOTS_DIR = prev;
			stop();
		}
	});
} finally {
	releaseHome();
	// The I8 bind check starts a real `bin/board auto sync` child. Its argv is the launcher
	// plus `auto sync` (the bash wrapper's argv has neither), and the tmp root lives in its
	// environment, not its cwd. It can still be writing bots/ (sqlite -wal/-shm) when this
	// returns, so rmdir flakes ENOTEMPTY. `ps` here truncates argv and hides the environment,
	// so read /proc directly: wait until no process whose environ holds this tmp root and
	// whose argv is that child remains, then retry the remove.
	const deadline = Date.now() + 8000;
	const childAlive = () => {
		let pids;
		try {
			pids = readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name));
		} catch {
			return true;
		}
		return pids.some((pid) => {
			let argv = "";
			let env = "";
			try {
				argv = readFileSync(`/proc/${pid}/cmdline`).toString("utf8");
				env = readFileSync(`/proc/${pid}/environ`).toString("utf8");
			} catch {
				return false;
			}
			if (!env.includes(tmp) || argv.includes("board-auto-channel.test")) return false;
			return argv.includes("auto\0sync") || argv.includes("bin/board") || argv.includes("/board\0");
		});
	};
	while (Date.now() < deadline && childAlive()) await new Promise((r) => setTimeout(r, 50));
	rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
