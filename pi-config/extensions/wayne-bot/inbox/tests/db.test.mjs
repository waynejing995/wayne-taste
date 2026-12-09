/**
 * U1–U14, U31, U35: the inbox rows on the shared state database (state/rows.ts) on temp inboxes: Wave 2 tombstones
 * after the one-time import, dedup and id allocation over full history, WAL growth, search, import idempotence and
 * failure modes, concurrent writers, and the busy-lock error.
 *
 * The state database lives at <root>/wayne-bot.sqlite, so every check gets its own bots root.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "../../tests/host.mjs";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const db = await jiti.import("../../state/rows.ts");
const { importKind } = await jiti.import("../../state/legacy-import.ts");
const { formatTsv, parseTsv } = await jiti.import("../cli/ledger.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const { openSqlite } = await jiti.import("../cli/sqlite.ts");

const INBOX = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HOOK = path.resolve(INBOX, "..", "bin", "strip-types.mjs");
const url = (...parts) => pathToFileURL(path.join(INBOX, ...parts)).href;
const ROWS_URL = url("..", "state", "rows.ts");
const STORE_URL = url("cli", "store.ts");

const TOMB = (name) => `# moved to wayne-bot.sqlite (see ${name}.migrated)\n`;
const sha256 = (text) => createHash("sha256").update(text).digest("hex");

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
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-db-"));
	// The inbox's owner is the one profile under <dir>/bots; the state database lives at that root.
	const botsDir = path.join(dir, "bots");
	makeBot(botsDir, "alfred", { inbox: dir });
	try {
		await fn(dir, openStore(dir, "alfred", botsDir), botsDir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** One read on a raw connection to the state database, closed again. */
function rawQuery(root, sql) {
	const d = openSqlite(path.join(root, "wayne-bot.sqlite"));
	try {
		return d.prepare(sql).all();
	} finally {
		d.close();
	}
}

const ids = (rows) => rows.map((r) => r.id);
const keys = (result) => result.rows.map((r) => r.key);

function expectInbox(fn, message) {
	let err;
	try {
		fn();
	} catch (e) {
		err = e;
	}
	ok(err, `expected an error: ${message}`);
	strictEqual(err.constructor.name, "InboxError", err.stack);
	ok(err.message.includes(message), `message '${err.message}' lacks '${message}'`);
	return err;
}

/** Insert rows through one write transaction: [row, archived] pairs. */
function seed(store, rows) {
	db.withRows(store, (tx) => {
		for (const [r, archived] of rows) tx.insert(row(r), archived);
	});
}

/** Run a child node process that loads the TypeScript modules through the launcher's strip-types hook. */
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

/** A child that holds BEGIN IMMEDIATE on the state database until it is killed. Resolves once it reports ready. */
function holdWriteLock(file) {
	const code = `const { openSqlite } = await import(${JSON.stringify(url("cli", "sqlite.ts"))});
const d = openSqlite(process.argv[1]);
d.exec("BEGIN IMMEDIATE");
console.log("ready");
setInterval(() => {}, 1000);`;
	return new Promise((resolve, reject) => {
		const child = spawn(process.execPath, ["--no-warnings", "--import", HOOK, "--input-type=module", "-e", code, file], { stdio: ["ignore", "pipe", "pipe"] });
		child.stdout.on("data", (d) => {
			if (String(d).includes("ready")) resolve(child);
		});
		child.stderr.on("data", (d) => reject(new Error(String(d))));
		child.on("error", reject);
	});
}

