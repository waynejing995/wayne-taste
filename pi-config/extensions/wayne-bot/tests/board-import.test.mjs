/**
 * U7, U41 (I3): legacy `board.sqlite` one-time import into `wayne-bot.sqlite` and crash-safe fence.
 *
 * State lives under a mkdtemp root (HOME and WAYNE_BOTS_DIR point there); nothing touches ~/.wayne.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { stateDbPath, withRead } = await jiti.import("../state/db.ts");
const { openBoard, createCard, listCards, showCard, pendingWakes } = await jiti.import("../state/board.ts");
const { importLegacyBoard, tombstoneLine } = await jiti.import("../state/legacy-import.ts");
const { InboxError } = await jiti.import("../inbox/cli/ledger.ts");

const LEGACY_SCHEMA_V1 = `
CREATE TABLE IF NOT EXISTS cards (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	title TEXT NOT NULL,
	status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'working', 'waiting', 'done')),
	owner TEXT,
	watchers TEXT NOT NULL DEFAULT '[]',
	links TEXT NOT NULL DEFAULT '[]',
	summary TEXT NOT NULL DEFAULT '',
	created_by TEXT NOT NULL,
	created_at TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS comments (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	card_id INTEGER NOT NULL REFERENCES cards(id),
	author TEXT NOT NULL,
	body TEXT NOT NULL,
	mentions TEXT NOT NULL DEFAULT '[]',
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS board_events (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	card_id INTEGER NOT NULL REFERENCES cards(id),
	kind TEXT NOT NULL,
	actor TEXT NOT NULL,
	comment_id INTEGER REFERENCES comments(id),
	payload TEXT NOT NULL DEFAULT '{}',
	created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS wakes (
	id INTEGER PRIMARY KEY AUTOINCREMENT,
	event_id INTEGER NOT NULL REFERENCES board_events(id),
	target_bot TEXT NOT NULL,
	card_id INTEGER NOT NULL REFERENCES cards(id),
	created_at TEXT NOT NULL,
	delivered_at TEXT,
	UNIQUE (event_id, target_bot)
);
`;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const BOTS = new Set(["alfred", "trace-dev", "engai"]);

/** Seed a legacy WAL board.sqlite with 3 cards (IDs 1, 2, 5), comments, events, and wakes. */
function seedLegacyBoard(root) {
	mkdirSync(root, { recursive: true });
	const file = join(root, "board.sqlite");
	const db = new DatabaseSync(file);
	db.exec("PRAGMA journal_mode=WAL");
	db.exec("PRAGMA foreign_keys=ON");
	db.exec(LEGACY_SCHEMA_V1);
	db.exec("PRAGMA user_version = 1");

	const t1 = "2026-12-01T00:00:00.000Z";
	const t2 = "2026-12-02T00:00:00.000Z";
	const t3 = "2026-12-03T00:00:00.000Z";
	db.prepare("INSERT INTO cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		1, "Card one", "open", "alfred", '["engai"]', '["PR-1"]', "s1", "trace-dev", t1, t1,
	);
	db.prepare("INSERT INTO cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		2, "Card two", "working", "engai", '[]', '[]', "", "alfred", t2, t2,
	);
	db.prepare("INSERT INTO cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
		5, "Card five", "waiting", "alfred", '["trace-dev"]', '["JIRA-5"]', "gap id", "trace-dev", t3, t3,
	);

	db.prepare("INSERT INTO comments (id, card_id, author, body, mentions, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
		10, 1, "engai", "check @alfred", '["alfred"]', t1,
	);
	db.prepare("INSERT INTO comments (id, card_id, author, body, mentions, created_at) VALUES (?, ?, ?, ?, ?, ?)").run(
		12, 5, "trace-dev", "waiting on @engai", '["engai"]', t3,
	);

	db.prepare("INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		20, 1, "created", "trace-dev", null, '{"owner":"alfred","status":"open"}', t1,
	);
	db.prepare("INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		21, 1, "comment", "engai", 10, '{}', t1,
	);
	db.prepare("INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
		25, 5, "comment", "trace-dev", 12, '{}', t3,
	);

	db.prepare("INSERT INTO wakes (id, event_id, target_bot, card_id, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?)").run(
		30, 20, "alfred", 1, t1, t1,
	);
	db.prepare("INSERT INTO wakes (id, event_id, target_bot, card_id, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?)").run(
		31, 21, "alfred", 1, t1, null,
	);
	db.prepare("INSERT INTO wakes (id, event_id, target_bot, card_id, created_at, delivered_at) VALUES (?, ?, ?, ?, ?, ?)").run(
		35, 25, "engai", 5, t3, null,
	);
	db.close();
	return file;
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

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-import-"));
const saved = { HOME: process.env.HOME, WAYNE_BOTS_DIR: process.env.WAYNE_BOTS_DIR };
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
mkdirSync(process.env.HOME, { recursive: true });

const stderr = [];
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
	stderr.push(String(chunk));
	return write(chunk, ...rest);
};

