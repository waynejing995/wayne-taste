/**
 * U15–U17, U33 (I4): `bin/wb` router — 8 nouns, 3-level help, moved/unknown errors, lazy imports,
 * store/author resolution (`--bot` > `$WAYNE_BOT_INBOX` > cwd > `$WAYNE_INBOX_DIR` > default),
 * and read-only v3 fixture data hashes.
 */
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..");
const BIN_WB = join(PKG, "bin", "wb");
const RUN_TS = join(PKG, "wb", "run.ts");
const STRIP_TYPES = join(PKG, "bin", "strip-types.mjs");

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createBot, findBot } = await jiti.import("../bots/registry.ts");
const { storeForBot } = await jiti.import("../inbox/cli/store.ts");
const { recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { readLive } = await jiti.import("../state/rows.ts");
const { createCard, openBoard } = await jiti.import("../state/board.ts");
const { putAgentWatch, watchPr } = await jiti.import("../state/watches.ts");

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

function cleanEnv(extra = {}) {
	const env = { ...process.env, ...extra };
	delete env.WAYNE_BOT;
	delete env.WAYNE_BOT_INBOX;
	delete env.WAYNE_INBOX_DIR;
	delete env.WB_BOT;
	return env;
}

function wb(args, { cwd = PKG, env = {} } = {}) {
	return spawnSync(BIN_WB, args, { encoding: "utf8", cwd, env: cleanEnv(env) });
}

function hashDir(dir) {
	const out = {};
	function walk(cur, rel) {
		for (const entry of readdirSync(cur, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			const full = join(cur, entry.name);
			const key = rel ? `${rel}/${entry.name}` : entry.name;
			if (entry.isDirectory()) walk(full, key);
			else out[key] = createHash("sha256").update(readFileSync(full)).digest("hex");
		}
	}
	walk(dir, "");
	return out;
}

const EMPTY_SHA256 = createHash("sha256").update("").digest("hex");
function dataHashes(dir) {
	const files = hashDir(dir);
	for (const [key, sha] of Object.entries(files)) {
		if (key.endsWith(".sqlite-shm") || (key.endsWith(".sqlite-wal") && sha === EMPTY_SHA256)) delete files[key];
	}
	return files;
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-wb-cli-"));
try {
	const root = join(tmp, "bots");
	const home = join(tmp, "home");
	const outside = join(tmp, "outside");
	mkdirSync(home, { recursive: true });
	mkdirSync(outside, { recursive: true });
	createBot("wayne", { name: "Wayne" }, root);
	createBot("alpha", { name: "Alpha" }, root);
	createBot("beta", { name: "Beta" }, root);
	createBot("gamma", { name: "Gamma" }, root);
	const baseEnv = { WAYNE_BOTS_DIR: root, HOME: home };

	await check("U15: wb overview, 3-level help, and all 9 nouns exit 0", () => {
		for (const args of [[], ["--help"], ["-h"]]) {
			const r = wb(args, { env: baseEnv });
			strictEqual(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
			for (const noun of ["bot", "db", "board", "inbox", "pr", "agent", "dispatch", "schedule", "daemon"]) {
				ok(new RegExp(`\\b${noun}\\b`).test(r.stdout), `missing noun '${noun}' in:\n${r.stdout}`);
			}
		}

		const helpChecks = [
			[["board", "--help"], /Usage: wb board\b/],
			[["board", "update", "--help"], /Usage: wb board update\b/],
			[["pr", "--help"], /Usage: wb pr\b/],
			[["db", "--help"], /Usage: wb db\b/],
			[["bot", "--help"], /Usage: wb bot\b/],
			[["inbox", "--help"], /Usage: wb inbox\b/],
			[["agent", "--help"], /Usage: wb agent\b/],
			[["dispatch", "--help"], /Usage: wb dispatch\b/],
			[["schedule", "--help"], /Usage: wb schedule\b/],
			[["daemon", "--help"], /Usage: wb daemon run\|status/],
		];
		for (const [args, pat] of helpChecks) {
			const r = wb(args, { env: baseEnv });
			strictEqual(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
			match(r.stdout, pat, `${args.join(" ")}: ${r.stdout}`);
		}

		const alphaDir = join(root, "alpha");
		for (const args of [
			["board", "ls"],
			["bot", "ls"],
			["inbox", "ls"],
			["pr", "ls"],
			["agent", "ls"],
			["schedule", "ls"],
			["db", "status"],
		]) {
			const r = wb(args, { cwd: alphaDir, env: baseEnv });
			strictEqual(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
		}
	});

	await check("U16: unknown noun/verb and moved inbox subcommands exit 1 with Error:; wb board ls loads no inbox/cli/github module", () => {
		for (const args of [["nope"], ["board", "nope"]]) {
			const r = wb(args, { env: baseEnv });
			strictEqual(r.status, 1, `${args.join(" ")}: stdout=${r.stdout}`);
			ok(r.stderr.startsWith("Error:"), `${args.join(" ")}: ${r.stderr}`);
		}

		const moved = [
			[["inbox", "pr", "ls"], /moved: use 'wb pr /],
			[["inbox", "agent", "ls"], /moved: use 'wb agent /],
			[["inbox", "dispatch"], /moved: use 'wb dispatch /],
			[["inbox", "schedule", "ls"], /moved: use 'wb schedule /],
			[["inbox", "board", "list"], /moved: use 'wb inbox teams-board /],
		];
		for (const [args, pat] of moved) {
			const r = wb(args, { env: baseEnv });
			strictEqual(r.status, 1, `${args.join(" ")}: stdout=${r.stdout}`);
			ok(r.stderr.startsWith("Error:"), `${args.join(" ")}: ${r.stderr}`);
			match(r.stderr, pat, `${args.join(" ")}: ${r.stderr}`);
		}

		const hookDir = join(tmp, "load-hook");
		mkdirSync(hookDir, { recursive: true });
		const logFile = join(hookDir, "loaded.log");
		const loaderFile = join(hookDir, "loader.mjs");
		const registerFile = join(hookDir, "register.mjs");
		writeFileSync(
			loaderFile,
			[
				'import { appendFileSync } from "node:fs";',
				"export async function load(url, context, next) {",
				'  if (process.env.WB_LOAD_LOG) appendFileSync(process.env.WB_LOAD_LOG, `${url}\\n`);',
				"  return next(url, context);",
				"}",
			].join("\n"),
		);
		writeFileSync(
			registerFile,
			[
				'import { register } from "node:module";',
				`register(${JSON.stringify("./loader.mjs")}, import.meta.url);`,
			].join("\n"),
		);
		const r = spawnSync(
			process.execPath,
			["--no-warnings", "--import", STRIP_TYPES, "--import", registerFile, RUN_TS, "board", "ls"],
			{ encoding: "utf8", cwd: join(root, "alpha"), env: cleanEnv({ ...baseEnv, WB_LOAD_LOG: logFile }) },
		);
		strictEqual(r.status, 0, r.stderr);
		const loaded = readFileSync(logFile, "utf8").split("\n").filter(Boolean);
		ok(loaded.some((u) => u.includes("board/cli.ts")), "hook must observe board/cli.ts");
		const forbidden = ["inbox/cli/main.ts", "bots/cli.ts", "inbox/cli/github/poll", "inbox/cli/github/gh.ts", "inbox/cli/github/auto-review.ts", "inbox/cli/github/redact.ts", "snapshots"];
		const bad = loaded.filter((u) => !u.endsWith("inbox/cli/github/cursor.ts") && forbidden.some((f) => u.includes(f)));
		ok(bad.length === 0, `unexpected lazy-loaded module:\n${bad.join("\n")}`);
	});

	await check("U17: store and board author resolution precedence (--bot > WAYNE_BOT_INBOX > cwd > default/human); WB_BOT ignored", () => {
		const betaInbox = findBot("beta", root).inbox;
		const rowsOf = (slug) => readLive(storeForBot(findBot(slug, root)));

		// Inherited WB_BOT must never affect store or author resolution.
		const envBase = { ...baseEnv, WB_BOT: "gamma" };

		const r1 = spawnSync(BIN_WB, ["inbox", "ask", "--key", "u17-1", "from alpha cwd"], {
			encoding: "utf8",
			cwd: join(root, "alpha"),
			env: { ...cleanEnv(envBase), WB_BOT: "gamma" },
		});
		strictEqual(r1.status, 0, r1.stderr);
		ok(rowsOf("alpha").some((r) => r.key === "ask-wayne:u17-1"), "cwd root/alpha writes to alpha");
		ok(!rowsOf("gamma").some((r) => r.key === "ask-wayne:u17-1"), "WB_BOT must have no effect");

		const r2 = spawnSync(BIN_WB, ["inbox", "ask", "--key", "u17-2", "from env"], {
			encoding: "utf8",
			cwd: join(root, "alpha"),
			env: { ...cleanEnv(envBase), WB_BOT: "gamma", WAYNE_BOT_INBOX: betaInbox },
		});
		strictEqual(r2.status, 0, r2.stderr);
		ok(rowsOf("beta").some((r) => r.key === "ask-wayne:u17-2"), "WAYNE_BOT_INBOX wins over cwd");

		const r3 = spawnSync(BIN_WB, ["--bot", "gamma", "inbox", "ask", "--key", "u17-3", "from flag"], {
			encoding: "utf8",
			cwd: join(root, "alpha"),
			env: { ...cleanEnv(envBase), WB_BOT: "beta", WAYNE_BOT_INBOX: betaInbox },
		});
		strictEqual(r3.status, 0, r3.stderr);
		ok(rowsOf("gamma").some((r) => r.key === "ask-wayne:u17-3"), "--bot wins over WAYNE_BOT_INBOX and cwd");

		const r4 = spawnSync(BIN_WB, ["inbox", "ask", "--key", "u17-4", "from outside"], {
			encoding: "utf8",
			cwd: outside,
			env: { ...cleanEnv(envBase), WB_BOT: "gamma" },
		});
		strictEqual(r4.status, 0, r4.stderr);
		ok(rowsOf("wayne").some((r) => r.key === "ask-wayne:u17-4"), "outside root falls back to default bot");

		// Board author precedence
		const createShow = (args, cwd) => {
			const c = spawnSync(BIN_WB, args, {
				encoding: "utf8",
				cwd,
				env: { ...cleanEnv(envBase), WB_BOT: "gamma" },
			});
			strictEqual(c.status, 0, c.stderr);
			const id = c.stdout.match(/created #(\d+)/)?.[1];
			ok(id, c.stdout);
			const s = wb(["board", "show", id], { cwd: outside, env: baseEnv });
			strictEqual(s.status, 0, s.stderr);
			return s.stdout;
		};

		ok(createShow(["board", "create", "t-cwd"], join(root, "alpha")).includes(" by alpha\n"), "cwd root/alpha gives author alpha");
		ok(createShow(["board", "create", "t-author", "--author", "x"], join(root, "alpha")).includes(" by x\n"), "--author wins over cwd");
		ok(createShow(["--bot", "beta", "board", "create", "t-bot"], join(root, "alpha")).includes(" by beta\n"), "--bot wins over cwd");
		ok(createShow(["board", "create", "t-outside"], outside).includes(" by human\n"), "outside root no env gives human");
	});

	await check("U33: wb read verbs on a copied v3 fixture leave data hashes identical", () => {
		const v3Src = join(tmp, "v3-src");
		const v3Copy = join(tmp, "v3-copy");
		createBot("alfred", { name: "Alfred" }, v3Src);
		createBot("beta", { name: "Beta" }, v3Src);
		const alfredStore = storeForBot(findBot("alfred", v3Src));
		writeFileSync(alfredStore.file("rules.yaml"), "github:\n  o/r:\n    - when: { event: merged }\n      action: log\n      tag: pr-merged\nschedule: []\n");
		recordDirect(alfredStore, "test", "notify", "v3-k1", "Seed row", "test", "note");
		putAgentWatch(alfredStore, { name: "w1", mux: "tern", host: "local", pane: "1", since: "2026-12-11 09:00:00" });
		watchPr(alfredStore, "o/r", 41, "w1", "seed pr");
		const db = openBoard({ root: v3Src, busyTimeoutMs: 5000, create: true });
		try {
			createCard(db, new Set(["alfred", "beta"]), "alfred", { title: "Seed card", owner: "alfred" });
			db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
		} finally {
			db.close();
		}
		cpSync(v3Src, v3Copy, { recursive: true });

		const before = dataHashes(v3Copy);
		const v3Env = { WAYNE_BOTS_DIR: v3Copy, HOME: home };
		for (const args of [["board", "ls"], ["board", "auto", "sync", "--dry-run"], ["pr", "ls"]]) {
			const r = wb(args, { cwd: join(v3Copy, "alfred"), env: v3Env });
			strictEqual(r.status, 0, `${args.join(" ")}: ${r.stderr}`);
		}
		const after = dataHashes(v3Copy);
		deepStrictEqual(after, before);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