await check("U1: Wave 2 tombstones on all three legacy paths after the import, WAL mode, .migrated holds the seed bytes", (dir, store, botsDir) => {
	const p = (name) => path.join(dir, name);
	const seedLedger = formatTsv([row({ id: "1", key: "a" }), row({ id: "2", key: "b", state: "claimed" })]);
	const seedArchive = formatTsv([row({ id: "3", key: "c", state: "done" })]);
	fs.writeFileSync(p("ledger.tsv"), seedLedger);
	fs.writeFileSync(p("archive.tsv"), seedArchive);
	// The fence tombstones the sources that held bytes; a legacy path that never existed stays absent.
	const tombstones = () => {
		strictEqual(fs.readFileSync(p("ledger.tsv"), "utf8"), TOMB("ledger.tsv"));
		strictEqual(fs.readFileSync(p("archive.tsv"), "utf8"), TOMB("archive.tsv"));
		ok(!fs.existsSync(p("inbox.sqlite")), "a path that never held bytes was tombstoned");
	};
	db.readLive(store);
	tombstones();
	db.withRows(store, (tx) => tx.insert(row({ key: "new" }), false));
	db.withRows(store, (tx) => tx.update("2", { note: "set" }));
	db.withRows(store, (tx) => tx.archive(["2"], () => "closed"));
	db.withRows(store, (tx) => tx.insert(row({ key: "logged" }), true));
	tombstones();
	deepStrictEqual(ids(db.readLive(store)), ["1", "4"]);
	strictEqual(Object.values(rawQuery(botsDir, "PRAGMA journal_mode")[0])[0], "wal");
	strictEqual(fs.readFileSync(p("ledger.tsv.migrated"), "utf8"), seedLedger);
	strictEqual(fs.readFileSync(p("archive.tsv.migrated"), "utf8"), seedArchive);
	ok(!fs.existsSync(p("inbox.sqlite.migrated")), "a path that never held bytes gets no .migrated");
});

await check("U2: byKey returns the live row when a key is live and archived under different ids", (dir, store) => {
	fs.writeFileSync(path.join(dir, "ledger.tsv"), formatTsv([row({ id: "5", key: "incident:x", state: "open" })]));
	fs.writeFileSync(path.join(dir, "archive.tsv"), formatTsv([row({ id: "9", key: "incident:x", state: "done" })]));
	const found = db.withRows(store, (tx) => tx.byKey("incident:x"));
	strictEqual(found.id, "5");
	strictEqual(found.state, "open");
});

await check("U3: archiving the max-id row, then inserting, never reuses an id", (dir, store) => {
	seed(store, [[row({ key: "a" }), false], [row({ key: "b" }), false], [row({ key: "c" }), false]]);
	db.withRows(store, (tx) => tx.archive(["3"]));
	strictEqual(db.withRows(store, (tx) => tx.insert(row({ key: "d" }), false)), "4");
	db.withRows(store, (tx) => tx.archive(["4"]));
	strictEqual(db.withRows(store, (tx) => tx.insert(row({ key: "e" }), false)), "5");
});

await check("U4: one archive of one live row grows the WAL by under 100 KiB on a 3 MB archive", (dir, store, botsDir) => {
	const wal = path.join(botsDir, "wayne-bot.sqlite-wal");
	const size = () => (fs.existsSync(wal) ? fs.statSync(wal).size : 0);
	const archive = Array.from({ length: 8000 }, (_, i) => row({ id: String(i + 1), key: `arch:${i}`, state: "done", note: `${"x".repeat(300)} ${i}` }));
	fs.writeFileSync(path.join(dir, "archive.tsv"), formatTsv(archive));
	fs.writeFileSync(path.join(dir, "ledger.tsv"), formatTsv([row({ id: "8001", key: "live" })]));
	db.readLive(store);
	// Coordinator note: a second connection holds a read transaction for the whole measurement, so the WAL cannot be
	// checkpointed and reset; the last connection to close would otherwise checkpoint and delete the WAL.
	const holder = openSqlite(path.join(botsDir, "wayne-bot.sqlite"));
	holder.exec("BEGIN");
	try {
		holder.prepare("SELECT count(*) AS n FROM inbox_rows").get();
		const before = size();
		db.withRows(store, (tx) => tx.archive(["8001"]));
		const delta = size() - before;
		ok(delta > 0 && delta < 100 * 1024, `WAL grew by ${delta} bytes`);
	} finally {
		holder.exec("COMMIT");
		holder.close();
	}
});

