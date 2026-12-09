/**
 * U37, U38 (I10, R9): every tombstoned legacy path breaks the base build the way the base build opens it
 * (DatabaseSync, JSON.parse, the session-push integer parser), and the frozen Wave 1 `inbox/cli/db.ts` of faa565d
 * (inbox/tests/fixtures/wave1-db.ts) throws on a migrated inbox.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) unshare -rn node tests/state-fence.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const wave1 = await jiti.import("../inbox/tests/fixtures/wave1-db.ts");
const { formatTsv, InboxError, ledgerLockWaitMs, withLock } = await jiti.import("../inbox/cli/ledger.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { getCursor } = await jiti.import("../state/cursors.ts");
const { withRead } = await jiti.import("../state/db.ts");
const { ensureBotImported, importLegacyBoard, tombstoneLine } = await jiti.import("../state/legacy-import.ts");
const { readLive } = await jiti.import("../state/rows.ts");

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

const row = (o) => ({
	id: "1",
	key: "k",
	subject: "subject",
	first_seen: "2026-12-09 10:00",
	source: "test",
	tag: "test",
	action: "notify",
	state: "open",
	owner: "wayne",
	note: "",
	link: "",
	...o,
});

const LEGACY_BOARD_SCHEMA = `
CREATE TABLE cards (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'open',
	owner TEXT,
	watchers TEXT NOT NULL DEFAULT '[]',
	links TEXT NOT NULL DEFAULT '[]',
	summary TEXT NOT NULL DEFAULT '',
	created_by TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE comments (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	card_id INTEGER NOT NULL REFERENCES cards(id),
	author TEXT NOT NULL,
	body TEXT NOT NULL,
	mentions TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL
);
CREATE TABLE board_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	card_id INTEGER NOT NULL REFERENCES cards(id),
	kind TEXT NOT NULL,
	actor TEXT NOT NULL,
	comment_id INTEGER REFERENCES comments(id),
	payload TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL
);
CREATE TABLE wakes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	event_id INTEGER NOT NULL REFERENCES board_events(id),
	target_bot TEXT NOT NULL,
	card_id INTEGER NOT NULL REFERENCES cards(id),
	created_at TEXT NOT NULL,
	delivered_at TEXT,
	UNIQUE (event_id, target_bot)
);
`;

/** A legacy `<root>/board.sqlite` in WAL mode with one card, so the board import has real work. */
function seedLegacyBoard(root) {
	const file = join(root, "board.sqlite");
	const db = new DatabaseSync(file);
	db.exec("PRAGMA journal_mode=WAL");
	db.exec(LEGACY_BOARD_SCHEMA);
	db.prepare("INSERT INTO cards (title, status, owner, created_by, created_at, updated_at) VALUES (?, 'open', ?, ?, ?, ?)").run(
		"Card one",
		"alfred",
		"wayne",
		"2026-12-01T00:00:00.000Z",
		"2026-12-01T00:00:00.000Z",
	);
	db.close();
	return file;
}

