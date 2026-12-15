/**
 * U28 (I13): the card-wake path end to end over the real CLI, real SQLite, real fire and `drainWakes`,
 * the real bridge, and a real `bin/wb daemon run`.
 *
 * E1 (goal walk over the CLI, fire, and drain), E2 (a v3 database built from base commit 4c02f40 migrates
 * through `bin/wb board ls --all`), E3 (done or dismissed disarms), E4 (a cron advances once and never
 * backfills), E6 (CLI wake fields), E7 (the bridge `update` verb), E8 (fire and delivery are idempotent
 * across a restart), and E20 (the daemon fires a one-shot wake on its own tick).
 *
 * Everything lives under one mkdtemp root that HOME, WAYNE_BOTS_DIR and WAYNE_BOT_PEERS_DIR point at.
 * Nothing touches ~/.wayne, the live wayne-botd, or the live bridge.
 *
 *   WAYNE_BOTS_DIR=$(mktemp -d) node tests/board-wake-e2e.test.mjs
 */
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

// Inside `unshare -rn` the loopback interface starts DOWN: binding works but connects fail.
if (!networkInterfaces().lo) execFileSync("ip", ["link", "set", "lo", "up"]);

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const WB = join(PKG, "bin", "wb");
const BOARD = join(PKG, "bin", "board");
const BOT = join(PKG, "bin", "bot");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-wake-e2e-"));
const home = join(tmp, "home");
const root = join(tmp, "bots");
const peers = join(tmp, "peers");
for (const d of [home, root, peers]) mkdirSync(d, { recursive: true });
process.env.HOME = home;
process.env.WAYNE_BOTS_DIR = root;
process.env.WAYNE_BOT_PEERS_DIR = peers;
process.env.TZ = "Asia/Shanghai";
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;
delete process.env.WAYNE_INBOX_DIR;

// One environment for every child: an explicit bots root, a private peers dir, and a private HOME.
const childEnv = (extra = {}) => {
	const env = { ...process.env, HOME: home, WAYNE_BOTS_DIR: root, WAYNE_BOT_PEERS_DIR: peers, TZ: "Asia/Shanghai", ...extra };
	delete env.WAYNE_BOT;
	delete env.WAYNE_BOT_INBOX;
	delete env.WAYNE_INBOX_DIR;
	return env;
};

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { fireDueCardWakes, openBoard } = await jiti.import("../state/board.ts");
const { drainWakes, wakeIdsInBranch } = await jiti.import("../board/wake.ts");
const { nextCronSlot } = await jiti.import("../board/wake-time.ts");
const { serveBridge, spawnBoard } = await jiti.import("../remote/bridge.ts");
const { newToken, storeTokenHash } = await jiti.import("../remote/tokens.ts");
const { SCHEMA_VERSION } = await jiti.import("../state/db.ts");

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

/** Run a `bin/*` script synchronously under the isolated environment. */
function run(bin, args, extraEnv = {}) {
	return spawnSync(bin, args, { encoding: "utf8", env: childEnv(extraEnv) });
}
const wb = (args, extraEnv) => run(WB, args, extraEnv);
const board = (args) => run(BOARD, args);