await check("U5: 2-character terms match via instr, 3+ via FTS, terms AND together", (dir, store) => {
	seed(store, [
		[row({ key: "k:alpha", subject: "ROCm 告警 node" }), false],
		[row({ key: "PR-7", subject: "other" }), false],
		[row({ key: "c:none", subject: "nothing" }), false],
	]);
	const find = (terms) => keys(db.search(store, { terms, state: "all", limit: 50 }));
	deepStrictEqual(find(["告警"]), ["k:alpha"]);
	deepStrictEqual(find(["PR"]), ["PR-7"]);
	deepStrictEqual(find(["pr"]), ["PR-7"]);
	deepStrictEqual(find(["ROC"]), ["k:alpha"]);
	deepStrictEqual(find(["告警", "ROCm"]), ["k:alpha"]);
	deepStrictEqual(find(["xyz"]), []);
});

await check("U6: month, state, limit and order: first_seen DESC then seq DESC, archived flag per row", (dir, store) => {
	seed(store, [
		[row({ key: "a1", first_seen: "2026-12-01 10:00" }), false],
		[row({ key: "a2", first_seen: "2026-12-05 09:00" }), true],
		[row({ key: "a3", first_seen: "2026-12-05 09:00" }), false],
		[row({ key: "a4", first_seen: "2026-11-20 08:00" }), true],
		[row({ key: "a5", first_seen: "2026-11-21 08:00" }), false],
	]);
	const q = (o) => db.search(store, { terms: [], month: "2026-12", state: "all", limit: 50, ...o });
	const all = q({});
	deepStrictEqual(keys(all), ["a3", "a2", "a1"]);
	deepStrictEqual(all.rows.map((r) => r.archived), ["0", "1", "0"]);
	strictEqual(all.more, 0);
	deepStrictEqual(keys(q({ state: "done" })), ["a2"]);
	deepStrictEqual(keys(q({ state: "live" })), ["a3", "a1"]);
	const cut = q({ limit: 2 });
	deepStrictEqual(keys(cut), ["a3", "a2"]);
	strictEqual(cut.more, 1);
	const unlimited = q({ limit: 0 });
	deepStrictEqual(keys(unlimited), ["a3", "a2", "a1"]);
	strictEqual(unlimited.more, 0);
	deepStrictEqual(keys(db.search(store, { terms: [], month: "2026-11", state: "all", limit: 50 })), ["a5", "a4"]);
});

await check("U7: search validation errors name the rule broken", (_dir, store) => {
	expectInbox(() => db.search(store, { terms: [], state: "all", limit: 50 }), "search needs a term or --month");
	for (const month of ["2026-13", "26-12"])
		expectInbox(() => db.search(store, { terms: ["x"], month, state: "all", limit: 50 }), "--month must be YYYY-MM");
	for (const limit of [-1, 1.5, Number.NaN])
		expectInbox(() => db.search(store, { terms: ["x"], state: "all", limit }), "--limit must be a whole number");
});

await check("U8: FTS and instr terms with syntax characters match literally, without throwing", (_dir, store) => {
	seed(store, [
		[row({ key: "q:1", subject: 'quote a"b here' }), false],
		[row({ key: "SWDEV-12", subject: "ticket" }), false],
		[row({ key: "agents:alpha:x", subject: "agent" }), false],
		[row({ key: "m:1", subject: "x*y" }), false],
		[row({ key: "h:1", subject: "ticket #12" }), false],
	]);
	const find = (term) => keys(db.search(store, { terms: [term], state: "all", limit: 50 }));
	deepStrictEqual(find('a"b'), ["q:1"]);
	deepStrictEqual(find("SWDEV-12"), ["SWDEV-12"]);
	deepStrictEqual(find("agents:alpha:"), ["agents:alpha:x"]);
	deepStrictEqual(find("x*y"), ["m:1"]);
	deepStrictEqual(find("#12"), ["h:1"]);
});

