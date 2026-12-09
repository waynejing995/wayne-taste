/**
 * U9, U10, U11 (I4): the rows import. U9 reads an inbox the Wave 1 code itself produced (a live WAL inbox.sqlite,
 * TSV tombstones `# moved to inbox.sqlite`, `*.tsv.migrated` backups) and checks the rows come back in archive
 * then seq order while the Wave 1 tombstones stay untouched and inbox.sqlite becomes a Wave 2 tombstone. U10 holds
 * the legacy file open in WAL so the import fails loud and changes nothing. U11 runs two processes adding rows
 * for two bots on one root at once.
 *
 *   node tests/rows-import.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const wave1 = await jiti.import("../inbox/tests/fixtures/wave1-db.ts");
const { readLive, readArchive, withRows } = await jiti.import("../state/rows.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");
const { formatTsv, InboxError } = await jiti.import("../inbox/cli/ledger.ts");
const { withRead } = await jiti.import("../state/db.ts");

const EXT_ROOT = dirname(fileURLToPath(import.meta.url));
const HOOK = join(EXT_ROOT, "..", "bin", "strip-types.mjs");
const url = (...parts) => pathToFileURL(join(EXT_ROOT, ...parts)).href;

const WAVE1_TOMB = (name) => `# moved to inbox.sqlite (see ${name}.migrated)\n`;
const WAVE2_TOMB = (name) => `# moved to wayne-bot.sqlite (see ${name}.migrated)\n`;

const row = (o) => ({
	id: "0",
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

/** A child node process loading TypeScript through the launcher's strip-types hook. */
function runChild(code, args) {
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--no-warnings", "--import", HOOK, "--input-type=module", "-e", code, ...args], { stdio: ["ignore", "pipe", "pipe"] });
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

await check("U9: a Wave 1 inbox imports in archive then seq order; its TSV tombstones stay, inbox.sqlite becomes a Wave 2 tombstone", () => {
	const tmp = mkdtempSync(join(tmpdir(), "rows-import-u9-"));
	try {
		const bots = join(tmp, "bots");
		const dir = join(tmp, "inbox");
		mkdirSync(dir, { recursive: true });
		makeBot(bots, "alfred", { inbox: dir });
		const live = [row({ id: "2", key: "l:2", note: 'a "b"' }), row({ id: "4", key: "l:4", state: "claimed" })];
		const archive = [
			row({ id: "5", key: "x:5", state: "done", note: "first" }),
			row({ id: "1", key: "x:1", state: "done", note: "n1" }),
			row({ id: "3", key: "x:3", state: "done", note: "n3" }),
		];
		writeFileSync(join(dir, "ledger.tsv"), formatTsv(live));
		writeFileSync(join(dir, "archive.tsv"), formatTsv(archive));
		// The Wave 1 code builds the fixture itself: a live WAL inbox.sqlite, TSV tombstones and .migrated backups.
		const store = openStore(dir, "alfred", bots);
		deepStrictEqual(wave1.readLive(store).map((r) => r.id), ["2", "4"]);
		const wave1Archive = wave1.readArchive(store);
		const wave1Live = wave1.readLive(store);
		ok(existsSync(join(dir, "inbox.sqlite")), "the Wave 1 code did not create inbox.sqlite");
		const wave1Db = openSqlite(join(dir, "inbox.sqlite"));
		try {
			strictEqual(String(Object.values(wave1Db.prepare("PRAGMA journal_mode").get())[0]), "wal", "the Wave 1 database is not in WAL mode");
		} finally {
			wave1Db.close();
		}

		// The Wave 2 import reads the Wave 1 rows in archive order then seq order, ids unchanged.
		deepStrictEqual(readArchive(store).map((r) => r.id), ["5", "1", "3"]);
		deepStrictEqual(readLive(store).map((r) => r.id), ["2", "4"]);
		deepStrictEqual(readLive(store), wave1Live);
		deepStrictEqual(readArchive(store), wave1Archive);

		// The Wave 1 TSV tombstones and their backups are left as they are; inbox.sqlite is fenced.
		strictEqual(readFileSync(join(dir, "ledger.tsv"), "utf8"), WAVE1_TOMB("ledger.tsv"));
		strictEqual(readFileSync(join(dir, "archive.tsv"), "utf8"), WAVE1_TOMB("archive.tsv"));
		ok(existsSync(join(dir, "ledger.tsv.migrated")));
		ok(existsSync(join(dir, "archive.tsv.migrated")));
		strictEqual(readFileSync(join(dir, "inbox.sqlite"), "utf8"), WAVE2_TOMB("inbox.sqlite"));
		ok(existsSync(join(dir, "inbox.sqlite.migrated")), "the Wave 1 database bytes were not kept");
		ok(!existsSync(join(dir, "inbox.sqlite-wal")) && !existsSync(join(dir, "inbox.sqlite-shm")), "the legacy sidecars were not folded");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U10: an open WAL connection on the legacy inbox.sqlite fails the import with 'open in another process'; sources unchanged, no bot_imports row", () => {
	const tmp = mkdtempSync(join(tmpdir(), "rows-import-u10-"));
	try {
		const bots = join(tmp, "bots");
		const dir = join(tmp, "inbox");
		mkdirSync(dir, { recursive: true });
		makeBot(bots, "alfred", { inbox: dir });
		const store = openStore(dir, "alfred", bots);
		writeFileSync(join(dir, "ledger.tsv"), formatTsv([row({ id: "1", key: "a" })]));
		// The Wave 1 code creates the database; then a second connection holds it open in WAL mode.
		wave1.readLive(store);
		const holder = openSqlite(join(dir, "inbox.sqlite"));
		try {
			holder.exec("BEGIN");
			holder.prepare("SELECT count(*) AS n FROM rows").get();
			const before = {
				sqlite: readFileSync(join(dir, "inbox.sqlite")),
				ledger: readFileSync(join(dir, "ledger.tsv"), "utf8"),
				archive: readFileSync(join(dir, "archive.tsv"), "utf8"),
			};
			let thrown;
			try {
				readLive(store);
			} catch (e) {
				thrown = e;
			}
			ok(thrown instanceof InboxError, `expected InboxError, got ${thrown}`);
			ok(thrown.message.includes("open in another process"), thrown.message);
			ok(thrown.message.includes(join(dir, "inbox.sqlite")), thrown.message);
			deepStrictEqual(readFileSync(join(dir, "inbox.sqlite")), before.sqlite, "inbox.sqlite changed");
			strictEqual(readFileSync(join(dir, "ledger.tsv"), "utf8"), before.ledger, "ledger.tsv changed");
			strictEqual(readFileSync(join(dir, "archive.tsv"), "utf8"), before.archive, "archive.tsv changed");
			const imported = withRead(bots, 0, (db) => Number(db.prepare("SELECT count(*) AS n FROM bot_imports WHERE bot_slug = 'alfred'").get()?.n));
			strictEqual(imported, 0, "a bot_imports row was written");
		} finally {
			holder.exec("ROLLBACK");
			holder.close();
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U11: two processes add 20 rows each for bots a and b on one root at once; both have ids 1..20, no busy error", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "rows-import-u11-"));
	try {
		const bots = join(tmp, "bots");
		const dirA = join(tmp, "a");
		const dirB = join(tmp, "b");
		makeBot(bots, "alpha", { inbox: dirA });
		makeBot(bots, "beta", { inbox: dirB });
		const code = `const { withRows } = await import(${JSON.stringify(url("..", "state", "rows.ts"))});
const { openStore } = await import(${JSON.stringify(url("..", "inbox", "cli", "store.ts"))});
const store = openStore(process.argv[1], process.argv[2], process.argv[3]);
for (let i = 0; i < 20; i++)
	withRows(store, (tx) => tx.insert({ key: \`k\${i}\`, subject: \`s\${i}\`, first_seen: "2026-12-09 10:00", source: "test", tag: "test", action: "notify", state: "open", owner: "wayne", note: "", link: "" }, false));
console.log("ok");`;
		const [a, b] = await Promise.all([
			runChild(code, [dirA, "alpha", bots]),
			runChild(code, [dirB, "beta", bots]),
		]);
		strictEqual(a.status, 0, a.stderr);
		strictEqual(b.status, 0, b.stderr);
		ok(!a.stderr.includes("Error") && !b.stderr.includes("Error"), `${a.stderr}\n${b.stderr}`);
		const ids = (dir, slug) => withRows(openStore(dir, slug, bots), (tx) => tx.live().map((r) => Number(r.id)));
		deepStrictEqual(ids(dirA, "alpha"), Array.from({ length: 20 }, (_, i) => i + 1));
		deepStrictEqual(ids(dirB, "beta"), Array.from({ length: 20 }, (_, i) => i + 1));
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
