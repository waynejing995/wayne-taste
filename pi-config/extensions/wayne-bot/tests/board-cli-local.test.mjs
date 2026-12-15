/**
 * U7, U8, U9, U24: the `board` CLI over bin/board — create, list, show, update, comment, validation, the author
 * default, and the wake line after each ring.
 *
 * Runs under `unshare -rn` (the doorbells are abstract sockets). State lives under a mkdtemp root that HOME and
 * WAYNE_BOTS_DIR point at; nothing touches ~/.wayne. Children run through async spawn: this process answers the
 * doorbell test servers while they run.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(dirname(here), "bin", "board");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-cli-local-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { bellName } = await jiti.import("../board/bell.ts");
const { openBoard, wakeDelivered } = await jiti.import("../state/board.ts");

const root = process.env.WAYNE_BOTS_DIR;
for (const slug of ["alfred", "trace-dev"]) {
	mkdirSync(join(root, slug), { recursive: true });
	writeFileSync(join(root, slug, "bot.yaml"), `id: ${slug}-id\nname: ${slug}\n`);
}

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

/** Run bin/board with the given argv; env overrides merge over the test env (WAYNE_BOT is always unset unless given). */
function board(args, { author, env = {} } = {}) {
	const childEnv = { ...process.env, ...env };
	delete childEnv.WAYNE_BOT;
	if (author !== undefined) childEnv.WAYNE_BOT = author;
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { env: childEnv });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
		child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

function counts() {
	const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
	const n = (t) => db.prepare(`SELECT COUNT(*) AS n FROM ${t}`).get().n;
	const out = { cards: n("board_cards"), comments: n("board_comments"), events: n("board_events"), wakes: n("board_wakes") };
	db.close();
	return out;
}

function listen(slug, onConnection) {
	const sockets = new Set();
	const server = net.createServer((c) => {
		sockets.add(c);
		c.on("close", () => sockets.delete(c));
		c.on("error", () => c.destroy());
		onConnection(c);
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(bellName(slug, root), () =>
			resolve({
				async close() {
					for (const s of sockets) s.destroy();
					await new Promise((r) => server.close(() => r()));
				},
			}),
		);
	});
}