await check("U9: 8 concurrent processes record 205 distinct keys with ids 1..205 and no error", async (dir, store, botsDir) => {
	const code = `const { withRows } = await import(${JSON.stringify(ROWS_URL)});
const { openStore } = await import(${JSON.stringify(STORE_URL)});
const store = openStore(process.argv[1], "alfred", process.argv[2]);
const i = process.argv[3];
const keys = [...Array.from({ length: 25 }, (_, k) => \`w\${i}-\${k}\`), ...Array.from({ length: 5 }, (_, k) => \`shared-\${k}\`)];
for (const key of keys)
	withRows(store, (tx) => {
		if (!tx.byKey(key)) tx.insert({ key, subject: key, first_seen: "2026-12-09 10:00", source: "test", tag: "test", action: "notify", state: "open", owner: "wayne", note: "", link: "" }, false);
	});`;
	const results = await Promise.all(Array.from({ length: 8 }, (_, i) => runChild(code, [dir, botsDir, String(i)])));
	for (const r of results) {
		strictEqual(r.status, 0, r.stderr);
		ok(!r.stderr.includes("Error"), r.stderr);
	}
	deepStrictEqual(
		rawQuery(botsDir, "SELECT id FROM inbox_rows WHERE bot_slug = 'alfred' AND archived = 0 ORDER BY id").map((r) => Number(r.id)),
		Array.from({ length: 205 }, (_, i) => i + 1),
	);
});

await check("U10: duplicate archive ids, stale states, out-of-order ids and quoted cells round-trip through export", (dir, store) => {
	const live = [row({ id: "2", key: "l:2", state: "open", note: 'a "b"' }), row({ id: "4", key: "l:4", state: "claimed" })];
	const archive = [
		row({ id: "5", key: "x:5", state: "open", note: "first" }),
		row({ id: "1", key: "x:1", state: "claimed", note: "n1" }),
		row({ id: "3", key: "x:3", state: "done", note: "n3" }),
		row({ id: "1", key: "x:1", state: "done", note: "again" }),
	];
	const liveText = formatTsv(live);
	const archiveText = formatTsv(archive);
	fs.writeFileSync(path.join(dir, "ledger.tsv"), liveText);
	fs.writeFileSync(path.join(dir, "archive.tsv"), archiveText);
	deepStrictEqual(db.readLive(store), parseTsv(liveText, "ledger.tsv"));
	deepStrictEqual(db.readArchive(store), parseTsv(archiveText, "archive.tsv"));
	const out = path.join(dir, "export");
	db.exportTsv(store, out);
	strictEqual(fs.readFileSync(path.join(out, "ledger.tsv"), "utf8"), formatTsv(parseTsv(liveText, "ledger.tsv")));
	strictEqual(fs.readFileSync(path.join(out, "archive.tsv"), "utf8"), formatTsv(parseTsv(archiveText, "archive.tsv")));
});