/** Open the board, run `fn`, close it. Each call reads the file as the CLI left it. */
function withDb(fn) {
	const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
	if (!db) throw new Error("board file missing");
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

const CRON_NEXT = (cron, after) => nextCronSlot(cron, after);

/** A fire at `now` with the real `fireDueCardWakes` and the real cron resolver. */
function fireAt(at) {
	return withDb((db) => fireDueCardWakes(db, at, CRON_NEXT, "alfred"));
}

/** The real `drainWakes` with a capturing send; the branch is the list of sent messages. */
function drainOnce({ branch, sent, send }) {
	return withDb((db) =>
		drainWakes(db, "alfred", send, sent, () => wakeIdsInBranch(branch)),
	);
}

function eventCountOf(kind, cardId) {
	return withDb((db) => db.prepare("SELECT COUNT(*) AS n FROM board_events WHERE kind = ? AND card_id = ?").get(kind, cardId).n);
}

const SEED_BOTS = ["alfred", "ops", "trace-dev"];

try {
	for (const slug of SEED_BOTS) {
		const r = run(BOT, ["new", slug]);
		strictEqual(r.status, 0, `bin/bot new ${slug}: ${r.stderr}`);
	}

	await check("E1: a card's wake goes from the CLI to the outbox exactly once, and clears after", async () => {
		const created = board(["create", "Deploy window", "--owner", "alfred", "--author", "ops"]);
		strictEqual(created.status, 0, created.stderr);
		strictEqual(created.stdout.trimEnd(), "created #1\nwake alfred: queued (offline)");

		const set = wb(["board", "update", "1", "--wake-at", "+1m", "--wake-note", "check prod /health", "--author", "ops"]);
		strictEqual(set.status, 0, set.stderr);
		match(set.stdout, /updated #1/);

		const first = wb(["board", "show", "1"]);
		strictEqual(first.status, 0, first.stderr);
		match(first.stdout, /^wake: \d{4}-\d{2}-\d{2} \d{2}:\d{2}$/m);
		ok(first.stdout.includes("wake note: check prod /health"), first.stdout);

		const sent = new Set();
		const branch = [];
		const messages = [];
		const send = (message, options) => {
			messages.push({ message, options });
			branch.push(message);
		};

		const fired = fireAt(new Date(Date.now() + 61_000));
		deepStrictEqual(fired.failed, []);
		strictEqual(fired.fired.length, 1, JSON.stringify(fired));
		strictEqual(fired.fired[0].cardId, 1);
		strictEqual(fired.fired[0].target, "alfred");

		const drained = drainOnce({ branch, sent, send });
		strictEqual(drained.state, "delivered", JSON.stringify(drained));
		strictEqual(messages.length, 1);
		strictEqual(messages[0].message.customType, "board-wake");
		strictEqual(messages[0].options.triggerTurn, true);
		match(messages[0].message.content, /scheduled wake \(due \d{2}:\d{2}\): "check prod \/health"/);

		const second = wb(["board", "show", "1"]);
		ok(second.stdout.includes("wake: -"), second.stdout);
		strictEqual(eventCountOf("scheduled_wake", 1), 1);
	});

	await check("E2: a v3 database from base commit 4c02f40 migrates through v4 to v5 in place through bin/wb board ls --all", async () => {
		const baseRoot = join(tmp, "base");
		mkdirSync(baseRoot, { recursive: true });
		const repoRoot = join(PKG, "..", "..", "..");
		const archive = execFileSync("git", ["archive", "4c02f40", "pi-config/extensions/wayne-bot"], {
			cwd: repoRoot,
			encoding: "buffer",
			maxBuffer: 64 << 20,
		});
		execFileSync("tar", ["-x", "-C", baseRoot], { input: archive });
		const basePkg = join(baseRoot, "pi-config", "extensions", "wayne-bot");
		execFileSync("ln", ["-s", join(PKG, "node_modules"), join(basePkg, "node_modules")]);

		const fixtureRoot = join(tmp, "v3-bots");
		const fixtureHome = join(tmp, "v3-home");
		mkdirSync(fixtureHome, { recursive: true });
		const baseEnv = { ...process.env, HOME: fixtureHome, WAYNE_BOTS_DIR: fixtureRoot, TZ: "Asia/Shanghai" };
		delete baseEnv.WAYNE_BOT;
		delete baseEnv.WAYNE_BOT_INBOX;
		delete baseEnv.WAYNE_INBOX_DIR;
		const baseBin = (name, args) => spawnSync(join(basePkg, "bin", name), args, { encoding: "utf8", env: baseEnv });

		for (const slug of ["alfred", "ops"]) strictEqual(baseBin("bot", ["new", slug]).status, 0);
		for (const [title, status, owner] of [
			["v3 open", "open", "alfred"],
			["v3 working", "working", null],
			["v3 waiting", "waiting", null],
			["v3 done", "done", null],
			["v3 dismissed", "dismissed", null],
		]) {
			const args = ["create", title, "--author", "ops"];
			if (owner) args.push("--owner", owner);
			const created = baseBin("board", args);
			strictEqual(created.status, 0, created.stderr);
			if (status !== "open") {
				const id = /created #(\d+)/.exec(created.stdout)[1];
				strictEqual(baseBin("board", ["update", id, "--status", status, "--author", "ops"]).status, 0);
			}
		}
		strictEqual(baseBin("board", ["comment", "1", "first comment", "--author", "ops"]).status, 0);

		const dbPath = join(fixtureRoot, "wayne-bot.sqlite");
		{
			const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
			const db = new DatabaseSync(dbPath);
			try {
				db.prepare("UPDATE board_wakes SET delivered_at = ? WHERE id = (SELECT MIN(id) FROM board_wakes)").run(new Date(0).toISOString());
			} finally {
				db.close();
			}
		}
		const before = (() => {
			const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
			const db = new DatabaseSync(dbPath);
			try {
				const cards = db.prepare("SELECT id, title, status FROM board_cards ORDER BY id").all();
				const comments = db.prepare("SELECT id, card_id, author, body FROM board_comments ORDER BY id").all();
				const wakes = db.prepare("SELECT id, event_id, target_bot, delivered_at FROM board_wakes ORDER BY id").all();
				return { cards, comments, wakes, version: db.prepare("PRAGMA user_version").get().user_version };
			} finally {
				db.close();
			}
		})();
		strictEqual(before.version, 3);
		strictEqual(before.cards.length, 5);
		strictEqual(before.comments.length, 1);
		ok(before.wakes.length >= 2, "the v3 fixture must carry delivered and pending wakes");
		ok(before.wakes.some((w) => w.delivered_at !== null), "the v3 fixture must carry a delivered wake");
		ok(before.wakes.some((w) => w.delivered_at === null), "the v3 fixture must carry a pending wake");

		const migrated = wb(["board", "ls", "--all"], { HOME: fixtureHome, WAYNE_BOTS_DIR: fixtureRoot });
		strictEqual(migrated.status, 0, migrated.stderr);
		const after = (() => {
			const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
			const db = new DatabaseSync(dbPath);
			try {
				return {
					cards: db.prepare("SELECT id, title, status FROM board_cards ORDER BY id").all(),
					comments: db.prepare("SELECT id, card_id, author, body FROM board_comments ORDER BY id").all(),
					wakes: db.prepare("SELECT id, event_id, target_bot, delivered_at FROM board_wakes ORDER BY id").all(),
					version: db.prepare("PRAGMA user_version").get().user_version,
					objects: db.prepare("SELECT name FROM sqlite_master WHERE type IN ('index', 'trigger') AND name IN ('board_cards_wake_due', 'board_cards_wake_disarm', 'board_cards_wake_settle') ORDER BY name").all().map((r) => r.name),
				};
			} finally {
				db.close();
			}
		})();
		strictEqual(after.version, SCHEMA_VERSION);
		deepStrictEqual(
			after.cards,
			before.cards.map((card) =>
				card.status === "waiting"
					? Object.assign(Object.create(Object.getPrototypeOf(card)), card, { status: "needs_you" })
					: card,
			),
		);
		deepStrictEqual(after.comments, before.comments);
		deepStrictEqual(after.wakes, before.wakes);
		deepStrictEqual(after.objects, ["board_cards_wake_disarm", "board_cards_wake_due", "board_cards_wake_settle"]);
		for (let id = 1; id <= 5; id++) {
			const shown = wb(["board", "show", String(id)], { HOME: fixtureHome, WAYNE_BOTS_DIR: fixtureRoot });
			strictEqual(shown.status, 0, shown.stderr);
			ok(shown.stdout.includes("wake: -"), shown.stdout);
		}
	});

	await check("E3: moving a card to done disarms its wake, and reopening does not re-arm", async () => {
		const set = wb(["board", "update", "1", "--wake-cron", "*/5 * * * *", "--wake-note", "poll CI", "--author", "ops"]);
		strictEqual(set.status, 0, set.stderr);
		const done = board(["update", "1", "--status", "done", "--author", "ops"]);
		strictEqual(done.status, 0, done.stderr);
		const shown = wb(["board", "show", "1"]);
		ok(shown.stdout.includes("wake: -"), shown.stdout);
		ok(!shown.stdout.includes("wake note:"), shown.stdout);
		const reopened = board(["update", "1", "--status", "open", "--author", "ops"]);
		strictEqual(reopened.status, 0, reopened.stderr);
		ok(wb(["board", "show", "1"]).stdout.includes("wake: -"));
		const before = eventCountOf("scheduled_wake", 1);
		fireAt(new Date(Date.now() + 86_400_000));
		strictEqual(eventCountOf("scheduled_wake", 1), before, "a disarmed card must not fire");
	});

	await check("E4: a recurring wake advances past now and never fires a backlog", async () => {
		const created = board(["create", "Poll", "--owner", "alfred", "--author", "ops"]);
		strictEqual(created.status, 0, created.stderr);
		const id = Number(/#(\d+)/.exec(created.stdout)[1]);
		const set = wb(["board", "update", String(id), "--wake-cron", "*/10 * * * *", "--author", "ops"]);
		strictEqual(set.status, 0, set.stderr);
		// Put "one day later" safely between */10 slots: a 30-second replay must not cross the next slot.
		const baseDate = new Date(Date.now() + 24 * 3600_000);
		const minute = baseDate.getMinutes();
		baseDate.setMinutes(Math.floor(minute / 10) * 10 + (minute % 10 < 5 ? 5 : 15), 0, 0);
		const base = baseDate.getTime();
		fireAt(new Date(base));
		fireAt(new Date(base));
		fireAt(new Date(base + 30_000));
		strictEqual(eventCountOf("scheduled_wake", id), 1, "exactly one fire for the one slot");
		const shown = wb(["board", "show", String(id)]).stdout;
		const m = /wake: (\d{4}-\d{2}-\d{2} \d{2}:\d{2})/.exec(shown);
		ok(m, shown);
		const next = new Date(m[1].replace(" ", "T") + ":00+08:00").getTime();
		ok(next > base, `next wake ${next} must be after now+24h ${base}`);
		ok(next <= base + 10 * 60_000, `next wake ${next} must be at most 10 minutes after now+24h`);
	});

	await check("E6: CLI cron wake prints its line, lists in ls, and --wake-clear removes it", async () => {
		const created = board(["create", "Nightly", "--owner", "alfred", "--author", "ops"]);
		strictEqual(created.status, 0, created.stderr);
		const id = Number(/#(\d+)/.exec(created.stdout)[1]);
		const set = wb(["board", "update", String(id), "--wake-cron", "0 9 * * 1-5", "--wake-note", "nightly CI", "--author", "ops"]);
		strictEqual(set.status, 0, set.stderr);
		ok(set.stdout.includes(`updated #${id}`), set.stdout);
		match(set.stdout, /^wake \d{4}-\d{2}-\d{2} 09:00 \(cron 0 9 \* \* 1-5\)$/m);
		ok(!set.stdout.includes("wake alfred:"), set.stdout);

		const listed = board(["ls"]).stdout;
		match(listed, new RegExp(`#${id} .*wake \\d{2}-\\d{2} 09:00 \\(cron\\)`));

		const clear = wb(["board", "update", String(id), "--wake-clear", "--author", "ops"]);
		strictEqual(clear.status, 0, clear.stderr);
		ok(clear.stdout.includes("wake cleared"), clear.stdout);
		ok(wb(["board", "show", String(id)]).stdout.includes("wake: -"));
	});

	await check("E8: fire and delivery are idempotent across a restart: one send, delivered_at set", async () => {
		const created = board(["create", "Restart me", "--owner", "alfred", "--author", "ops"]);
		strictEqual(created.status, 0, created.stderr);
		const id = Number(/#(\d+)/.exec(created.stdout)[1]);
		const set = wb(["board", "update", String(id), "--wake-at", "+1m", "--wake-note", "resume", "--author", "ops"]);
		strictEqual(set.status, 0, set.stderr);

		const fired = fireAt(new Date(Date.now() + 61_000));
		strictEqual(fired.fired.filter((f) => f.cardId === id).length, 1);

		const branch = [];
		const messages = [];
		const send = (message, options) => {
			messages.push({ message, options });
			branch.push(message);
		};
		const first = drainOnce({ branch, sent: new Set(), send });
		strictEqual(first.state, "delivered");
		// The session branch holds the message the first drain wrote, so the restarted drain only acks.
		const restarted = drainOnce({ branch, sent: new Set(), send });
		strictEqual(restarted.state, "idle-empty");
		strictEqual(messages.length, 1, `the capturing send must be called exactly once, got ${messages.length}`);
		const deliveredAt = withDb((db) => db.prepare("SELECT delivered_at FROM board_wakes WHERE card_id = ?").get(id)?.delivered_at);
		ok(deliveredAt, "the wake row must have delivered_at set");
	});

	await check("E7: a bridge update sets the wake and a show returns it", async () => {
		const token = newToken();
		storeTokenHash("lap", token, root);
		const srv = await serveBridge({
			port: 0,
			deps: {
				runner: spawnBoard,
				root,
				bots: () => new Set(SEED_BOTS),
				log: () => {},
			},
		});
		try {
			const created = board(["create", "Deploy", "--owner", "alfred", "--author", "ops"]);
			strictEqual(created.status, 0, created.stderr);
			const id = Number(/#(\d+)/.exec(created.stdout)[1]);
			const post = async (path, body) => {
				const res = await fetch(`http://127.0.0.1:${srv.port}${path}`, {
					method: "POST",
					headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				return { status: res.status, json: await res.json() };
			};
			// The route names the verb; the body carries only the fields. A `verb` key is refused as an unknown field.
			const up = await post("/v1/update", { id, wakeAt: "+2h", wakeNote: "check deploy" });
			strictEqual(up.status, 200, JSON.stringify(up.json));
			ok(up.json.stdout.includes(`updated #${id}`), JSON.stringify(up.json));
			match(up.json.stdout, /^wake \d{4}-\d{2}-\d{2} \d{2}:\d{2}/m);
			const sh = await post("/v1/show", { id });
			strictEqual(sh.status, 200, JSON.stringify(sh.json));
			ok(sh.json.stdout.includes("wake: "), sh.json.stdout);
			ok(sh.json.stdout.includes("wake note: check deploy"), sh.json.stdout);
		} finally {
			await srv.close();
		}
	});

	await check("E20: a real `bin/wb daemon run` fires a one-shot wake on its own tick and logs it", async () => {
		const created = board(["create", "Daemon wake", "--owner", "alfred", "--author", "ops"]);
		strictEqual(created.status, 0, created.stderr);
		const id = Number(/#(\d+)/.exec(created.stdout)[1]);
		const set = wb(["board", "update", String(id), "--wake-at", "+1m", "--wake-note", "check prod /health", "--author", "ops"]);
		strictEqual(set.status, 0, set.stderr);

		const daemon = spawn(WB, ["daemon", "run"], { env: childEnv(), stdio: ["ignore", "pipe", "pipe"] });
		let stderr = "";
		daemon.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
		let stdout = "";
		daemon.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
		try {
			const ready = Date.now() + 30_000;
			while (!stderr.includes("start pid=") && Date.now() < ready) await new Promise((r) => setTimeout(r, 50));
			ok(stderr.includes("start pid="), `daemon did not start:\n${stderr}\n${stdout}`);

			const deadline = Date.now() + 120_000;
			while (!stderr.includes(`wake #${id} → alfred (one-shot)`) && Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 500));
			}
			ok(stderr.includes(`wake #${id} → alfred (one-shot)`), `daemon log has no one-shot wake line:\n${stderr}`);

			const shown = wb(["board", "show", String(id)]);
			ok(shown.stdout.includes("wake: -"), shown.stdout);
			match(shown.stdout, /pending wakes:\n alfred \(event \d+\)|pending wakes:\nalfred \(event \d+\)/);
		} finally {
			daemon.kill("SIGTERM");
			await new Promise((resolve) => {
				const t = setTimeout(() => {
					daemon.kill("SIGKILL");
					resolve();
				}, 10_000);
				daemon.once("close", () => {
					clearTimeout(t);
					resolve();
				});
			});
		}
		const left = spawnSync("pgrep", ["-f", root], { encoding: "utf8" });
		strictEqual(left.stdout.trim(), "", `daemon children still running for ${root}: ${left.stdout}`);
	});
} finally {
	try {
		rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
	} catch (e) {
		failed++;
		console.log(`FAIL teardown: could not remove ${tmp}: ${e.message}`);
	}
}

process.exit(failed === 0 ? 0 : 1);
