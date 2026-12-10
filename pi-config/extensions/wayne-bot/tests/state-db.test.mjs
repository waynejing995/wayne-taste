/**
 * U1, U2, U3 (I1): the state database file and schema, the bot-scoped InboxStore and its owner lookup, and the CLI
 * store's owner check.
 *
 * State lives under a mkdtemp root (WAYNE_BOTS_DIR and HOME point there); nothing touches ~/.wayne.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openState, stateDbPath, withRead, withWrite, SCHEMA_VERSION } = await jiti.import("../state/db.ts");
const { openStore, inboxOwner, cliStore, storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { BotConfigError, findBot } = await jiti.import("../bots/registry.ts");
const { InboxError } = await jiti.import("../inbox/cli/ledger.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");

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

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HOOK = join(EXT_ROOT, "bin", "strip-types.mjs");
const DB_URL = pathToFileURL(join(EXT_ROOT, "state", "db.ts")).href;

const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");

/** A child that opens `root` as a writer, then runs one BEGIN IMMEDIATE/COMMIT, once the parent says go. */
const RACER_CODE = [
	`const { openState } = await import(${JSON.stringify(DB_URL)});`,
	"const root = process.argv[1];",
	'process.stdout.write("ready\\n");',
	'await new Promise((go) => process.stdin.once("data", go));',
	"const db = openState(root, { write: true });",
	'db.exec("BEGIN IMMEDIATE");',
	'db.exec("COMMIT");',
	"db.close();",
].join("\n");

/**
 * Two children open the same fresh root at once: each signals ready, then the parent releases both together so
 * their first opens (the WAL switch and the migration) overlap. Resolves with each child's exit status and stderr.
 */