await check("U11: import happens once across repeated opens; an empty inbox reads nothing; an empty write creates only tombstones", (dir, store, botsDir) => {
	fs.writeFileSync(path.join(dir, "ledger.tsv"), formatTsv([row({ id: "1", key: "a" })]));
	fs.writeFileSync(path.join(dir, "archive.tsv"), formatTsv([row({ id: "2", key: "b", state: "done" })]));
	db.readLive(store);
	const records = () => rawQuery(botsDir, "SELECT record FROM bot_imports WHERE bot_slug = 'alfred' AND kind = 'rows'");
	const count = () => rawQuery(botsDir, "SELECT count(*) AS n FROM inbox_rows WHERE bot_slug = 'alfred'")[0].n;
	const first = { records: records(), rows: count() };
	db.readLive(store);
	db.readArchive(store);
	deepStrictEqual({ records: records(), rows: count() }, first);
	strictEqual(first.rows, 2);

	// A second bot with no legacy sources on the same root: a read returns [] and creates nothing in its inbox.
	const empty = path.join(dir, "empty");
	fs.mkdirSync(empty);
	const emptyStore = openStore(empty, "beta", botsDir);
	deepStrictEqual(db.readLive(emptyStore), []);
	deepStrictEqual(db.readArchive(emptyStore), []);
	deepStrictEqual(fs.readdirSync(empty), []);
	// The write goes to beta's own partition: ids start at 1, and the fence tombstones its legacy paths.
	db.withRows(emptyStore, (tx) => tx.insert(row({ key: "first" }), false));
	deepStrictEqual(ids(db.readLive(emptyStore)), ["1"]);
	deepStrictEqual(fs.readdirSync(empty).sort(), ["inbox.changed"]);
	deepStrictEqual(fs.readdirSync(empty).filter((n) => n.endsWith(".migrated")), []);
	deepStrictEqual(ids(db.readLive(store)), ["1"], "beta's write touched alfred's partition");
	deepStrictEqual(records(), first.records, "a write re-imported the bot");

	// A fresh root's empty inbox: a read creates nothing at all, a write fences the legacy paths with tombstones only.
	const fresh = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-db-empty-"));
	try {
		const freshInbox = path.join(fresh, "inbox");
		fs.mkdirSync(freshInbox);
		const freshBots = path.join(fresh, "bots");
		makeBot(freshBots, "alfred", { inbox: freshInbox });
		const freshStore = openStore(freshInbox, "alfred", freshBots);
		deepStrictEqual(db.readLive(freshStore), []);
		deepStrictEqual(fs.readdirSync(freshInbox), []);
		db.withRows(freshStore, (tx) => tx.insert(row({ key: "first" }), false));
		ok(fs.existsSync(path.join(freshBots, "wayne-bot.sqlite")), "the write created the state database");
		// Nothing was imported from any legacy file, so none of the three paths gains a tombstone.
		for (const name of ["ledger.tsv", "archive.tsv", "inbox.sqlite"])
			ok(!fs.existsSync(path.join(freshInbox, name)), `${name} was tombstoned though it never held bytes`);
		deepStrictEqual(fs.readdirSync(freshInbox).sort(), ["inbox.changed"]);
	} finally {
		fs.rmSync(fresh, { recursive: true, force: true });
	}
});

await check("U12: crash after commit is finished by the next open; a changed TSV fails naming both sha256", (dir, store) => {
	const p = (name) => path.join(dir, name);
	const seedLedger = formatTsv([row({ id: "1", key: "a" }), row({ id: "2", key: "b" })]);
	fs.writeFileSync(p("ledger.tsv"), seedLedger);
	// A crash after the commit leaves the record written but the fence not run: the TSV still holds the seed bytes.
	let crashed;
	try {
		importKind(store, db.ROWS_KIND, {
			onStep: (step) => {
				if (step === "after-commit") throw new Error("crash after commit");
			},
		});
	} catch (e) {
		crashed = e;
	}
	ok(crashed, "the injected crash did not stop the import");
	ok(!fs.existsSync(p("ledger.tsv.migrated")), "the fence ran before the crash");
	strictEqual(fs.readFileSync(p("ledger.tsv"), "utf8"), seedLedger);

	// Bytes changed before the fence completes fail it naming the path and both sha256; the bytes stay.
	const changed = formatTsv([row({ id: "1", key: "a", subject: "CHANGED" }), row({ id: "2", key: "b" })]);
	fs.writeFileSync(p("ledger.tsv"), changed);
	const err = expectInbox(() => db.readLive(store), "was written after the import");
	ok(err.message.includes(p("ledger.tsv")), err.message);
	ok(err.message.includes(sha256(changed)), err.message);
	ok(err.message.includes(sha256(seedLedger)), err.message);
	strictEqual(fs.readFileSync(p("ledger.tsv"), "utf8"), changed);

	// The next open with the original bytes finishes the fence: the rows are there once and the TSV is tombstoned.
	fs.writeFileSync(p("ledger.tsv"), seedLedger);
	deepStrictEqual(ids(db.readLive(store)), ["1", "2"]);
	strictEqual(fs.readFileSync(p("ledger.tsv.migrated"), "utf8"), seedLedger);
	strictEqual(fs.readFileSync(p("ledger.tsv"), "utf8"), TOMB("ledger.tsv"));
});

