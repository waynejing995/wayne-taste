/**
 * U4, U5, U6 (I2): the generic import-and-fence, proven on a test-only kind with two JSON sources, and the
 * rules.yaml rewriter.
 *
 * State lives under a mkdtemp root (WAYNE_BOTS_DIR and HOME point there); nothing touches ~/.wayne.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { withBotRead, withRead } = await jiti.import("../state/db.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { InboxError } = await jiti.import("../inbox/cli/ledger.ts");
const { readCursor, writeCursor } = await jiti.import("../inbox/cli/github/cursor.ts");
const {
	importKind,
	isImported,
	registerKind,
	rewriteRules,
	tombstoneLine,
} = await jiti.import("../state/legacy-import.ts");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** A test-only kind: two JSON files, inserted into meta so the second run can prove it inserted nothing. */
const TEST_KIND = {
	kind: "rows",
	locks: ["a.json.lock", "b.json.lock"],
	sources: ["a.json", "b.json"],
	read(store) {
		const read = (name) => {
			const file = store.file(name);
			if (!existsSync(file)) return [];
			const text = readFileSync(file, "utf8");
			// A Wave 1 tombstone is already moved: the kind reads it as absent.
			if (text.startsWith("# moved to ")) return [];
			return JSON.parse(text);
		};
		return { a: read("a.json"), b: read("b.json") };
	},
	insert(db, store, payload) {
		const n = payload.a.length + payload.b.length;
			db.prepare("INSERT INTO meta (k, v) VALUES (?, ?)").run(`test-import:${store.slug}`, String(n));
		return { items: n };
	},
};

/** A test-only cursors kind: the legacy `cursors/github.json`, imported into the cursors table as its raw text. */
const CURSOR_KIND = {
	kind: "cursors",
	locks: ["cursors/github.json.lock"],
	sources: ["cursors/github.json"],
	read(store) {
		const file = store.file("cursors/github.json");
		if (!existsSync(file)) return null;
		const text = readFileSync(file, "utf8");
		// A Wave 1 tombstone is already moved: the kind reads it as absent.
		if (text.startsWith("# moved to ")) return null;
		return text;
	},
	insert(db, store, payload) {
		if (payload === null) return { cursors: 0 };
		db.prepare("INSERT INTO cursors (bot_slug, name, value, updated_at) VALUES (?, ?, ?, ?)")
			.run(store.slug, "github", payload, new Date().toISOString());
		return { cursors: 1 };
	},
};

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

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-state-import-"));
const saved = { HOME: process.env.HOME, WAYNE_BOTS_DIR: process.env.WAYNE_BOTS_DIR };
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
const stderr = [];
const write = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
	stderr.push(String(chunk));
	return write(chunk, ...rest);
};

function fresh(slug) {
	const root = process.env.WAYNE_BOTS_DIR;
	const bot = makeBot(root, slug);
	mkdirSync(bot.inbox, { recursive: true });
	return openStore(bot.inbox, slug, root);
}

function record(store, kind) {
	return withRead(store.root, undefined, (db) => {
		const row = db.prepare("SELECT record, fenced_at FROM bot_imports WHERE bot_slug = ? AND kind = ?").get(store.slug, kind);
		return row ? { record: JSON.parse(row.record), fenced_at: row.fenced_at } : undefined;
	});
}

