/**
 * U12, U13, U14 (I5): then-actions and cursors on the shared state database.
 *
 *   node tests/thens-cursors-import.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { withRead } = await jiti.import("../state/db.ts");
const { getCursor, putCursor } = await jiti.import("../state/cursors.ts");
const { tombstoneLine } = await jiti.import("../state/legacy-import.ts");
const { readLive } = await jiti.import("../state/rows.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { InboxError, recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { readThens } = await jiti.import("../inbox/cli/thens.ts");
const { readObserved, updateObserved } = await jiti.import("../inbox/cli/observed.ts");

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

const tmp = mkdtempSync(join(tmpdir(), "thens-cursors-import-"));
const savedBots = process.env.WAYNE_BOTS_DIR;
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");

function fresh(slug) {
	const root = process.env.WAYNE_BOTS_DIR;
	const bot = makeBot(root, slug);
	mkdirSync(bot.inbox, { recursive: true });
	return openStore(bot.inbox, slug, root);
}

try {
	await check("U12: thens.json with reminded as number, string, boolean and unknown generation round-trips via readThens; file becomes tombstone", () => {
		const store = fresh("u12");
		const legacy = [
			{ row: "10", n: 1, when: "at:2026-12-09 10:00", action: "num reminded", added: "2026-12-09 09:00", after: 5, fired: "2026-12-09 10:00", reminded: 2, remindedAt: "2026-12-09 11:00", generation: "gen-1" },
			{ row: "2", n: 1, when: "at:2026-12-09 10:00", action: "str reminded", added: "2026-12-09 09:00", after: 1, fired: "2026-12-09 10:00", reminded: "2026-12-09 10:10", generation: "gen-2" },
			{ row: "7", n: 2, when: "pr-merged:o/r#3", action: "bool reminded", added: "2026-12-09 09:00", after: 3, fired: "2026-12-09 10:00", reminded: true, done: "2026-12-09 10:20", note: "ok", baseline: { version: "abc", said: "done:" } },
		];
		const raw = `${JSON.stringify(legacy, null, 2)}\n`;
		writeFileSync(store.file("thens.json"), raw);

		const got = readThens(store);
		deepStrictEqual(got, legacy, "file order, mixed reminded types and unknown fields preserved");
		strictEqual(readFileSync(store.file("thens.json"), "utf8"), `${tombstoneLine("thens.json")}\n`);
		strictEqual(readFileSync(store.file("thens.json.migrated"), "utf8"), raw);
		const doneFlags = withRead(store.root, [], (db) =>
			db.prepare("SELECT row_id, n, done FROM thens WHERE bot_slug = ? ORDER BY rowid").all(store.slug).map((r) => [r.row_id, r.n, r.done]),
		);
		deepStrictEqual(doneFlags, [[10, 1, 0], [2, 1, 0], [7, 2, 1]]);
	});

	await check("U13: updateObserved change callback calling recordDirect completes within 2 s and stores both row and observed value", async () => {
		const store = fresh("u13");
		mkdirSync(store.file("cursors"), { recursive: true });
		writeFileSync(store.file("cursors", "agents.json"), JSON.stringify({ watches: { prev: { phase: "working", at: 100, by: "probe" } } }));

		const t0 = Date.now();
		const res = await updateObserved(store, (state) => {
			const rowReply = recordDirect(store, "agents", "do", "u13:row", "u13 agent", "agent-no-result", "note from observed callback", "", "coordinator");
			state.watches.alpha = { phase: "idle", at: 200, by: "probe", active: 200 };
			return rowReply;
		});
		const elapsed = Date.now() - t0;
		ok(elapsed < 2000, `updateObserved took ${elapsed} ms`);
		ok(res.startsWith("do "), res);
		strictEqual(readLive(store).filter((r) => r.key === "agents:u13:row").length, 1);
		deepStrictEqual(readObserved(store).watches.alpha, { phase: "idle", at: 200, by: "probe", active: 200 });
		strictEqual(readObserved(store).watches.prev.phase, "working");
	});

	await check("U14: all six live cursors round-trip on import; dead cursor files stay untouched and unimported", () => {
		const store = fresh("u14");
		mkdirSync(store.file("cursors"), { recursive: true });
		const gh = { version: 1, prs: { "o/r": "2026-12-08T10:00:00Z" }, notifications: "2026-12-08T09:00:00Z", events: { "o/r": "ts:2026-12-08T10:00:00.000Z" } };
		const obs = { watches: { w1: { phase: "working", at: 1000, by: "event" } }, digest: { at: 500 } };
		const ev = { hosts: { local: { offset: 123, inode: 456 } }, names: { legacy: 1 } };
		const said = { w1: { session: "s1", said: "deadbeef12345678" } };
		const dead = {
			"agent-watch.json": '{"w1":{"alive":true}}\n',
			"teams-digest.since": "2026-12-01T00:00:00Z\n",
			"outlook-inbox.since": "2026-12-01T00:00:00Z\n",
		};
		writeFileSync(store.file("cursors", "github.json"), JSON.stringify(gh));
		writeFileSync(store.file("cursors", "agents.json"), JSON.stringify(obs));
		writeFileSync(store.file("cursors", "agent-events.json"), JSON.stringify(ev));
		writeFileSync(store.file("cursors", "agent-said.json"), JSON.stringify(said));
		writeFileSync(store.file("cursors", "github-prs.since"), "2026-12-01T00:00:00Z\n");
		writeFileSync(store.file("cursors", "session-push.id"), "42\n");
		for (const [name, content] of Object.entries(dead)) writeFileSync(store.file("cursors", name), content);

		deepStrictEqual(getCursor(store, "github"), gh);
		deepStrictEqual(getCursor(store, "observed"), obs);
		deepStrictEqual(getCursor(store, "agent-events"), ev);
		deepStrictEqual(getCursor(store, "agent-said"), said);
		strictEqual(getCursor(store, "github-prs-seed"), "2026-12-01T00:00:00Z");
		strictEqual(getCursor(store, "session-push"), 42);

		for (const file of ["github.json", "agents.json", "agent-events.json", "agent-said.json", "github-prs.since", "session-push.id"]) {
			strictEqual(readFileSync(store.file("cursors", file), "utf8"), `${tombstoneLine(file)}\n`, `${file} was not tombstoned`);
			ok(existsSync(store.file("cursors", `${file}.migrated`)), `${file}.migrated missing`);
		}
		for (const [name, content] of Object.entries(dead)) {
			strictEqual(readFileSync(store.file("cursors", name), "utf8"), content, `${name} must stay untouched`);
			ok(!existsSync(store.file("cursors", `${name}.migrated`)), `${name}.migrated must not exist`);
		}
		const names = withRead(store.root, [], (db) =>
			db.prepare("SELECT name FROM cursors WHERE bot_slug = ? ORDER BY name").all(store.slug).map((r) => String(r.name)),
		);
		deepStrictEqual(names, ["agent-events", "agent-said", "github", "github-prs-seed", "observed", "session-push"]);

		// A direct putCursor overwrites cleanly and persists as JSON.
		putCursor(store, "session-push", 99);
		strictEqual(getCursor(store, "session-push"), 99);

		// A post-fence overwrite by an older writer self-heals on the next cursor read: kept as .stray-*, re-tombstoned, DB cursor kept.
		writeFileSync(store.file("cursors", "session-push.id"), "77\n");
		strictEqual(getCursor(store, "session-push"), 99);
		strictEqual(readFileSync(store.file("cursors", "session-push.id"), "utf8"), `${tombstoneLine("session-push.id")}\n`);
		const strayPush = readdirSync(store.file("cursors")).find((f) => f.startsWith("session-push.id.stray-"));
		ok(strayPush, "expected session-push.id.stray-*");
		strictEqual(readFileSync(store.file("cursors", strayPush), "utf8"), "77\n");
	});
} finally {
	if (savedBots === undefined) delete process.env.WAYNE_BOTS_DIR;
	else process.env.WAYNE_BOTS_DIR = savedBots;
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
