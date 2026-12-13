/**
 * U19/U21/U22: Package boundary, exports surface, offline ledger verbs without m365 node_modules,
 * bin/ parity, and differential CLI verbs.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { createJiti, PI } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const WAYNE_BOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const M365 = resolve(WAYNE_BOT, "..", "m365");
const REPO = resolve(WAYNE_BOT, "..", "..", "..");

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

function walkCodeFiles(dir, out = []) {
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		if (entry.name === "node_modules" || entry.name === ".git") continue;
		const full = join(dir, entry.name);
		if (entry.isDirectory()) walkCodeFiles(full, out);
		else if (/\.(ts|mts|js|mjs|sh|json)$/.test(entry.name) || (!entry.name.includes(".") && lstatSync(full).mode & 0o111)) out.push(full);
	}
	return out;
}

const ALLOWED_M365_EXPORTS = new Set([
	"pi-ext-m365/lease",
	"pi-ext-m365/small-model",
	"pi-ext-m365/rules-block",
	"pi-ext-m365/teams-digest",
	"pi-ext-m365/board",
	"pi-ext-m365/channel-hooks",
]);

await check("U21: wayne-bot has zero relative imports into ../m365 and only declared pi-ext-m365/* subpaths", () => {
	const files = walkCodeFiles(WAYNE_BOT).filter((f) => !f.endsWith("package-lock.json") && !f.endsWith("package.json"));
	for (const f of files) {
		const text = readFileSync(f, "utf8");
		const relMatches = text.match(/(?:from\s+|import\s*\(\s*|require\s*\(\s*)['"][^'"]*\.\.\/m365[^'"]*['"]/g);
		strictEqual(relMatches, null, `${f} has relative m365 import: ${relMatches}`);
		for (const m of text.matchAll(/(?:from\s+|import\s*\(\s*)['"](pi-ext-m365[^'"]*)['"]/g)) {
			ok(ALLOWED_M365_EXPORTS.has(m[1]), `${f} imports undeclared specifier ${m[1]}`);
		}
	}
});

await check("U21: m365 code has zero wayne-bot references", () => {
	const files = walkCodeFiles(M365).filter((f) => !f.endsWith("package-lock.json"));
	for (const f of files) {
		const text = readFileSync(f, "utf8");
		strictEqual(text.includes("wayne-bot"), false, `${f} references wayne-bot`);
	}
});

await check("U21 (board): only state/board.ts contains the board SQL (board_events, INSERT INTO board_wakes, UPDATE board_wakes)", () => {
	const files = [
		...walkCodeFiles(join(WAYNE_BOT, "board")),
		join(WAYNE_BOT, "state", "board.ts"),
		join(WAYNE_BOT, "bots", "home.ts"),
		join(WAYNE_BOT, "index.ts"),
	];
	for (const needle of ["board_events", "INSERT INTO board_wakes", "UPDATE board_wakes"]) {
		const holders = files.filter((f) => readFileSync(f, "utf8").includes(needle));
		deepStrictEqual(holders, [join(WAYNE_BOT, "state", "board.ts")], `board SQL needle '${needle}' lives outside state/board.ts`);
	}
	for (const f of files) {
		ok(!readFileSync(f, "utf8").includes("CREATE TABLE"), `CREATE TABLE lives outside state/db.ts: ${f}`);
	}
});

await check("U21 (board): no file under board/ imports bots/home or pi-ext-m365", () => {
	for (const f of walkCodeFiles(join(WAYNE_BOT, "board"))) {
		const text = readFileSync(f, "utf8");
		ok(!text.includes("bots/home"), `${f} imports bots/home`);
		ok(!text.includes("pi-ext-m365"), `${f} imports pi-ext-m365`);
	}
});

await check("U33: inbox SQL lives only in state/ (rows.ts for the statements, db.ts for the v1 schema) across extension production code; no static node:sqlite import under inbox/ or mcp/ production code", () => {
	const production = (f) => !f.split("/").includes("tests") && !f.includes("/node_modules/");
	const all = walkCodeFiles(WAYNE_BOT).filter(production);
	const scoped = [...walkCodeFiles(join(WAYNE_BOT, "inbox")), ...walkCodeFiles(join(WAYNE_BOT, "mcp"))].filter(production);
	// The row statements live in state/rows.ts; the v1 schema's inbox_rows table and its FTS index live in state/db.ts.
	const rows = join(WAYNE_BOT, "state", "rows.ts");
	const schema = join(WAYNE_BOT, "state", "db.ts");
	// `\b` keeps `rows_fts` from matching inside `inbox_rows_fts`: the Wave 1 table name has no production holder.
	const holderOf = [
		[/\brows_fts\b/, []],
		[/INSERT INTO inbox_rows\b/, [rows]],
		[/UPDATE inbox_rows\b/, [rows]],
		[/CREATE TABLE IF NOT EXISTS inbox_rows\b/, [schema]],
		// The schema creates the index; the search joins it.
		[/\binbox_rows_fts\b/, [rows, schema]],
	];
	for (const [needle, holders] of holderOf) {
		const found = all.filter((f) => needle.test(readFileSync(f, "utf8"))).sort();
		deepStrictEqual(found, [...holders].sort(), `inbox SQL needle '${needle.source}' holders differ`);
	}
	for (const f of scoped) {
		const text = readFileSync(f, "utf8");
		ok(!/^\s*import\s[^;]*["']node:sqlite["']/m.test(text), `${f} imports node:sqlite statically`);
	}
});

await check("U30: no file under remote/ opens the board (SQL, openBoard, node:sqlite, bots/home, pi-ext-m365)", () => {
	const dir = join(WAYNE_BOT, "remote");
	for (const rel of readdirSync(dir, { recursive: true })) {
		const full = join(dir, rel);
		if (!statSync(full).isFile()) continue;
		const text = readFileSync(full, "utf8");
		for (const needle of ["board_events", "INSERT INTO", "UPDATE wakes", "CREATE TABLE", "openBoard", "node:sqlite", "bots/home", "pi-ext-m365"]) {
			ok(!text.includes(needle), `${rel} contains '${needle}'`);
		}
	}
});

await check("U21: m365 package.json exports matches the seven-entry map and digest-surface exports exact symbols", async () => {
	const pkg = JSON.parse(readFileSync(join(M365, "package.json"), "utf8"));
	deepStrictEqual(pkg.exports, {
		".": "./index.ts",
		"./lease": "./teams/watch.ts",
		"./small-model": "./core/small-model.ts",
		"./rules-block": "./core/rules-block.ts",
		"./teams-digest": "./teams/digest-surface.ts",
		"./board": "./teams/board.ts",
		"./channel-hooks": "./teams/channel-hooks.ts",
	});
	await import("../bin/strip-types.mjs");
	const surface = await import("pi-ext-m365/teams-digest");
	deepStrictEqual(
		Object.keys(surface).sort(),
		[
			"agentFooterText",
			"buildCard",
			"compareIds",
			"createTeams",
			"cursorKey",
			"cursorPath",
			"escapeHtml",
			"isAgentSend",
			"loadCursor",
			"setAgentHarness",
			"updateCursor",
		],
	);
	const jiti = createJiti(import.meta.url, {
		alias: {
			"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
			"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
			typebox: `${PI}/node_modules/typebox/build/index.mjs`,
		},
		interopDefault: true,
	});
	const smallModel = await jiti.import("pi-ext-m365/small-model");
	strictEqual(typeof smallModel.askSmall, "function");
});

await check("U22: ledger verbs succeed without m365/node_modules, while agent probe and board list fail naming missing dep", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-u22-"));
	try {
		const m365Copy = join(tmp, "m365");
		const wbCopy = join(tmp, "wayne-bot");
		const inboxDir = join(tmp, "inbox");
		mkdirSync(m365Copy, { recursive: true });
		mkdirSync(wbCopy, { recursive: true });
		mkdirSync(inboxDir, { recursive: true });
		cpSync(M365, m365Copy, { recursive: true, filter: (src) => !src.endsWith("/node_modules") && !src.includes("/node_modules/") });
		cpSync(WAYNE_BOT, wbCopy, { recursive: true, verbatimSymlinks: true, filter: (src) => !src.endsWith("/node_modules") && !src.includes("/node_modules/") });
		const wbNm = join(wbCopy, "node_modules");
		mkdirSync(wbNm, { recursive: true });
		for (const entry of readdirSync(join(WAYNE_BOT, "node_modules"))) {
			if (entry === "pi-ext-m365") continue;
			symlinkSync(join(WAYNE_BOT, "node_modules", entry), join(wbNm, entry));
		}
		symlinkSync(m365Copy, join(wbNm, "pi-ext-m365"));
		writeFileSync(join(inboxDir, "rules.yaml"), "test:\n  p:\n    - action: notify\n      tag: test\nschedule: []\n");
		// The CLI resolves the inbox's owner from the bots root: a profile must name the inbox. The root is explicit, so an
		// inherited WAYNE_BOTS_DIR cannot send the CLI to another root.
		const botsRoot = join(tmp, ".wayne", "bots");
		makeBot(botsRoot, "wayne", { inbox: inboxDir });

		const env = { ...process.env, WAYNE_INBOX_DIR: inboxDir, HOME: tmp, WAYNE_BOTS_DIR: botsRoot };
		const bin = join(wbCopy, "bin", "inbox");

		const add = spawnSync(bin, ["add", "--source", "test", "--place", "p", "--key", "k1", "--subject", "Offline ledger", "--note", "ok"], { encoding: "utf8", env });
		strictEqual(add.status, 0, add.stderr);

		const ls = spawnSync(bin, ["ls"], { encoding: "utf8", env });
		strictEqual(ls.status, 0, ls.stderr);
		ok(ls.stdout.includes("Offline ledger"), ls.stdout);

		const id = ls.stdout.split("\n")[1].split("\t")[0];
		const done = spawnSync(bin, ["done", id, "--note", "closed"], { encoding: "utf8", env });
		strictEqual(done.status, 0, done.stderr);

		const probe = spawnSync(bin, ["agent", "probe"], { encoding: "utf8", env });
		strictEqual(probe.status !== 0, true, "agent probe must fail without m365 node_modules");
		ok(/ERR_MODULE_NOT_FOUND|Cannot find package/.test(probe.stderr), probe.stderr);

		const board = spawnSync(bin, ["board", "list"], { encoding: "utf8", env });
		strictEqual(board.status !== 0, true, "board list must fail without m365 node_modules");
		ok(/ERR_MODULE_NOT_FOUND|Cannot find package/.test(board.stderr), board.stderr);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U19: bin/ files parity, m365/bin absent, template github-prs runs wb inbox github poll, and CLI verbs match pre-split d6e3dd7", () => {
	strictEqual(existsSync(join(M365, "bin")), false, "m365/bin must not exist");
	for (const f of ["wb", "inbox", "board", "bot", "dispatch", "strip-types.mjs", "watch-prs.sh", "pr-ready.sh"]) {
		ok(existsSync(join(WAYNE_BOT, "bin", f)), `missing wayne-bot/bin/${f}`);
	}
	for (const legacy of ["inbox", "board", "bot", "dispatch", "watch-prs.sh"]) {
		const p = join(WAYNE_BOT, "bin", legacy);
		ok(lstatSync(p).isSymbolicLink(), `bin/${legacy} must be a symlink`);
		strictEqual(readlinkSync(p), "wb", `bin/${legacy} must point to wb`);
	}
	strictEqual(existsSync(join(WAYNE_BOT, "bin", "auto-review.sh")), false, "bin/auto-review.sh must not exist");
	const tpl = YAML.parse(readFileSync(join(WAYNE_BOT, "inbox", "templates", "rules.yaml"), "utf8"), { version: "1.1" });
	const gh = tpl.schedule.find((j) => j.name === "github-prs");
	deepStrictEqual(gh.action, { kind: "shell", argv: ["wb", "inbox", "github", "poll"] });

	const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-u19-"));
	try {
		const preTree = join(tmp, "pre");
		mkdirSync(preTree, { recursive: true });
		const archive = spawnSync("bash", ["-c", `git -C ${JSON.stringify(REPO)} archive d6e3dd7 -- pi-config/extensions/m365 | tar -x -C ${JSON.stringify(preTree)}`], { encoding: "utf8" });
		strictEqual(archive.status, 0, archive.stderr);
		const preM365 = join(preTree, "pi-config", "extensions", "m365");
		symlinkSync(join(M365, "node_modules"), join(preM365, "node_modules"));

		const script = [
			["add", "--source", "test", "--place", "p", "--key", "u19", "--subject", "Subj", "--note", "Note"],
			["ls"],
			["done", "1", "--note", "ok"],
			["schedule", "add", "s1", "--every", "1", "--kind", "shell", "--action", '["echo", "hi"]'],
			["schedule", "ls"],
			["schedule", "run", "--job", "s1"],
			["ls"],
		];
		const norm = (s) => s.replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}/g, "<STAMP>").replace(/\d{4}-\d{2}-\d{2}T\d{4}/g, "<FIRE>");
		const runScript = (name, bin) => {
			const dir = join(tmp, `inbox-${name}`);
			const homeDir = join(tmp, `home-${name}`);
			mkdirSync(dir, { recursive: true });
			mkdirSync(homeDir, { recursive: true });
			writeFileSync(join(dir, "rules.yaml"), "test:\n  p:\n    - action: notify\n      tag: test\nschedule: []\n");
			// The CLI resolves the inbox's owner from the bots root: a profile must name the inbox. The root is explicit, so an
			// inherited WAYNE_BOTS_DIR cannot send the CLI to another root.
			const botsRoot = join(homeDir, ".wayne", "bots");
			makeBot(botsRoot, "wayne", { inbox: dir });
			const env = { ...process.env, WAYNE_INBOX_DIR: dir, HOME: homeDir, WAYNE_BOTS_DIR: botsRoot };
			return script.map((args) => {
				const r = spawnSync(bin, args, { encoding: "utf8", env });
				return { args, status: r.status, stdout: norm(r.stdout), stderr: norm(r.stderr) };
			});
		};

		const preOut = runScript("pre", join(preM365, "bin", "inbox"));
		const postOut = runScript("post", join(WAYNE_BOT, "bin", "inbox"));
		deepStrictEqual(postOut, preOut);
		strictEqual(postOut[0].status, 0);
		ok(postOut[1].stdout.includes("Subj"), postOut[1].stdout);
		ok(postOut[5].stdout.startsWith("ok s1 "), postOut[5].stdout);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

/** The string literal bodies of one JS/TS source. Comments are skipped; a template literal's text counts whole. */
function stringLiterals(text) {
	const out = [];
	for (let i = 0; i < text.length; ) {
		const c = text[i];
		if (c === "/" && text[i + 1] === "/") {
			const end = text.indexOf("\n", i);
			i = end < 0 ? text.length : end;
		} else if (c === "/" && text[i + 1] === "*") {
			const end = text.indexOf("*/", i + 2);
			i = end < 0 ? text.length : end + 2;
		} else if (c === '"' || c === "'" || c === "`") {
			let j = i + 1;
			while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1;
			out.push(text.slice(i + 1, j));
			i = j + 1;
		} else i++;
	}
	return out;
}