/** Run an import that must fail, then check the TSV bytes stayed, no backup appeared, and no row was written. */
function failingImport(dir, store, botsDir, ledgerText, archiveText, message) {
	fs.writeFileSync(path.join(dir, "ledger.tsv"), ledgerText);
	if (archiveText !== undefined) fs.writeFileSync(path.join(dir, "archive.tsv"), archiveText);
	const before = fs.readFileSync(path.join(dir, "ledger.tsv"), "utf8");
	expectInbox(() => db.readLive(store), message);
	strictEqual(fs.readFileSync(path.join(dir, "ledger.tsv"), "utf8"), before);
	ok(!fs.existsSync(path.join(dir, "ledger.tsv.migrated")));
	ok(!fs.existsSync(path.join(botsDir, "wayne-bot.sqlite")), "a failed import created the state database");
}

await check("U13: a bad header fails naming the file and leaves the bytes untouched", (dir, store, botsDir) => {
	failingImport(dir, store, botsDir, "not\tthe\theader\nx\n", undefined, "ledger.tsv: header is");
});

await check("U13: a non-integer id or a duplicate live id fails with file and line, untouched", (dir, store, botsDir) => {
	failingImport(dir, store, botsDir, formatTsv([row({ id: "x7", key: "a" })]), undefined, "ledger.tsv:2: id 'x7' is not a whole number");
});

await check("U13: two live rows with one id fail with the second row's line", (dir, store, botsDir) => {
	failingImport(dir, store, botsDir, formatTsv([row({ id: "3", key: "a" }), row({ id: "3", key: "b" })]), undefined, "ledger.tsv:3: id 3 appears twice among live rows");
});

await check("U13: a truncated row or a row with extra cells fails with file and line, untouched", (dir, store, botsDir) => {
	const checkCase = (sub, seedLedger, seedArchive, badFile, line, expectedCells) => {
		const subDir = path.join(dir, sub);
		fs.mkdirSync(subDir);
		const subBots = path.join(subDir, "bots");
		makeBot(subBots, "alfred", { inbox: subDir });
		const store = openStore(subDir, "alfred", subBots);
		const ledgerPath = path.join(subDir, "ledger.tsv");
		const archivePath = path.join(subDir, "archive.tsv");
		fs.writeFileSync(ledgerPath, seedLedger);
		fs.writeFileSync(archivePath, seedArchive);
		const badPath = path.join(subDir, badFile);
		const assertFailsCleanly = () => {
			const err = expectInbox(() => db.readLive(store), `${badPath}:${line}`);
			ok(err.message.includes(`${expectedCells} cells, expected 11`), err.message);
			strictEqual(fs.readFileSync(ledgerPath, "utf8"), seedLedger);
			strictEqual(fs.readFileSync(archivePath, "utf8"), seedArchive);
			ok(!fs.existsSync(`${ledgerPath}.migrated`));
			ok(!fs.existsSync(`${archivePath}.migrated`));
			ok(!fs.existsSync(path.join(subBots, "wayne-bot.sqlite")), "a failed import created the state database");
		};
		assertFailsCleanly();
		assertFailsCleanly();
	};

	const truncatedRow = ["2", "b", "subject", "2026-12-09 10:00", "test", "test"].join("\t");
	checkCase(
		"truncated",
		formatTsv([row({ id: "3", key: "live" })]),
		`${formatTsv([row({ id: "1", key: "a", state: "done" })])}${truncatedRow}\n`,
		"archive.tsv",
		3,
		6,
	);

	checkCase(
		"extra",
		`${formatTsv([row({ id: "2", key: "live" })]).replace(/\n$/, "")}\textra\n`,
		formatTsv([row({ id: "1", key: "arch", state: "done" })]),
		"ledger.tsv",
		2,
		12,
	);
});

