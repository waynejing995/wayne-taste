/**
 * U19: three concurrent writers against one board file. Three children (authors a, b, c) each run 30
 * `bin/board` mutations in a shell loop — 10 `create` owned by the next bot, then 10 `update --status
 * working` and 10 `@<third-bot>` comments on their own cards — while the other two do the same against
 * the same file. Every command must exit 0 (writers queue on busy_timeout, never SQLITE_BUSY), and the
 * committed state is exactly 30 cards, 30 comments, 90 board_events and 120 wakes: one wake per create
 * (owner), one per status change (owner), two per comment (owner + mentioned third bot), and all
 * (event_id, target_bot) pairs distinct.
 *
 *   node tests/board-concurrency.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const BOARD = join(PKG, "bin", "board");
const BOT = join(PKG, "bin", "bot");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-conc-"));
const env = { ...process.env, HOME: join(tmp, "home"), WAYNE_BOTS_DIR: join(tmp, "bots") };
delete env.WAYNE_BOT;
mkdirSync(env.HOME, { recursive: true });
for (const slug of ["a", "b", "c"]) {
	const r = spawnSync(BOT, ["new", slug], { encoding: "utf8", env });
	strictEqual(r.status, 0, `bin/bot new ${slug}: ${r.stderr}`);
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

/** One child's 30 mutations: 10 creates (owner = the next bot), then 10 status updates and 10 @third-bot comments on its own cards. */
function childScript(author, owner, third) {
	return [
		"fail=0",
		`for i in $(seq 1 10); do "$BOARD" create "card-${author}-$i" --owner ${owner} --author ${author} || fail=$((fail+1)); done`,
		// `list` prints `#id  status  owner  title`; the child picks its own cards out of the concurrent noise by its title prefix.
		`ids=$("$BOARD" list | awk -v p="card-${author}-" '$4 ~ "^"p {print substr($1, 2)}')`,
		`[ "$(echo $ids | wc -w)" -eq 10 ] || { echo "child ${author}: expected its 10 cards, got: $ids" >&2; exit 2; }`,
		`for id in $ids; do "$BOARD" update "$id" --status working --author ${author} || fail=$((fail+1)); done`,
		`for id in $ids; do "$BOARD" comment "$id" --author ${author} -- "@${third} please check #$id" || fail=$((fail+1)); done`,
		"exit $fail",
	].join("\n");
}

/** Run one child; resolves with its exit status and combined stderr. */
function runChild(author, owner, third) {
	return new Promise((resolve, reject) => {
		const child = spawn("bash", ["-c", childScript(author, owner, third)], { env: { ...env, BOARD }, cwd: PKG });
		let stderr = "";
		child.stderr.setEncoding("utf8").on("data", (d) => (stderr += d));
		child.on("error", reject);
		child.on("close", (status) => resolve({ author, status, stderr }));
	});
}

try {
	await check("U19: 3 children x 30 mutations: every command exits 0, no SQLITE_BUSY or lock, exact rows and wakes", async () => {
		// child X authors as X, creates owned by the next bot, and mentions the third in comments.
		const trios = [
			["a", "b", "c"],
			["b", "c", "a"],
			["c", "a", "b"],
		];
		const results = await Promise.all(trios.map(([author, owner, third]) => runChild(author, owner, third)));
		for (const r of results) {
			strictEqual(r.status, 0, `child ${r.author} exited ${r.status}; stderr:\n${r.stderr}`);
			ok(!/SQLITE_BUSY|database is locked/i.test(r.stderr), `child ${r.author} hit a lock: ${r.stderr}`);
		}

		const jiti = createJiti(import.meta.url, { interopDefault: true });
		const { openBoard } = await jiti.import("../state/board.ts");
		const db = openBoard({ root: env.WAYNE_BOTS_DIR, busyTimeoutMs: 5000, create: false });
		ok(db, "the board file is missing after 90 mutations");
		try {
			const count = (sql) => Number(db.prepare(sql).get().n);
			strictEqual(count("SELECT COUNT(*) AS n FROM board_cards"), 30, "board_cards");
			strictEqual(count("SELECT COUNT(*) AS n FROM board_comments"), 30, "board_comments");
			strictEqual(count("SELECT COUNT(*) AS n FROM board_events"), 90, "board_events");
			strictEqual(count("SELECT COUNT(*) AS n FROM board_wakes"), 120, "board_wakes");
			strictEqual(count("SELECT COUNT(DISTINCT event_id || ':' || target_bot) AS n FROM board_wakes"), 120, "(event_id, target_bot) pairs");
			// Wake math per kind: create 30 (owner), status 30 (owner), comment 60 (owner + mentioned third bot).
			deepStrictEqual(
				db
					.prepare("SELECT e.kind AS kind, COUNT(w.id) AS n FROM board_wakes w JOIN board_events e ON e.id = w.event_id GROUP BY e.kind ORDER BY kind")
					.all()
					.map((r) => ({ ...r })),
				[
					{ kind: "comment", n: 60 },
					{ kind: "created", n: 30 },
					{ kind: "status", n: 30 },
				],
			);
		} finally {
			db.close();
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