/** A SQL statement in uppercase, as the state layer writes it. Prose in lowercase does not match. */
const SQL_STATEMENT = /\b(?:SELECT\s[^]*?\sFROM\s|INSERT\s+INTO\s|UPDATE\s+\w+\s+SET\s|DELETE\s+FROM\s|CREATE\s+(?:TABLE|INDEX|TRIGGER|VIRTUAL)\s|DROP\s+(?:TABLE|INDEX|TRIGGER)\s|ALTER\s+TABLE\s|PRAGMA\s+\w|BEGIN\s+(?:IMMEDIATE|DEFERRED|EXCLUSIVE|TRANSACTION)\b)/;

await check("U39: SQL statements in string literals appear only under state/ (the detector finds the SQL in state/rows.ts)", () => {
	const holdsSql = (f) => stringLiterals(readFileSync(f, "utf8")).some((s) => SQL_STATEMENT.test(s));
	ok(holdsSql(join(WAYNE_BOT, "state", "rows.ts")), "the detector finds no SQL in state/rows.ts");
	const outside = walkCodeFiles(WAYNE_BOT)
		.filter((f) => /\.(ts|mjs|js)$/.test(f))
		.map((f) => f.slice(WAYNE_BOT.length + 1))
		.filter((rel) => !rel.startsWith("state/") && !rel.split("/").includes("tests"))
		.filter((rel) => holdsSql(join(WAYNE_BOT, rel)));
	deepStrictEqual(outside, [], "SQL statements in string literals outside state/");
});