await check("U14: two processes opening one unimported 2,000-row inbox at once import it once", async (dir, store, botsDir) => {
	const rows = Array.from({ length: 2000 }, (_, i) => row({ id: String(i + 1), key: `r:${i}` }));
	fs.writeFileSync(path.join(dir, "ledger.tsv"), formatTsv(rows));
	const code = `const { readLive } = await import(${JSON.stringify(ROWS_URL)});
const { openStore } = await import(${JSON.stringify(STORE_URL)});
console.log(readLive(openStore(process.argv[1], "alfred", process.argv[2])).length);`;
	const [a, b] = await Promise.all([runChild(code, [dir, botsDir]), runChild(code, [dir, botsDir])]);
	strictEqual(a.status, 0, a.stderr);
	strictEqual(b.status, 0, b.stderr);
	strictEqual(a.stdout.trim(), "2000");
	strictEqual(b.stdout.trim(), "2000");
	strictEqual(rawQuery(botsDir, "SELECT count(*) AS n FROM inbox_rows WHERE bot_slug = 'alfred'")[0].n, 2000);
	strictEqual(rawQuery(botsDir, "SELECT count(*) AS n FROM bot_imports WHERE bot_slug = 'alfred' AND kind = 'rows'")[0].n, 1);
});

await check("U31: a writer that waits past the busy timeout raises the driver's error as InboxError", async (dir, store, botsDir) => {
	db.withRows(store, (tx) => tx.insert(row({ key: "seed" }), false));
	const holder = await holdWriteLock(path.join(botsDir, "wayne-bot.sqlite"));
	const saved = process.env.INBOX_LOCK_WAIT_MS;
	process.env.INBOX_LOCK_WAIT_MS = "200";
	try {
		const err = expectInbox(() => db.withRows(store, (tx) => tx.insert(row({ key: "blocked" }), false)), "database is locked");
		ok(/database is locked/.test(err.message), err.message);
	} finally {
		if (saved === undefined) delete process.env.INBOX_LOCK_WAIT_MS;
		else process.env.INBOX_LOCK_WAIT_MS = saved;
		holder.kill();
	}
});

await check("U31: bin/inbox exits 1 with Error: database is locked and no stack trace while another process holds the write lock", async (dir, store, botsDir) => {
	fs.writeFileSync(path.join(dir, "ledger.tsv"), formatTsv([row({ id: "1", key: "seed" })]));
	db.readLive(store);
	const holder = await holdWriteLock(path.join(botsDir, "wayne-bot.sqlite"));
	const env = { ...process.env, WAYNE_BOT_INBOX: dir, WAYNE_BOTS_DIR: botsDir, INBOX_LOCK_WAIT_MS: "200" };
	try {
		const res = spawnSync(path.join(INBOX, "..", "bin", "inbox"), ["ask", "--key", "k", "x"], { env });
		strictEqual(res.status, 1, res.stderr.toString());
		const stderr = res.stderr.toString();
		ok(stderr.startsWith("Error: "), stderr);
		ok(stderr.includes("database is locked"), stderr);
		ok(!stderr.includes("\n    at "), stderr);
	} finally {
		await new Promise((resolve) => {
			holder.once("exit", resolve);
			holder.kill();
		});
	}
});

await check("U35: a committed write signals inbox.changed; a read and a rolled-back write signal nothing the watcher accepts", async (dir, store) => {
	const { isInboxSignal } = await jiti.import("../delivery.ts");
	db.withRows(store, (tx) => tx.insert(row({ key: "seed" }), false));
	const names = [];
	const watcher = fs.watch(dir, (_event, name) => names.push(name));
	const settle = () => new Promise((resolve) => setTimeout(resolve, 300));
	try {
		db.withRows(store, (tx) => tx.insert(row({ key: "written" }), false));
		await settle();
		ok(names.includes("inbox.changed"), `no inbox.changed event after a commit: ${names}`);

		names.length = 0;
		db.readLive(store);
		await settle();
		deepStrictEqual(names.filter(isInboxSignal), []);

		names.length = 0;
		try {
			db.withRows(store, (tx) => {
				tx.insert(row({ key: "rolled" }), false);
				throw new Error("rolled back on purpose");
			});
		} catch (e) {
			strictEqual(e.message, "rolled back on purpose");
		}
		await settle();
		deepStrictEqual(names.filter(isInboxSignal), []);
	} finally {
		watcher.close();
	}
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
