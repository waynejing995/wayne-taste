/**
 * U31 (I8): the channel-board listener inserts one `board_inbound` row before it returns and starts
 * `bin/board auto drain`; a failed drain child is logged; an insert failure throws to the caller.
 * Author is the bound home slug, else `WAYNE_BOT ?? "wayne"`. F2: a bind drains, never synces the live
 * board. F5: one listener per process (slot; reload replaces, not stacks).
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto-channel.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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
const { registerChannelBoardListener } = await jiti.import("../bots/channel-board.ts");
const { onChannelBoardEvent, emitChannelBoardEvent } = await jiti.import("pi-ext-m365/channel-hooks");
const { withRead, withWrite } = await jiti.import("../state/db.ts");
const { syncHome, releaseHome, configureHome } = await jiti.import("../bots/home.ts");
const { settleBoardAuto } = await jiti.import("../bots/board-auto-child.ts");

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
			ok(String(runs[0][0]).endsWith(`${join("bin", "wb")}`), runs[0][0]);
			deepStrictEqual(runs[0][1], ["board", "auto", "drain"]);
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
			deepStrictEqual(runs[0][1], ["board", "auto", "drain"]);
			deepStrictEqual(runs[1][1], ["board", "auto", "drain"]);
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
			ok(runs.every((args) => {
				deepStrictEqual(args, ["board", "auto", "drain"]);
				return true;
			}));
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

	await check("F2: a successful bind starts bin/board auto drain, not sync", async () => {
		releaseHome();
		clearInbound();
		// A live ask-wayne row: sync would give it a card at bind; drain must not.
		withWrite(root, (db) =>
			db.prepare(
				"INSERT INTO inbox_rows (bot_slug, id, key, subject, first_seen, source, tag, action, state, owner, note, link, archived, archive_seq) VALUES (?, ?, ?, ?, '2026-01-01T00:00:00.000Z', 'test', ?, 'do', 'open', ?, '', '', 0, NULL)",
			).run("alfred", 1, "ask:f2", "Ship it?", "ask-wayne", "alfred"),
		);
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
			await syncHome(makeCtx(join(root, "alfred"), "f2-bind"));
			const deadline = Date.now() + 4000;
			while (rows().some((r) => r.id === left.id) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
			strictEqual(rows().some((r) => r.id === left.id), false, "the bind's auto drain applied the row");
			await settleBoardAuto();
			const cards = withRead(root, [], (db) => db.prepare("SELECT source_key FROM board_cards").all().map((r) => String(r.source_key)));
			ok(cards.includes("teams-thread:c:bind-left"), JSON.stringify(cards));
			strictEqual(cards.includes("inbox-row:alfred:1"), false, "drain must not turn the live ask-wayne row into a card");
			ok(!lines.some((l) => l.startsWith("wayne-bot: board auto drain failed:")), lines.join("\n"));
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

	await check("F5: registering three times leaves one listener; one event writes one board_inbound row and starts one drain", () => {
		releaseHome();
		clearInbound();
		const runs = [];
		const stops = [];
		const slot = Symbol.for("wayne-bot.channelBoardListener");
		try {
			for (let i = 0; i < 3; i++) stops.push(registerChannelBoardListener({ run: (_file, args) => void runs.push([...args]) }));
			const seen = emit(wayneRoot);
			const stored = rows();
			strictEqual(stored.length, 1);
			strictEqual(stored[0].id, seen.id);
			strictEqual(runs.length, 1, JSON.stringify(runs));
			deepStrictEqual(runs[0], ["board", "auto", "drain"]);
			for (const stop of stops) stop();
			strictEqual(globalThis[slot], undefined, "the last unsubscribe clears the process slot");
			emit({ ...wayneRoot, rootId: "after-stop" });
			strictEqual(rows().some((r) => r.body.rootId === "after-stop"), false, "no listener remains after unsubscribe");
		} finally {
			for (const stop of stops) stop();
		}
	});
} finally {
	releaseHome();
	await settleBoardAuto();
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