await check("U40: every bot-scoped table's first primary-key column is bot_slug, NOT NULL; inbox_rows and hints lead every index with it", async () => {
	const jiti = createJiti(import.meta.url, { interopDefault: true });
	const { withRead, withWrite } = await jiti.import("../state/db.ts");
	const root = mkdtempSync(join(tmpdir(), "wayne-bot-u40-"));
	try {
		withWrite(root, () => {});
		const read = (fn) => withRead(root, [], fn);
		const tables = read((db) =>
			db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '%_fts%'").all().map((r) => r.name),
		);
		const columns = (table) => read((db) => db.prepare(`PRAGMA table_info(${table})`).all());
		const scoped = tables.filter((t) => columns(t).some((c) => c.name === "bot_slug")).sort();
		deepStrictEqual(
			scoped,
			["agent_watches", "bot_imports", "cursors", "hints", "inbox_rows", "pr_watches", "schedule_claims", "schedule_state", "thens"],
			"the bot-scoped tables",
		);
		for (const table of scoped) {
			strictEqual(Number(columns(table).find((c) => c.name === "bot_slug").notnull), 1, `${table}.bot_slug must be NOT NULL`);
			if (table === "inbox_rows" || table === "hints") {
				const indexes = read((db) => db.prepare(`PRAGMA index_list(${table})`).all());
				ok(indexes.length > 0, `${table} has no index`);
				for (const index of indexes) {
					const lead = read((db) => db.prepare(`PRAGMA index_info(${index.name})`).all())[0];
					strictEqual(lead?.name, "bot_slug", `${table} index ${index.name} does not lead with bot_slug`);
				}
			} else {
				const pk = columns(table).filter((c) => Number(c.pk) > 0).sort((a, b) => Number(a.pk) - Number(b.pk));
				strictEqual(pk[0]?.name, "bot_slug", `${table}: first primary-key column must be bot_slug`);
			}
		}
	} finally {
		rmSync(root, { recursive: true, force: true });
	}
});