try {
	registerKind(TEST_KIND);
	registerKind(CURSOR_KIND);

	await check("U4: import twice inserts nothing the second time, prints nothing, and leaves one bot_imports row", () => {
		const store = fresh("u4");
		writeFileSync(store.file("a.json"), `${JSON.stringify([{ id: 1 }, { id: 2 }])}\n`);
		writeFileSync(store.file("b.json"), `${JSON.stringify([{ id: 3 }])}\n`);
		const before = stderr.length;
		const first = importKind(store, TEST_KIND);
		strictEqual(isImported(store, "rows"), true);
		const inserted = withRead(store.root, undefined, (db) => db.prepare("SELECT v FROM meta WHERE k = ?").get(`test-import:${store.slug}`)?.v);
		strictEqual(inserted, "3");
		const lines = stderr.slice(before).join("");
		ok(lines.includes("imported u4 rows:"), `first import printed nothing: ${JSON.stringify(lines)}`);
		const rec = record(store, "rows");
		ok(rec?.fenced_at, "fenced_at was not written");
		strictEqual(readFileSync(store.file("a.json"), "utf8"), `${tombstoneLine("a.json")}\n`);
		strictEqual(readFileSync(store.file("b.json"), "utf8"), `${tombstoneLine("b.json")}\n`);
		ok(existsSync(store.file("a.json.migrated")));
		const again = stderr.length;
		const second = importKind(store, TEST_KIND);
		strictEqual(stderr.length, again, `second import printed: ${stderr.slice(again).join("")}`);
		const rows = withRead(store.root, 0, (db) => Number(db.prepare("SELECT count(*) AS n FROM bot_imports WHERE bot_slug = ? AND kind = ?").get(store.slug, "rows")?.n));
		strictEqual(rows, 1);
		const still = withRead(store.root, undefined, (db) => db.prepare("SELECT v FROM meta WHERE k = ?").get(`test-import:${store.slug}`)?.v);
		strictEqual(still, "3", "the second import inserted again");
		deepStrictEqual(first.counts, { items: 3 });
		deepStrictEqual(second.counts, { items: 3 });
		// A source that was never there stays absent: a tombstone would make the next process re-import the bot.
		const missing = fresh("u4miss");
		writeFileSync(missing.file("a.json"), "[]\n");
		importKind(missing, TEST_KIND);
		ok(!existsSync(missing.file("b.json")), "a source that was never there was tombstoned");
		// A Wave 1 tombstone is already moved: not imported, not sha-checked, not linked.
		const moved = fresh("u4moved");
		writeFileSync(moved.file("a.json"), "# moved to inbox.sqlite (see a.json.migrated)\n");
		writeFileSync(moved.file("b.json"), "[]\n");
		importKind(moved, TEST_KIND);
		strictEqual(readFileSync(moved.file("a.json"), "utf8"), "# moved to inbox.sqlite (see a.json.migrated)\n");
		ok(!existsSync(moved.file("a.json.migrated")));
		// withBotRead runs the registered kinds through the hook before the read. The rows kind's sources were never
		// there, so the fence leaves them absent rather than tombstoning them.
		const hooked = fresh("u4hook");
		writeFileSync(hooked.file("a.json"), "[]\n");
		writeFileSync(hooked.file("b.json"), "[]\n");
		withBotRead(hooked, 0, () => 0);
		ok(!existsSync(hooked.file("ledger.tsv")), "a source that was never there was tombstoned");
		ok(!existsSync(hooked.file("archive.tsv")));
		ok(!existsSync(hooked.file("inbox.sqlite")));
		strictEqual(readFileSync(hooked.file("a.json"), "utf8"), "[]\n");
	});

	await check("U5: bytes changed between commit and fence fail naming the path and both sha256; rows stay; restoring the bytes finishes the fence", () => {
		const store = fresh("u5");
		const original = `${JSON.stringify([{ id: 1 }])}\n`;
		writeFileSync(store.file("a.json"), original);
		writeFileSync(store.file("b.json"), `${JSON.stringify([])}\n`);
		const imported = sha256(original);
		let thrown;
		try {
			importKind(store, TEST_KIND, {
				onStep(step, file) {
					if (step === "after-commit" && file === undefined) writeFileSync(store.file("a.json"), `${JSON.stringify([{ id: 9 }])}\n`);
				},
			});
		} catch (e) {
			thrown = e;
		}
		ok(thrown instanceof InboxError, `expected InboxError, got ${thrown}`);
		const changed = sha256(readFileSync(store.file("a.json")));
		ok(thrown.message.includes(store.file("a.json")), thrown.message);
		ok(thrown.message.includes(changed) && thrown.message.includes(imported), thrown.message);
		strictEqual(isImported(store, "rows"), true, "the committed rows were rolled back");
		ok(!existsSync(store.file("a.json.migrated")), "a mismatched file was linked");
		writeFileSync(store.file("a.json"), original);
		importKind(store, TEST_KIND);
		strictEqual(readFileSync(store.file("a.json"), "utf8"), `${tombstoneLine("a.json")}\n`);
		strictEqual(sha256(readFileSync(store.file("a.json.migrated"))), imported);
		ok(record(store, "rows")?.fenced_at, "the rerun did not finish the fence");
	});

	await check("U6: removing a key keeps comments outside it and key order; the first rewrite links the original bytes; a no-op writes nothing", () => {
		const store = fresh("u6");
		const original = [
			"# keep this header",
			"github:",
			"  acme:",
			"    - action: log",
			"agent_watch: # drop me",
			"  - name: one",
			"# keep this footer",
			"schedule:",
			"  - name: daily",
			"",
		].join("\n");
		writeFileSync(store.file("rules.yaml"), original);
		const before = statSync(store.file("rules.yaml"));
		rewriteRules(store, (doc) => {
			doc.delete("agent_watch");
			return { lifted: ["agent_watch"] };
		});
		const text = readFileSync(store.file("rules.yaml"), "utf8");
		ok(text.includes("# keep this header"), text);
		ok(text.includes("# keep this footer"), text);
		ok(!text.includes("agent_watch"), text);
		ok(text.indexOf("github:") < text.indexOf("schedule:"), text);
		ok(existsSync(store.file("rules.yaml.migrated")));
		strictEqual(readFileSync(store.file("rules.yaml.migrated"), "utf8"), original);
		const mtime = statSync(store.file("rules.yaml")).mtimeMs;
		rewriteRules(store, () => ({ lifted: [] }));
		strictEqual(statSync(store.file("rules.yaml")).mtimeMs, mtime, "a no-op edit wrote the file");
		strictEqual(readFileSync(store.file("rules.yaml"), "utf8"), text);
		ok(before.mtimeMs <= mtime);
	});

	await check("U6: a kind whose source is rules.yaml rewrites it and never tombstones it; a second kind removes another key and keeps the first backup", () => {
		const store = fresh("u6kind");
		const original = "# header\nagent_watch:\n  - name: one\nschedule:\n  - name: daily\n    next_fire: '2026-12-09 10:00'\n";
		writeFileSync(store.file("rules.yaml"), original);
		const agents = {
			kind: "agents",
			locks: ["rules.yaml.lock"],
			sources: ["rules.yaml"],
			read: (s) => readFileSync(s.file("rules.yaml"), "utf8"),
			insert: () => ({ watches: 1 }),
			rules: (doc) => {
				doc.delete("agent_watch");
				return { lifted: ["agent_watch"] };
			},
		};
		const schedule = {
			kind: "schedule",
			locks: ["rules.yaml.lock"],
			sources: ["rules.yaml"],
			read: (s) => readFileSync(s.file("rules.yaml"), "utf8"),
			insert: () => ({ jobs: 1 }),
			rules: (doc) => {
				const jobs = doc.get("schedule");
				if (jobs?.items) for (const item of jobs.items) item.delete("next_fire");
				return { lifted: ["schedule.next_fire"] };
			},
		};
		importKind(store, agents);
		const afterAgents = readFileSync(store.file("rules.yaml"), "utf8");
		ok(!afterAgents.startsWith("# moved to "), afterAgents);
		ok(!afterAgents.includes("agent_watch"), afterAgents);
		ok(afterAgents.includes("next_fire"), afterAgents);
		strictEqual(readFileSync(store.file("rules.yaml.migrated"), "utf8"), original);
		importKind(store, schedule);
		const afterSchedule = readFileSync(store.file("rules.yaml"), "utf8");
		ok(!afterSchedule.includes("next_fire"), afterSchedule);
		ok(afterSchedule.includes("daily"), afterSchedule);
		strictEqual(readFileSync(store.file("rules.yaml.migrated"), "utf8"), original);
	});

	await check("U6: an edit that deletes nothing writes nothing and creates no .migrated", () => {
		const store = fresh("u6b");
		const original = "# header\ngithub:\n  acme:\n    - action: log\n";
		writeFileSync(store.file("rules.yaml"), original);
		const mtime = statSync(store.file("rules.yaml")).mtimeMs;
		rewriteRules(store, (doc) => {
			doc.delete("absent");
			return { lifted: [] };
		});
		strictEqual(statSync(store.file("rules.yaml")).mtimeMs, mtime);
		strictEqual(readFileSync(store.file("rules.yaml"), "utf8"), original);
		ok(!existsSync(store.file("rules.yaml.migrated")));
	});

	await check("U6: an edit that changes only formatting writes nothing", () => {
		const store = fresh("u6fmt");
		// A flow mapping yaml 2.x would reserialize as a block: the bytes must stay.
		const original = "github: {acme: [{action: log}]}\n";
		writeFileSync(store.file("rules.yaml"), original);
		const mtime = statSync(store.file("rules.yaml")).mtimeMs;
		rewriteRules(store, (doc) => {
			doc.get("github");
			return { lifted: [] };
		});
		strictEqual(readFileSync(store.file("rules.yaml"), "utf8"), original);
		strictEqual(statSync(store.file("rules.yaml")).mtimeMs, mtime);
		ok(!existsSync(store.file("rules.yaml.migrated")));
	});

	await check("U45: an older build that read the cursor before the import renames valid JSON over the tombstone; the next access throws naming the path until the file is deleted, and the DB keeps the imported value", () => {
		const store = fresh("u45");
		const cursor = { version: 1, prs: { "o/r": "2026-12-08T12:00:00Z" }, events: {} };
		writeCursor(store, cursor);
		// The older build's reader holds the pre-import cursor: it will rename its next position over whatever is there.
		deepStrictEqual(readCursor(store), cursor);
		// The import runs through a bot-scoped access; github.json becomes a tombstone and the bot is memoized.
		withBotRead(store, 0, () => 0);
		strictEqual(readFileSync(store.file("cursors", "github.json"), "utf8"), `${tombstoneLine("github.json")}\n`);
		const quiet = stderr.length;
		withBotRead(store, 0, () => 0);
		strictEqual(stderr.length, quiet, "the second access re-imported");
		// The older build, unaware of the tombstone, renames fresh valid JSON (the legacy writeCursor shape) over it.
		writeCursor(store, { version: 1, prs: { "o/r": "2026-12-09T12:00:00Z" }, events: {} });
		let thrown;
		try {
			withBotRead(store, 0, () => 0);
		} catch (e) {
			thrown = e;
		}
		ok(thrown instanceof InboxError, `expected InboxError, got ${thrown}`);
		ok(thrown.message.includes(store.file("cursors", "github.json")), thrown.message);
		ok(thrown.message.includes("rewritten by an older wayne-bot build"), thrown.message);
		// With the rebuilt file gone the access succeeds, and the database holds the imported cursor.
		rmSync(store.file("cursors", "github.json"));
		const value = withBotRead(store, undefined, (db) => db.prepare("SELECT value FROM cursors WHERE bot_slug = ? AND name = ?").get(store.slug, "github")?.value);
		strictEqual(value, `${JSON.stringify(cursor, null, 2)}\n`);
	});

	await check("U45: an older build that creates a source the import never saw is caught on the next access, without a tombstone having been written", () => {
		const store = fresh("u45absent");
		// The rows kind's sources were never there: the import records them and leaves them absent.
		withBotRead(store, 0, () => 0);
		ok(!existsSync(store.file("inbox.sqlite")), "a source that was never there was tombstoned");
		// The older build, which read the path before the import, creates the file afterwards.
		writeFileSync(store.file("inbox.sqlite"), "not a database\n");
		let thrown;
		try {
			withBotRead(store, 0, () => 0);
		} catch (e) {
			thrown = e;
		}
		ok(thrown instanceof InboxError, `expected InboxError, got ${thrown}`);
		ok(thrown.message.includes(store.file("inbox.sqlite")), thrown.message);
		ok(thrown.message.includes("rewritten by an older wayne-bot build"), thrown.message);
		// With the rebuilt file gone the access succeeds again.
		rmSync(store.file("inbox.sqlite"));
		strictEqual(withBotRead(store, 0, () => 0), 0);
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