function openRace(root) {
	const children = [0, 1].map(() =>
		spawn(process.execPath, ["--no-warnings", "--import", HOOK, "--input-type=module", "-e", RACER_CODE, root], { stdio: ["pipe", "pipe", "pipe"] }),
	);
	const ready = children.map((child) => new Promise((resolve) => child.stdout.once("data", resolve)));
	const exits = children.map(
		(child) =>
			new Promise((resolve, reject) => {
				let err = "";
				child.stderr.on("data", (d) => (err += d));
				child.on("error", reject);
				child.on("close", (status) => resolve({ status, err }));
			}),
	);
	return Promise.all(ready).then(() => {
		for (const child of children) child.stdin.end("go\n");
		return Promise.all(exits);
	});
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-state-db-"));
const savedEnv = { HOME: process.env.HOME, WAYNE_BOTS_DIR: process.env.WAYNE_BOTS_DIR, WAYNE_BOT_INBOX: process.env.WAYNE_BOT_INBOX, WAYNE_INBOX_DIR: process.env.WAYNE_INBOX_DIR };
process.env.HOME = join(tmp, "home");
delete process.env.WAYNE_BOT_INBOX;
delete process.env.WAYNE_INBOX_DIR;
try {
	const root = join(tmp, "bots");

	await check("U1: a fresh root gets the WAL file at <root>/wayne-bot.sqlite at user_version 3, with every table keyed by bot_slug", () => {
		const file = stateDbPath(root);
		strictEqual(file, join(root, "wayne-bot.sqlite"));
		withWrite(root, () => {});
		ok(existsSync(file), "the database file was not created");
		strictEqual(SCHEMA_VERSION, 3);
		const version = withRead(root, -1, (db) => Number(db.prepare("PRAGMA user_version").get().user_version));
		strictEqual(version, SCHEMA_VERSION);
		const mode = withRead(root, "", (db) => String(Object.values(db.prepare("PRAGMA journal_mode").get())[0]));
		strictEqual(mode, "wal");
		const tables = withRead(root, [], (db) =>
			db
				.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%' ORDER BY name")
				.all()
				.map((r) => r.name),
		);
		deepStrictEqual(tables, [
			"agent_watches",
			"board_cards",
			"board_comments",
			"board_events",
			"board_inbound",
			"board_wakes",
			"bot_imports",
			"cursors",
			"hints",
			"inbox_rows",
			"meta",
			"pr_watches",
			"schedule_claims",
			"schedule_state",
			"thens",
		]);
		// Bot-scoped tables start their primary key with bot_slug. The board and its inbound queue are shared, inbox_rows and hints use an
		// integer key (checked by the index test below), and meta is the one key-value table.
		const unscoped = new Set(["meta", "board_cards", "board_comments", "board_events", "board_inbound", "board_wakes", "inbox_rows", "hints"]);
		for (const t of tables.filter((t) => !unscoped.has(t))) {
			const pk = withRead(root, [], (db) => db.prepare(`PRAGMA table_info(${t})`).all().filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk)));
			strictEqual(pk[0]?.name, "bot_slug", `${t}: primary key must start with bot_slug`);
		}
	});

	await check("U1: an index on inbox_rows and hints starts with bot_slug", () => {
		for (const t of ["inbox_rows", "hints"]) {
			const indexes = withRead(root, [], (db) => db.prepare(`PRAGMA index_list(${t})`).all().map((i) => i.name));
			ok(indexes.length > 0, `${t} has no index`);
			for (const name of indexes) {
				const cols = withRead(root, [], (db) => db.prepare(`PRAGMA index_info(${name})`).all().map((c) => c.name));
				if (cols.length === 0) continue;
				strictEqual(cols[0], "bot_slug", `${t} index ${name} does not start with bot_slug`);
			}
		}
	});

	await check("U1: withRead on a missing root returns the empty value and creates nothing", () => {
		const missing = join(tmp, "never-created");
		strictEqual(withRead(missing, "empty", () => "read"), "empty");
		ok(!existsSync(missing), "a read created the root");
		ok(!existsSync(stateDbPath(missing)), "a read created the database");
		strictEqual(openState(missing, { write: false }), undefined);
	});

	await check("U1: withRead on a file whose schema is not created yet (user_version 0) returns the empty value", () => {
		const halfMade = join(tmp, "half-made");
		mkdirSync(halfMade);
		// A writer creates the file at open, commits the schema moments later: a reader in that window sees no tables.
		openSqlite(join(halfMade, "wayne-bot.sqlite")).close();
		strictEqual(withRead(halfMade, "empty", () => "read"), "empty");
		strictEqual(openState(halfMade, { write: false }), undefined);
		ok(existsSync(join(halfMade, "wayne-bot.sqlite")), "the read deleted the file");
	});

	await check("U1: a database at user_version 9 is read, not downgraded", () => {
		const newer = join(tmp, "newer");
		mkdirSync(newer);
		withWrite(newer, () => {});
		const db = openState(newer, { write: true });
		db.exec("PRAGMA user_version = 9");
		db.close();
		const version = withRead(newer, -1, (r) => Number(r.prepare("PRAGMA user_version").get().user_version));
		strictEqual(version, 9);
		withWrite(newer, () => {});
		const after = withRead(newer, -1, (r) => Number(r.prepare("PRAGMA user_version").get().user_version));
		strictEqual(after, 9, "a writer downgraded a newer schema");
	});

	await check("U2: one profile names the dir: its slug is the owner", () => {
		const bots = join(tmp, "u2-one");
		const inbox = join(tmp, "u2-one-inbox");
		makeBot(bots, "solo", { inbox });
		strictEqual(inboxOwner(inbox, bots), "solo");
	});

	await check("U2: alfred enabled and wayne disabled on one dir: alfred owns it", () => {
		const bots = join(tmp, "u2-shared");
		const inbox = join(tmp, "u2-shared-inbox");
		makeBot(bots, "alfred", { inbox });
		makeBot(bots, "wayne", { inbox, enabled: false });
		strictEqual(inboxOwner(inbox, bots), "alfred");
	});

	await check("U2: two enabled bots on one dir fail with a BotConfigError naming both", () => {
		const bots = join(tmp, "u2-two");
		const inbox = join(tmp, "u2-two-inbox");
		makeBot(bots, "alfred", { inbox });
		makeBot(bots, "wayne", { inbox });
		throws(
			() => inboxOwner(inbox, bots),
			(e) => e instanceof BotConfigError && /alfred, wayne/.test(e.message) && e.message.includes(`inbox ${inbox} is shared by enabled bots`),
		);
	});

	await check("U2: a broken profile unrelated to the dir does not block its owner", () => {
		const bots = join(tmp, "u2-broken-other");
		const inbox = join(tmp, "u2-broken-other-inbox");
		makeBot(bots, "alfred", { inbox });
		mkdirSync(join(bots, "broken"), { recursive: true });
		writeFileSync(join(bots, "broken", "bot.yaml"), "name: {\n");
		strictEqual(inboxOwner(inbox, bots), "alfred");
	});

	await check("U2: a broken profile in the dir's parent folder fails loud", () => {
		const bots = join(tmp, "u2-broken-parent");
		const inbox = join(bots, "owner", "inbox");
		makeBot(bots, "alfred", { inbox: join(tmp, "elsewhere") });
		mkdirSync(join(bots, "owner"), { recursive: true });
		writeFileSync(join(bots, "owner", "bot.yaml"), "name: {\n");
		throws(() => inboxOwner(inbox, bots), BotConfigError);
	});

	await check("U2: a dir no profile names is a BotConfigError", () => {
		const bots = join(tmp, "u2-none");
		makeBot(bots, "alfred", { inbox: join(tmp, "u2-none-own") });
		throws(
			() => inboxOwner(join(tmp, "u2-unowned"), bots),
			(e) => e instanceof BotConfigError && e.message.includes("no bot profile uses inbox"),
		);
	});

	await check("U2: openStore rejects a slug that fails the registry pattern and a relative dir as InboxError", () => {
		const dir = join(tmp, "u2-store");
		throws(() => openStore(dir, "Bad Slug", join(tmp, "bots")), InboxError);
		// A call that forgot the slug must fail, not open the partition named "undefined".
		throws(() => openStore(dir, undefined, join(tmp, "bots")), InboxError);
		throws(() => openStore("relative/inbox", "alfred", join(tmp, "bots")), InboxError);
		const store = openStore(dir, "alfred", join(tmp, "bots"));
		strictEqual(store.slug, "alfred");
		strictEqual(store.root, join(tmp, "bots"));
		strictEqual(store.dir, dir);
	});

	await check("U2: cliStore with --bot wayne resolves alfred's partition (E2)", () => {
		const bots = join(tmp, "e2-bots");
		const inbox = join(tmp, "e2-inbox");
		makeBot(bots, "alfred", { inbox });
		makeBot(bots, "wayne", { inbox, enabled: false });
		process.env.WAYNE_BOTS_DIR = bots;
		try {
			const store = cliStore({ bot: "wayne" });
			strictEqual(store.slug, "alfred");
			strictEqual(store.dir, inbox);
		} finally {
			process.env.WAYNE_BOTS_DIR = savedEnv.WAYNE_BOTS_DIR ?? bots;
		}
	});

	await check("U2: storeForBot takes the owner from the profile's inbox", () => {
		const bots = join(tmp, "u2-profile");
		const inbox = join(tmp, "u2-profile-inbox");
		makeBot(bots, "alfred", { inbox });
		const store = storeForBot(findBot("alfred", bots));
		strictEqual(store.slug, "alfred");
	});

	await check("U3: WAYNE_INBOX_DIR naming a dir no profile names fails with the BotError message", () => {
		const bots = join(tmp, "u3-bots");
		makeBot(bots, "alfred", { inbox: join(tmp, "u3-own") });
		const stray = join(tmp, "u3-stray");
		mkdirSync(stray);
		process.env.WAYNE_BOTS_DIR = bots;
		process.env.WAYNE_INBOX_DIR = stray;
		try {
			throws(
				() => cliStore({}),
				(e) => e instanceof BotConfigError && e.message.includes(`no bot profile uses inbox ${stray}`),
			);
		} finally {
			delete process.env.WAYNE_INBOX_DIR;
			process.env.WAYNE_BOTS_DIR = savedEnv.WAYNE_BOTS_DIR ?? "";
		}
	});

	await check("U3: WAYNE_BOT_INBOX naming a dir no profile names fails the same way", async () => {
		const bots = join(tmp, "u3b-bots");
		makeBot(bots, "alfred", { inbox: join(tmp, "u3b-own") });
		const stray = join(tmp, "u3b-stray");
		process.env.WAYNE_BOTS_DIR = bots;
		process.env.WAYNE_BOT_INBOX = stray;
		try {
			throws(() => cliStore({}), (e) => e instanceof BotConfigError && e.message.includes("no bot profile uses inbox"));
		} finally {
			delete process.env.WAYNE_BOT_INBOX;
		}
	});

	await check("U1: two processes opening a fresh root at once and running BEGIN IMMEDIATE/COMMIT never fail (30 rounds)", async () => {
		for (let round = 0; round < 30; round++) {
			const results = await openRace(join(tmp, `race-${round}`));
			for (const [i, r] of results.entries()) strictEqual(r.status, 0, `round ${round}, child ${i}: ${r.err.trim()}`);
		}
	});

	// F6 (review): a read connection must be read-only, so closing it can never checkpoint uncheckpointed WAL frames
	// into the main file and delete the -wal. Each check gets its own copy: the writer stays open while the trio is
	// copied, so a copy holds uncheckpointed frames and no other connection — a read-write open of it is the last closer.

	/** Builds a copy of a v3 state DB holding uncheckpointed WAL frames, with no other connection open on it. */
	function makeWalCopy(name) {
		const fresh = join(tmp, `f6-fresh-${name}`);
		const writer = openState(fresh, { write: true });
		try {
			writer.exec("PRAGMA wal_autocheckpoint=0");
			writer.exec("BEGIN IMMEDIATE");
			const insert = writer.prepare("INSERT INTO board_inbound (id, body, created_at) VALUES (?, '{}', '2026-12-11T00:00:00Z')");
			for (let i = 0; i < 20; i++) insert.run(`f6-${name}-${i}`);
			writer.exec("COMMIT");
			ok(existsSync(`${stateDbPath(fresh)}-wal`), "setup: the writes left no -wal file (autocheckpoint ran)");
			const copy = join(tmp, `f6-copy-${name}`);
			mkdirSync(copy);
			for (const suffix of ["", "-wal", "-shm"]) copyFileSync(stateDbPath(fresh) + suffix, join(copy, "wayne-bot.sqlite" + suffix));
			return copy;
		} finally {
			writer.close();
		}
	}

	await check("F6: withRead on a DB with uncheckpointed WAL frames changes neither the main file nor -wal", () => {
		const main = join(makeWalCopy("read"), "wayne-bot.sqlite");
		const wal = `${main}-wal`;
		const mainBefore = sha256(main);
		const walBefore = sha256(wal);
		const seen = withRead(dirname(main), -1, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM board_inbound").get().n));
		strictEqual(seen, 20, "the reader did not see the uncheckpointed rows");
		ok(existsSync(wal), "the read removed the -wal file");
		strictEqual(sha256(main), mainBefore, "the read changed the main file");
		strictEqual(sha256(wal), walBefore, "the read changed the -wal file");
	});

	await check("F6: bin/board auto sync --dry-run on that copy leaves both files byte-identical", async () => {
		const copy = makeWalCopy("dryrun");
		const main = join(copy, "wayne-bot.sqlite");
		const wal = `${main}-wal`;
		const mainBefore = sha256(main);
		const walBefore = sha256(wal);
		const childEnv = { ...process.env, WAYNE_BOTS_DIR: copy };
		delete childEnv.WAYNE_BOT;
		delete childEnv.WAYNE_BOT_INBOX;
		delete childEnv.WAYNE_INBOX_DIR;
		const run = await new Promise((resolve, reject) => {
			const child = spawn(join(EXT_ROOT, "bin", "board"), ["auto", "sync", "--dry-run"], { env: childEnv });
			let stdout = "";
			let stderr = "";
			child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
			child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
			child.on("error", reject);
			child.on("close", (status) => resolve({ status, stdout, stderr }));
		});
		strictEqual(run.status, 0, `exit ${run.status}\nstdout: ${run.stdout.trim()}\nstderr: ${run.stderr.trim()}`);
		ok(existsSync(wal), "the dry run removed the -wal file");
		strictEqual(sha256(main), mainBefore, "the dry run changed the main file");
		strictEqual(sha256(wal), walBefore, "the dry run changed the -wal file");
	});

} finally {
	for (const [k, v] of Object.entries(savedEnv)) {
		if (v === undefined) delete process.env[k];
		else process.env[k] = v;
	}
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