/** Runtime import specifiers: static value imports/re-exports plus literal dynamic imports; strip type-only edges. */
function importSpecifiers(file) {
	const src = readFileSync(file, "utf8");
	const out = [];
	for (const match of src.matchAll(/\b(?:import|export)\s+(?!type\b)([^"'`;]*?)\s+from\s*["']([^"']+)["']/g)) {
		const bindings = match[1].trim();
		if (/^\{/.test(bindings)) {
			const values = bindings.slice(1, -1).split(",").filter((part) => part.trim() && !part.trim().startsWith("type "));
			if (!values.length) continue;
		}
		out.push(match[2]);
	}
	for (const match of src.matchAll(/\bimport\s*\(\s*["']([^"']+)["']\s*\)/g)) out.push(match[1]);
	return out;
}

/** Every `.ts` file reachable from `entry` through relative imports and declared m365 package exports. */
function reachableFrom(entry) {
	const seen = new Set();
	const queue = [resolve(entry)];
	while (queue.length) {
		const file = queue.pop();
		if (seen.has(file)) continue;
		seen.add(file);
		for (const spec of importSpecifiers(file)) {
			let target;
			if (spec.startsWith(".")) target = resolve(dirname(file), spec.endsWith(".ts") ? spec : `${spec}.ts`);
			else if (spec.startsWith("pi-ext-m365/")) {
				const sub = `./${spec.slice("pi-ext-m365/".length)}`;
				const exports = JSON.parse(readFileSync(join(M365, "package.json"), "utf8")).exports;
				if (exports[sub]) target = resolve(M365, exports[sub]);
			}
			if (target && existsSync(target)) queue.push(target);
		}
	}
	return seen;
}

await check("U35: daemon CLI import graph stays headless and index.ts excludes daemon runtime", () => {
	const forbidden = ["bots/heartbeat.ts", "bots/host.ts", "daemon/run.ts", "daemon/cli.ts", "daemon/install.ts"].map((p) => join(WAYNE_BOT, p));
	const reached = reachableFrom(join(WAYNE_BOT, "index.ts"));
	for (const file of forbidden) ok(!reached.has(file), `index.ts reaches ${relative(WAYNE_BOT, file)}`);
	const daemonReached = reachableFrom(join(WAYNE_BOT, "daemon", "cli.ts"));
	ok(!daemonReached.has(join(WAYNE_BOT, "bots", "home.ts")), "daemon/cli.ts reaches bots/home.ts");
	for (const file of daemonReached) {
		const bad = importSpecifiers(file).filter((spec) => spec.startsWith("@earendil-works/"));
		deepStrictEqual(bad, [], `${relative(WAYNE_BOT, file)} imports ${bad.join(", ")}`);
	}
	const control = importSpecifiers(join(WAYNE_BOT, "daemon", "control.ts")).filter((s) => s.startsWith("."));
	for (const spec of control) {
		const target = resolve(WAYNE_BOT, "daemon", spec);
		ok(!forbidden.some((f) => target === f || target === f.replace(/\.ts$/, "")), `daemon/control.ts imports ${spec}`);
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