let seq = 0;
const freshRoot = () => join(tmp, "roots", `r${++seq}`);

try {
	await check("U7: legacy board.sqlite imports once with ids kept, next id continues, fenced with tombstone and .migrated; second open imports nothing", () => {
		const root = freshRoot();
		const legacy = seedLegacyBoard(root);
		const beforeErr = stderr.length;

		// Even create: false opens and imports when legacy board.sqlite exists.
		const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
		ok(db, "openBoard(create: false) must import legacy board.sqlite");
		try {
			const errText = stderr.slice(beforeErr).join("");
			ok(errText.includes("imported board:"), `expected stderr import log, got ${JSON.stringify(errText)}`);

			const cards = listCards(db, { all: true });
			deepStrictEqual(cards.map((c) => c.id), [5, 2, 1]);
			const shown1 = showCard(db, 1);
			strictEqual(shown1.card.title, "Card one");
			deepStrictEqual(shown1.card.watchers, ["engai"]);
			deepStrictEqual(shown1.card.links, ["PR-1"]);
			strictEqual(shown1.comments.length, 1);
			strictEqual(shown1.comments[0].id, 10);
			deepStrictEqual(shown1.pending, [{ targetBot: "alfred", eventId: 21 }]);

			const shown5 = showCard(db, 5);
			strictEqual(shown5.comments[0].id, 12);
			deepStrictEqual(shown5.pending, [{ targetBot: "engai", eventId: 25 }]);

			const wakesAlfred = pendingWakes(db, "alfred");
			deepStrictEqual(wakesAlfred.map((w) => w.wakeId), [31]);
			const wakesEngai = pendingWakes(db, "engai");
			deepStrictEqual(wakesEngai.map((w) => w.wakeId), [35]);

			// Next card id continues past 5 -> 6.
			const created = createCard(db, BOTS, "trace-dev", { title: "Card six", owner: "alfred" });
			strictEqual(created.result.id, 6);
			ok(created.eventId > 25, `expected eventId > 25, got ${created.eventId}`);

			// Legacy file is now a tombstone with .migrated backup and no -wal/-shm.
			strictEqual(readFileSync(legacy, "utf8"), `${tombstoneLine("board.sqlite")}\n`);
			ok(existsSync(`${legacy}.migrated`));
			ok(!existsSync(`${legacy}-wal`));
			ok(!existsSync(`${legacy}-shm`));

			const metaRow = db.prepare("SELECT v FROM meta WHERE k = 'board_import'").get();
			ok(metaRow, "meta('board_import') missing");
			const meta = JSON.parse(metaRow.v);
			strictEqual(sha256(readFileSync(`${legacy}.migrated`)), meta.sha256);
			deepStrictEqual(meta.counts, { cards: 3, comments: 2, events: 3, wakes: 3 });
		} finally {
			db.close();
		}

		// Second open imports nothing and prints nothing.
		const againErr = stderr.length;
		const db2 = openBoard({ root, busyTimeoutMs: 5000, create: false });
		ok(db2);
		try {
			strictEqual(stderr.length, againErr, `second open printed: ${stderr.slice(againErr).join("")}`);
			strictEqual(listCards(db2, { all: true }).length, 4);
			const direct = importLegacyBoard(root);
			strictEqual(direct, undefined);
		} finally {
			db2.close();
		}
	});

	await check("U7: missing legacy board.sqlite records nothing and create: false creates nothing", () => {
		const root = freshRoot();
		strictEqual(importLegacyBoard(root), undefined);
		strictEqual(openBoard({ root, busyTimeoutMs: 5000, create: false }), undefined);
		ok(!existsSync(stateDbPath(root)));
	});

	await check("U41: onStep throws after commit, then after link; each reopen finds meta('board_import'), imports nothing, and completes the fence", () => {
		const root = freshRoot();
		const legacy = seedLegacyBoard(root);

		throws(
			() =>
				importLegacyBoard(root, {
					onStep(step) {
						if (step === "after-commit") throw new Error("crash-after-commit");
					},
				}),
			/crash-after-commit/,
		);
		const afterCommitMeta = withRead(root, undefined, (db) => db.prepare("SELECT v FROM meta WHERE k = 'board_import'").get()?.v);
		ok(afterCommitMeta, "meta('board_import') missing after commit");
		ok(!existsSync(`${legacy}.migrated`), ".migrated created before link");
		ok(!readFileSync(legacy, "utf8").startsWith("# moved to "), "tombstone written after commit failure");

		const errBeforeSecond = stderr.length;
		throws(
			() =>
				importLegacyBoard(root, {
					onStep(step) {
						if (step === "after-link") throw new Error("crash-after-link");
					},
				}),
			/crash-after-link/,
		);
		strictEqual(stderr.length, errBeforeSecond, "reopen after commit must not re-import");
		ok(existsSync(`${legacy}.migrated`), ".migrated missing after after-link crash");
		ok(!readFileSync(legacy, "utf8").startsWith("# moved to "), "tombstone written before after-link throw");

		// Reopen via openBoard completes the fence without re-importing.
		const errBeforeThird = stderr.length;
		const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
		ok(db);
		try {
			strictEqual(stderr.length, errBeforeThird, "reopen after link must not re-import");
			strictEqual(readFileSync(legacy, "utf8"), `${tombstoneLine("board.sqlite")}\n`);
			ok(existsSync(`${legacy}.migrated`));
			deepStrictEqual(
				listCards(db, { all: true }).map((c) => c.id),
				[5, 2, 1],
			);
			const created = createCard(db, BOTS, "trace-dev", { title: "Card six", owner: "alfred" });
			strictEqual(created.result.id, 6);
		} finally {
			db.close();
		}
	});

	await check("U41: bytes changed between commit and fence fail naming path and both sha256; restoring finishes fence", () => {
		const root = freshRoot();
		const legacy = seedLegacyBoard(root);

		throws(
			() =>
				importLegacyBoard(root, {
					onStep(step) {
						if (step === "after-commit") throw new Error("crash-before-fence");
					},
				}),
			/crash-before-fence/,
		);
		const original = readFileSync(legacy);
		const importedSha = sha256(original);
		writeFileSync(legacy, "tampered bytes");
		const tamperedSha = sha256(readFileSync(legacy));

		let thrown;
		try {
			openBoard({ root, busyTimeoutMs: 5000, create: false });
		} catch (e) {
			thrown = e;
		}
		ok(thrown instanceof InboxError, `expected InboxError, got ${thrown}`);
		ok(thrown.message.includes(legacy), thrown.message);
		ok(thrown.message.includes(importedSha) && thrown.message.includes(tamperedSha), thrown.message);
		ok(!existsSync(`${legacy}.migrated`));

		writeFileSync(legacy, original);
		const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
		ok(db);
		db.close();
		strictEqual(readFileSync(legacy, "utf8"), `${tombstoneLine("board.sqlite")}\n`);
		strictEqual(sha256(readFileSync(`${legacy}.migrated`)), importedSha);
	});
} finally {
	process.stderr.write = write;
	process.env.HOME = saved.HOME;
	if (saved.WAYNE_BOTS_DIR === undefined) delete process.env.WAYNE_BOTS_DIR;
	else process.env.WAYNE_BOTS_DIR = saved.WAYNE_BOTS_DIR;
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