/** The base build opens a cursor file's bytes as a row id the way inbox/delivery.ts does: a whole number, or it throws. */
function parseSessionPushId(text, file) {
	const n = Number(text.trim());
	if (!Number.isInteger(n) || n < 0) throw new Error(`${file} does not hold a row id`);
	return n;
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-state-fence-"));
try {
	const root = join(tmp, "bots");
	const bot = makeBot(root, "alfred");
	mkdirSync(bot.inbox, { recursive: true });
	const store = openStore(bot.inbox, "alfred", root);

	// The live shape at deploy time: a Wave 1 inbox (WAL inbox.sqlite, TSV tombstones), thens.json, cursor files,
	// and a legacy board under the root.
	writeFileSync(join(bot.inbox, "ledger.tsv"), formatTsv([row({ id: "1", key: "a" })]));
	writeFileSync(join(bot.inbox, "archive.tsv"), formatTsv([row({ id: "2", key: "b", state: "done" })]));
	wave1.readLive(store);
	writeFileSync(join(bot.inbox, "thens.json"), `${JSON.stringify([{ row: "1", n: 1, when: "at:2026-12-10 10:00", action: "check" }])}\n`);
	mkdirSync(join(bot.inbox, "cursors"));
	writeFileSync(join(bot.inbox, "cursors", "agents.json"), JSON.stringify({ watches: {} }));
	writeFileSync(join(bot.inbox, "cursors", "agent-events.json"), JSON.stringify({ seq: 5 }));
	writeFileSync(join(bot.inbox, "cursors", "github.json"), JSON.stringify({ version: 1, prs: {}, events: {} }));
	writeFileSync(join(bot.inbox, "cursors", "session-push.id"), "42\n");
	const legacyBoard = seedLegacyBoard(root);

	// The one-time import fences every source and the board.
	ensureBotImported(store);
	importLegacyBoard(root);

	await check("U37: every source holds a Wave 2 tombstone and a .migrated link after the import", () => {
		for (const file of [
			join(bot.inbox, "inbox.sqlite"),
			join(bot.inbox, "thens.json"),
			join(bot.inbox, "cursors", "agents.json"),
			join(bot.inbox, "cursors", "github.json"),
			join(bot.inbox, "cursors", "session-push.id"),
			legacyBoard,
		]) {
			strictEqual(readFileSync(file, "utf8"), `${tombstoneLine(file.split("/").pop())}\n`, `${file} is not a tombstone`);
			ok(existsSync(`${file}.migrated`), `${file}.migrated is missing`);
		}
	});

	await check("U37: DatabaseSync on the tombstoned inbox.sqlite and board.sqlite throws 'file is not a database'", () => {
		for (const file of [join(bot.inbox, "inbox.sqlite"), legacyBoard]) {
			throws(
				() => {
					const db = new DatabaseSync(file);
					db.prepare("SELECT count(*) AS n FROM rows").get();
					db.close();
			},
				/file is not a database/,
				`${file} did not break the base build's open`,
			);
		}
	});

	await check("U37: JSON.parse on the tombstoned thens.json throws, and the session-push integer parse rejects the line", () => {
		throws(() => JSON.parse(readFileSync(join(bot.inbox, "thens.json"), "utf8")), SyntaxError);
		const pushFile = join(bot.inbox, "cursors", "session-push.id");
		const line = readFileSync(pushFile, "utf8");
		strictEqual(Number.isInteger(Number(line)), false, "the tombstone parsed as a row id");
		throws(() => parseSessionPushId(line, pushFile), /does not hold a row id/);
	});

	await check("U38: the frozen faa565d inbox/cli/db.ts throws on the migrated inbox (openFast path on every verb)", () => {
		for (const fn of [
			() => wave1.readLive(store),
			() => wave1.readArchive(store),
			() => wave1.search(store, { terms: ["a"], month: undefined, state: "all", limit: 10 }),
		])
			throws(fn, /file is not a database/, "the base build's read did not fail on the tombstone");
	});

	await check("U38: a copy of faa565d's openFenced entry throws on the tombstoned inbox.sqlite too", () => {
		// wave1-db.ts is faa565d's db.ts verbatim, but openFenced is not exported: the same first steps (openConn with
		// the lock wait, then PRAGMA journal_mode=WAL) run here. connect() reaches openFast first when the file exists;
		// this drives what a tombstone would do to the fenced path itself.
		const file = join(bot.inbox, "inbox.sqlite");
		const openConn = () => {
			const db = openSqlite(file);
			db.exec(`PRAGMA busy_timeout=${ledgerLockWaitMs()}`);
			db.exec("PRAGMA synchronous=NORMAL");
			return db;
		};
		throws(() => {
			const db = openConn();
			try {
				db.exec("PRAGMA journal_mode=WAL");
			} finally {
				db.close();
			}
		}, /file is not a database/);
		// And the slow path is only taken under the base build's ledger.tsv.lock.
		let ran = false;
		withLock(join(bot.inbox, "ledger.tsv.lock"), ledgerLockWaitMs(), () => {
			ran = true;
		});
		strictEqual(ran, true, "the lock copy did not run");
	});

	await check("U38: the import is complete: fenced_at set for every kind and the board recorded", () => {
		const kinds = withRead(root, [], (db) => db.prepare("SELECT kind, fenced_at FROM bot_imports WHERE bot_slug = ?").all("alfred"));
		strictEqual(kinds.length, 6, `expected 6 imported kinds, got ${JSON.stringify(kinds)}`);
		ok(kinds.every((k) => k.fenced_at !== null), "a kind was left unfenced");
		const board = withRead(root, undefined, (db) => db.prepare("SELECT v FROM meta WHERE k = 'board_import'").get()?.v);
		ok(board, "the board import was not recorded");
	});

	await check("D26: base build blind cursor write self-heals to .stray-* with warning and keeps DB cursors; rewritten thens.json still throws", () => {
		const atomicWrite = (target, content) => {
			const tmpFile = `${target}.${process.pid}.tmp`;
			writeFileSync(tmpFile, content);
			renameSync(tmpFile, target);
		};
		const evFile = join(bot.inbox, "cursors", "agent-events.json");
		const pushFile = join(bot.inbox, "cursors", "session-push.id");
		const strayEvBytes = `${JSON.stringify({ seq: 99 })}\n`;
		const strayPushBytes = "100\n";
		atomicWrite(evFile, strayEvBytes);
		atomicWrite(pushFile, strayPushBytes);

		const origWrite = process.stderr.write;
		let stderr = "";
		process.stderr.write = (chunk, ...rest) => {
			stderr += typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8");
			return origWrite.call(process.stderr, chunk, ...rest);
		};
		let liveRows;
		try {
			liveRows = readLive(store);
		} finally {
			process.stderr.write = origWrite;
		}
		strictEqual(liveRows.length, 1);

		const files = readdirSync(join(bot.inbox, "cursors"));
		const evStray = files.find((f) => f.startsWith("agent-events.json.stray-"));
		const pushStray = files.find((f) => f.startsWith("session-push.id.stray-"));
		ok(evStray, `expected agent-events.json.stray-*, got ${JSON.stringify(files)}`);
		ok(pushStray, `expected session-push.id.stray-*, got ${JSON.stringify(files)}`);
		strictEqual(readFileSync(join(bot.inbox, "cursors", evStray), "utf8"), strayEvBytes);
		strictEqual(readFileSync(join(bot.inbox, "cursors", pushStray), "utf8"), strayPushBytes);

		strictEqual(readFileSync(evFile, "utf8"), `${tombstoneLine("agent-events.json")}\n`);
		strictEqual(readFileSync(pushFile, "utf8"), `${tombstoneLine("session-push.id")}\n`);

		ok(stderr.includes(`warning: ${evFile} was rewritten by an older wayne-bot build after the import; kept as ${join(bot.inbox, "cursors", evStray)}; the database keeps the imported cursor`), stderr);
		ok(stderr.includes(`warning: ${pushFile} was rewritten by an older wayne-bot build after the import; kept as ${join(bot.inbox, "cursors", pushStray)}; the database keeps the imported cursor`), stderr);

		deepStrictEqual(getCursor(store, "agent-events"), { seq: 5 });
		strictEqual(getCursor(store, "session-push"), 42);

		// Non-cursor source (thens.json) rewritten after the fence still throws.
		atomicWrite(join(bot.inbox, "thens.json"), "[]\n");
		throws(
			() => readLive(store),
			(e) => e instanceof InboxError && e.message.includes("thens.json") && e.message.includes("rewritten by an older wayne-bot build"),
		);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
