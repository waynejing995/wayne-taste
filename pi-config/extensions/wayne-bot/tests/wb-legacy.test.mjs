/**
 * U18–U20 (I4): legacy entrypoint compatibility — `legacyArgv` mapping table, Tern `bin/board` and `bin/bot`
 * contracts, and shell jobs running `inbox` and `watch-prs.sh` symlinks via `schedule exec`.
 */
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..");
const BIN_BOARD = join(PKG, "bin", "board");
const BIN_BOT = join(PKG, "bin", "bot");
const BIN_WB = join(PKG, "bin", "wb");

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { legacyArgv } = await jiti.import("../wb/cli.ts");
const { createBot } = await jiti.import("../bots/registry.ts");

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

await check("U18: legacyArgv maps every legacy entrypoint row and leaves wb / unknown names unchanged", () => {
	const cases = [
		// inbox lifted nouns (preserving leading --bot)
		["inbox", ["pr", "ls"], ["pr", "ls"]],
		["inbox", ["--bot", "alpha", "pr", "watch", "o/r#1", "--owner", "a"], ["--bot", "alpha", "pr", "watch", "o/r#1", "--owner", "a"]],
		["inbox", ["--bot=alpha", "agent", "ls"], ["--bot=alpha", "agent", "ls"]],
		["inbox", ["dispatch", "--dry-run"], ["dispatch", "--dry-run"]],
		["inbox", ["--bot", "alpha", "schedule", "ls"], ["--bot", "alpha", "schedule", "ls"]],
		// inbox board -> inbox teams-board (list -> ls)
		["inbox", ["board", "list"], ["inbox", "teams-board", "ls"]],
		["inbox", ["board", "list", "--help"], ["inbox", "teams-board", "ls", "--help"]],
		["inbox", ["--bot", "alpha", "board", "upsert", "t1", "--status", "working"], ["--bot", "alpha", "inbox", "teams-board", "upsert", "t1", "--status", "working"]],
		["inbox", ["board", "done", "t1"], ["inbox", "teams-board", "done", "t1"]],
		["inbox", ["board", "setup"], ["inbox", "teams-board", "setup"]],
		["inbox", ["board"], ["inbox", "teams-board"]],
		// other inbox
		["inbox", ["ls"], ["inbox", "ls"]],
		["inbox", ["--bot", "alpha", "ask", "--key", "k", "hi"], ["--bot", "alpha", "inbox", "ask", "--key", "k", "hi"]],
		["inbox", [], ["inbox"]],
		["inbox", ["--help"], ["inbox", "--help"]],
		// board
		["board", ["list"], ["board", "ls"]],
		["board", ["list", "--all"], ["board", "ls", "--all"]],
		["board", ["update", "1", "--status", "working"], ["board", "update", "1", "--status", "working"]],
		["board", [], ["board"]],
		["board", ["--help"], ["board", "--help"]],
		// bot
		["bot", ["db", "status"], ["db", "status"]],
		["bot", ["db", "import", "--dry-run"], ["db", "import", "--dry-run"]],
		["bot", ["new", "alpha"], ["bot", "new", "alpha"]],
		["bot", ["ls"], ["bot", "ls"]],
		["bot", [], ["bot"]],
		// dispatch
		["dispatch", ["--brief", "b.md"], ["dispatch", "--brief", "b.md"]],
		["dispatch", [], ["dispatch"]],
		// watch-prs.sh
		["watch-prs.sh", ["--dry-run", "o/r"], ["inbox", "github", "poll", "--dry-run", "o/r"]],
		["watch-prs.sh", [], ["inbox", "github", "poll"]],
		// identity for wb and unknown argv0
		["wb", ["board", "ls"], ["board", "ls"]],
		["wb", ["--bot", "alpha", "inbox", "ls"], ["--bot", "alpha", "inbox", "ls"]],
		["unknown-cmd", ["foo", "bar"], ["foo", "bar"]],
	];
	for (const [argv0, argv, expected] of cases) {
		deepStrictEqual(legacyArgv(argv0, argv), expected, `${argv0} ${JSON.stringify(argv)}`);
	}
});

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-wb-legacy-"));
try {
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	mkdirSync(home, { recursive: true });
	const env = { ...process.env, WAYNE_BOTS_DIR: root, HOME: home };
	delete env.WAYNE_BOT;
	delete env.WAYNE_BOT_INBOX;
	delete env.WAYNE_INBOX_DIR;

	await check("U19: Tern argv forms through bin/board and bin/bot symlinks match 9e61fc8 CLI outputs", () => {
		const runBoard = (args) => spawnSync(BIN_BOARD, args, { encoding: "utf8", env });
		const runBot = (args) => spawnSync(BIN_BOT, args, { encoding: "utf8", env });

		// Tern parseBotResult patterns / 9e61fc8 first lines for bot new|edit|disable|enable|rm
		const bNew = runBot(["new", "alpha", "--name", "Alpha", "--role", "dev"]);
		strictEqual(bNew.status, 0, bNew.stderr);
		strictEqual(bNew.stdout.split("\n")[0], `bot alpha (Alpha) is ready; inbox ${join(root, "alpha", "inbox")}`);

		const bNewBeta = runBot(["new", "beta", "--name", "Beta"]);
		strictEqual(bNewBeta.status, 0, bNewBeta.stderr);
		strictEqual(bNewBeta.stdout.split("\n")[0], `bot beta (Beta) is ready; inbox ${join(root, "beta", "inbox")}`);

		const bEdit = runBot(["edit", "alpha", "--name", "Alpha Two", "--role", "ops"]);
		strictEqual(bEdit.status, 0, bEdit.stderr);
		strictEqual(bEdit.stdout.split("\n")[0], "edited alpha: name Alpha -> Alpha Two");

		const bDisable = runBot(["disable", "alpha"]);
		strictEqual(bDisable.status, 0, bDisable.stderr);
		strictEqual(bDisable.stdout.split("\n")[0], "disabled alpha");

		const bEnable = runBot(["enable", "alpha"]);
		strictEqual(bEnable.status, 0, bEnable.stderr);
		strictEqual(bEnable.stdout.split("\n")[0], "enabled alpha");

		strictEqual(runBot(["disable", "alpha"]).status, 0);
		const bRm = runBot(["rm", "alpha", "--yes"]);
		strictEqual(bRm.status, 0, bRm.stderr);
		strictEqual(bRm.stdout.split("\n")[0], "removed alpha");

		// Re-create alpha for board mention tests
		strictEqual(runBot(["new", "alpha", "--name", "Alpha"]).status, 0);

		const c = runBoard(["create", "Tern card", "--owner", "alpha", "--author", "alpha"]);
		strictEqual(c.status, 0, c.stderr);
		strictEqual(c.stdout.split("\n")[0], "created #1");

		// Tern parseResult patterns for board update / comment / error
		const upd = runBoard(["update", "1", "--status", "working"]);
		strictEqual(upd.status, 0, upd.stderr);
		strictEqual(upd.stdout.split("\n")[0], "updated #1");

		const cmt1 = runBoard(["comment", "1", "--", "hi @beta"]);
		strictEqual(cmt1.status, 0, cmt1.stderr);
		const cmt1Lines = cmt1.stdout.trim().split("\n");
		match(cmt1Lines[0], /^comment #\d+ on #1$/);
		ok(cmt1Lines.includes("wake beta: queued (offline)"), cmt1.stdout);

		const cmt2 = runBoard(["comment", "1", "--", "hi @zed"]);
		strictEqual(cmt2.status, 0, cmt2.stderr);
		const cmt2Lines = cmt2.stdout.trim().split("\n");
		match(cmt2Lines[0], /^comment #\d+ on #1$/);
		ok(cmt2Lines.includes("ignored @zed (not a bot)"), cmt2.stdout);

		const fail = runBoard(["update", "999", "--status", "done"]);
		strictEqual(fail.status, 1, fail.stdout);
		ok(fail.stderr.split("\n")[0].startsWith("Error: "), fail.stderr);
	});

	await check("U20: shell jobs with [inbox, agent, ls] and [watch-prs.sh, --dry-run] exit 0 via schedule exec", () => {
		const fakeBin = join(tmp, "fake-bin");
		mkdirSync(fakeBin, { recursive: true });
		const gh = join(fakeBin, "gh");
		writeFileSync(gh, '#!/bin/sh\necho "[]"\n');
		chmodSync(gh, 0o755);

		const gamma = createBot("gamma", { name: "Gamma" }, root);
		writeFileSync(
			join(gamma.inbox, "rules.yaml"),
			[
				"github:",
				"  o/r:",
				"    - when: { event: merged }",
				"      action: log",
				"      tag: pr-merged",
				"schedule:",
				"  - name: j-inbox",
				"    every: 5",
				"    action:",
				"      kind: shell",
				'      argv: ["inbox", "agent", "ls"]',
				"  - name: j-watch",
				"    every: 5",
				"    action:",
				"      kind: shell",
				'      argv: ["watch-prs.sh", "--dry-run"]',
				"",
			].join("\n"),
		);

		const jobEnv = { ...env, PATH: `${fakeBin}${delimiter}${process.env.PATH ?? ""}` };
		const r1 = spawnSync(BIN_WB, ["--bot", "gamma", "schedule", "exec", "j-inbox"], { encoding: "utf8", env: jobEnv });
		strictEqual(r1.status, 0, r1.stderr);

		const r2 = spawnSync(BIN_WB, ["--bot", "gamma", "schedule", "exec", "j-watch"], { encoding: "utf8", env: jobEnv });
		strictEqual(r2.status, 0, r2.stderr);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