try {
	await check("board list --kind bogus rejects on an empty root before opening a board", async () => {
		const empty = join(tmp, "empty-bots");
		const r = await board(["list", "--kind", "bogus"], { env: { WAYNE_BOTS_DIR: empty, HOME: join(tmp, "empty-home") } });
		strictEqual(r.status, 1, r.stdout);
		ok(r.stderr.includes("unknown kind bogus"), r.stderr);
		ok(!r.stdout.includes("no board yet"), r.stdout);
	});

	await check("U7: create, list, comment, show, update, and list --all through bin/board", async () => {
		const create = await board(["create", "T", "--owner", "alfred", "--author", "trace-dev"]);
		strictEqual(create.status, 0, create.stderr);
		deepStrictEqual(create.stdout.trim().split("\n"), ["created #1", "wake alfred: queued (offline)"]);

		const list = await board(["list"]);
		strictEqual(list.stdout.trim(), "#1  open  work  alfred  T");

		const first = await board(["comment", "1", "--author", "trace-dev", "--", "@alfred first"]);
		strictEqual(first.status, 0, first.stderr);
		deepStrictEqual(first.stdout.trim().split("\n"), ["comment #1 on #1", "wake alfred: queued (offline)"]);

		const second = await board(["comment", "1", "--author", "alfred", "--", "second"]);
		strictEqual(second.status, 0, second.stderr);
		strictEqual(second.stdout.trim(), "comment #2 on #1");

		const show = await board(["show", "1"]);
		const lines = show.stdout.split("\n");
		const i1 = lines.findIndex((l) => l.startsWith("#1 trace-dev "));
		const i2 = lines.findIndex((l) => l.startsWith("#2 alfred "));
		ok(i1 >= 0 && i2 > i1, `comments not in order:\n${show.stdout}`);
		ok(lines[i1].endsWith(": @alfred first"), lines[i1]);
		ok(lines[i2].endsWith(": second"), lines[i2]);
		const pending = lines.indexOf("pending wakes:");
		deepStrictEqual(lines.slice(pending + 1, pending + 3), ["alfred (event 1)", "alfred (event 2)"], show.stdout);

		const done = await board(["update", "1", "--status", "done", "--author", "alfred"]);
		strictEqual(done.stdout.trim(), "updated #1");

		strictEqual((await board(["list"])).stdout, "");
		strictEqual((await board(["list", "--all"])).stdout.trim(), "#1  done  work  alfred  T");

		const linked = await board(["update", "1", "--link", "a", "--link", "b"]);
		strictEqual(linked.status, 0, linked.stderr);
		ok((await board(["show", "1"])).stdout.split("\n").includes("links: a, b"));

		const cleared = await board(["update", "1", "--link", ""]);
		strictEqual(cleared.status, 0, cleared.stderr);
		ok((await board(["show", "1"])).stdout.split("\n").includes("links: -"), cleared.stdout);

		const mixed = await board(["update", "1", "--link", "a", "--link", ""]);
		strictEqual(mixed.status, 1, mixed.stdout);
		ok(mixed.stderr.startsWith("Error:"), mixed.stderr);
	});

	await check("U6: --kind/--agent/--pr round-trip; dismissed hides from list unless --all or --status; show prints not-watched lines", async () => {
		const created = await board(["create", "--kind", "decision", "--agent", "a1", "--pr", "o/r#1", "--", "T"]);
		strictEqual(created.status, 0, created.stderr);
		ok(created.stdout.startsWith("created #"), created.stdout);
		const id = created.stdout.match(/created #(\d+)/)[1];
		strictEqual((await board(["list", "--kind", "decision"])).stdout.trim(), `#${id}  open  decision  -  T`);
		const show = (await board(["show", id])).stdout.split("\n");
		ok(show.includes("kind: decision"), show.join("\n"));
		ok(show.includes("agent: a1 (not watched)"), show.join("\n"));
		ok(show.includes("pr: o/r#1 (not watched)"), show.join("\n"));
		const dropped = await board(["update", id, "--status", "dismissed"]);
		strictEqual(dropped.status, 0, dropped.stderr);
		strictEqual((await board(["list"])).stdout.includes(`#${id} `), false);
		ok((await board(["list", "--all"])).stdout.includes(`#${id}  dismissed  decision  -  T`));
		strictEqual((await board(["list", "--status", "dismissed"])).stdout.trim(), `#${id}  dismissed  decision  -  T`);
	});

	await check("U6: show prints watched agent and pr lines; a synced pr_watches row beats a NULL synced_at row", async () => {
		const created = await board(["create", "--agent", "a1", "--pr", "o/r#7", "--", "watched"]);
		strictEqual(created.status, 0, created.stderr);
		const id = created.stdout.match(/created #(\d+)/)[1];
		const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
		try {
			db.prepare("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, ?, ?)").run(
				"alfred",
				"a1",
				0,
				JSON.stringify({ name: "a1", mux: "tern", host: "h", pane: "9", since: "2026-12-10 08:00:00" }),
			);
			const insertPr = db.prepare(
				"INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, pr_state, ci_state, review_verdict, head_sha, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
			);
			insertPr.run("alfred", "o/r", 7, "alfred", "", "2026-12-10 08:00:00", "OPEN", "FAILURE", "critical", "abc", "2026-12-10 09:00:00");
			insertPr.run("trace-dev", "o/r", 7, "trace-dev", "", "2026-12-10 08:00:00", "CLOSED", "SUCCESS", "approve", "def", null);
		} finally {
			db.close();
		}
		const lines = (await board(["show", id])).stdout.split("\n");
		ok(lines.includes("agent: a1 [watched by alfred: mux=tern host=h pane=9 since=2026-12-10 08:00:00]"), lines.join("\n"));
		ok(lines.includes("pr: o/r#7 [OPEN · ci FAILURE · review critical · synced 2026-12-10 09:00:00]"), lines.join("\n"));
	});

	await check("U8: invalid input exits 1 with Error: and writes nothing; update --owner \"\" clears the owner", async () => {
		const before = counts();
		const cases = [
			["create", "T", "--owner", "ghost"],
			["show", "99"],
			["comment", "99", "--", "x"],
			["create", "  "],
		];
		for (const args of cases) {
			const r = await board(args);
			strictEqual(r.status, 1, `${args.join(" ")}: ${r.stdout}`);
			ok(r.stderr.startsWith("Error:"), `${args.join(" ")}: stderr ${r.stderr}`);
		}
		deepStrictEqual(counts(), before);

		const cleared = await board(["update", "1", "--owner", ""]);
		strictEqual(cleared.status, 0, cleared.stderr);
		const show = await board(["show", "1"]);
		ok(show.stdout.split("\n").includes("owner: -"), show.stdout);
	});

	await check("U9: comment author is $WAYNE_BOT, else human; --author overrides both", async () => {
		const authorOf = async (args, opts) => {
			const r = await board(["comment", "1", ...args, "--", "who"], opts);
			strictEqual(r.status, 0, r.stderr);
			const show = await board(["show", "1"]);
			const last = show.stdout.split("\n").filter((l) => /^#\d+ /.test(l) && l.includes(": who")).at(-1);
			return { line: last, args };
		};
		ok((await authorOf([])).line.split(" ")[1] === "human");
		ok((await authorOf([], { author: "trace-dev" })).line.split(" ")[1] === "trace-dev");
		ok((await authorOf(["--author", "alfred"], { author: "trace-dev" })).line.split(" ")[1] === "alfred");
	});

	await check("U3: wait sets needs_you and author hold; show prints held by; update off needs_you clears hold; auto upsert accepts needs_you", async () => {
		const waited = await board(["wait", "1", "--author", "trace-dev", "--", "Need sign-off?"]);
		strictEqual(waited.status, 0, waited.stderr);
		strictEqual(waited.stdout.trim(), "needs_you #1");

		const showWaited = (await board(["show", "1"])).stdout.split("\n");
		ok(showWaited.includes("status: needs_you"), showWaited.join("\n"));
		ok(showWaited.includes("held by: trace-dev"), showWaited.join("\n"));
		ok(showWaited.some((l) => /^#\d+ trace-dev .*: Need sign-off\?$/.test(l)), showWaited.join("\n"));

		const cleared = await board(["update", "1", "--status", "waiting", "--author", "trace-dev"]);
		strictEqual(cleared.status, 0, cleared.stderr);
		const showCleared = (await board(["show", "1"])).stdout.split("\n");
		ok(showCleared.includes("status: waiting"), showCleared.join("\n"));
		ok(!showCleared.some((l) => l.startsWith("held by:")), showCleared.join("\n"));

		const autoOk = await board(["auto", "upsert", "--kind", "decision", "--status", "needs_you", "--key", "u3:auto", "--event", "e1", "--title", "Auto need", "--author", "alfred"]);
		strictEqual(autoOk.status, 0, autoOk.stderr);
		const autoId = autoOk.stdout.match(/auto created #(\d+) u3:auto/)?.[1];
		ok(autoId, autoOk.stdout);
		const showAuto = (await board(["show", autoId])).stdout.split("\n");
		ok(showAuto.includes("status: needs_you"), showAuto.join("\n"));
		ok(showAuto.includes("held by: rule"), showAuto.join("\n"));

		const autoBad = await board(["auto", "upsert", "--kind", "decision", "--status", "done", "--key", "u3:bad", "--event", "e1", "--title", "Bad", "--author", "alfred"]);
		strictEqual(autoBad.status, 1, autoBad.stdout);
		ok(autoBad.stderr.includes("open, working, waiting, or needs_you"), autoBad.stderr);
	});

	await check("U24: a silent doorbell is queued (no answer); a busy reply is queued (busy); a delivered reply is delivered while still pending in the file", async () => {
		const silent = await listen("alfred", () => {});
		try {
			const r = await board(["comment", "1", "--author", "trace-dev", "--", "@alfred silent check"]);
			strictEqual(r.status, 0, r.stderr);
			ok(r.stdout.includes("wake alfred: queued (no answer)"), r.stdout);
		} finally {
			await silent.close();
		}

		const busy = await listen("alfred", (c) => {
			c.once("data", () => c.end('{"state":"busy","delivered":[]}\n'));
		});
		try {
			const r = await board(["comment", "1", "--author", "trace-dev", "--", "@alfred busy check"]);
			strictEqual(r.status, 0, r.stderr);
			ok(r.stdout.includes("wake alfred: queued (busy)"), r.stdout);
		} finally {
			await busy.close();
		}

		let deliveredEventId;
		const delivered = await listen("alfred", (c) => {
			c.once("data", () => {
				const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
				try {
					deliveredEventId = db.prepare("SELECT MAX(id) AS id FROM board_events").get().id;
				} finally {
					db.close();
				}
				c.end(`${JSON.stringify({ state: "delivered", delivered: [deliveredEventId] })}\n`);
			});
		});
		try {
			const r = await board(["comment", "1", "--author", "trace-dev", "--", "@alfred delivered check"]);
			strictEqual(r.status, 0, r.stderr);
			ok(r.stdout.includes("wake alfred: delivered"), r.stdout);
			const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
			try {
				strictEqual(wakeDelivered(db, deliveredEventId, "alfred"), false);
			} finally {
				db.close();
			}
		} finally {
			await delivered.close();
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
