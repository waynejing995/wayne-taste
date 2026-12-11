/**
 * U30 (S30, R15): non-test repository text names `wb`, not the old launchers or inbox_/board_ tools.
 */
import { ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WAYNE_BOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(WAYNE_BOT, "..", "..", "..");

const LAUNCHERS = String.raw`\b(?:bin/(?:inbox|board|bot|dispatch)|watch-prs\.sh)\b`;
const TOOLS = String.raw`\b(?:inbox|board)_[a-z_]+\b`;
const TOOLS_RE = new RegExp(TOOLS);

/** Paths the scan may still name an old launcher or tool on. Exact, relative to the repo root. */
const ALLOW = new Set([
	"pi-config/extensions/wayne-bot/wb/cli.ts",
	"pi-config/extensions/wayne-bot/inbox/cli/digest.ts",
	"pi-config/extensions/wayne-bot/inbox/cli/jobs.ts",
	"pi-config/extensions/wayne-bot/inbox/cli/setup.ts",
]);

/** SQL names and identifier suffixes the tool-name scan must not treat as removed tools. */
const SQLISH = /\b(?:board_cards|board_events|board_comments|board_wakes|board_inbound|inbox_rows)(?:_[a-z0-9_]+)?\b|\b(?:board_import|inbox_line|inbox_dir)\b/g;

let failed = 0;
function check(label, fn) {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

function rg(pattern) {
	const r = spawnSync(
		"rg",
		[
			"-n",
			"--hidden",
			"-g",
			"!.git/**",
			"-g",
			"!**/node_modules/**",
			"-g",
			"!**/tests/**",
			"-g",
			"!*.test.*",
			"-g",
			"!eval/**",
			pattern,
			REPO,
		],
		{ encoding: "utf8" },
	);
	if (r.error) throw r.error;
	if (r.status !== 0 && r.status !== 1) throw new Error(`rg exited ${r.status}: ${r.stderr}`);
	return r.stdout.trim() ? r.stdout.trim().split("\n") : [];
}

function offenders(pattern, { sql }) {
	const out = [];
	for (const line of rg(pattern)) {
		const file = relative(REPO, line.slice(0, line.indexOf(":")));
		if (ALLOW.has(file)) continue;
		if (!sql && file.endsWith("/bin/watch-prs.sh")) continue;
		if (sql) {
			const stripped = line.replaceAll(SQLISH, "").replaceAll(/\binbox_watch\b/g, "");
			if (!TOOLS_RE.test(stripped)) continue;
		}
		out.push(line);
	}
	return out;
}

check("U30: non-test files name no old launcher outside the allow-list", () => {
	const hits = offenders(LAUNCHERS, { sql: false });
	strictEqual(hits.length, 0, `old launcher:\n${hits.join("\n")}`);
});

check("U30: non-test files name no inbox_/board_ tool outside the allow-list", () => {
	const hits = offenders(TOOLS, { sql: true });
	strictEqual(hits.length, 0, `old tool name:\n${hits.join("\n")}`);
});

check("U30: board/wake.ts names wb board show|comment|update", () => {
	const text = readFileSync(join(WAYNE_BOT, "board", "wake.ts"), "utf8");
	ok(text.includes("wb board show"), "wake text must name \`wb board show\`");
	ok(text.includes("wb board comment"), "wake text must name \`wb board comment\`");
	ok(text.includes("wb board update"), "wake text must name \`wb board update\`");
	strictEqual(text.includes("board_show"), false, "wake text must not name board_show");
	strictEqual(text.includes("board_comment"), false, "wake text must not name board_comment");
	strictEqual(text.includes("board_update"), false, "wake text must not name board_update");
});

check("U30: docs needles name wb", () => {
	const skill = readFileSync(join(REPO, "wayne-inbox", "SKILL.md"), "utf8");
	ok(skill.includes("wb pr watch"), "SKILL.md must document \`wb pr watch\`");
	ok(skill.includes("wb pr ready"), "SKILL.md must document \`wb pr ready\`");
	strictEqual(skill.includes("bin/inbox"), false, "SKILL.md must not name bin/inbox");
	const delegate = readFileSync(join(REPO, "wayne-inbox", "references", "delegate.md"), "utf8");
	ok(delegate.includes("wb pr ls"), "delegate.md must use \`wb pr ls\`");
	ok(delegate.includes("wb dispatch"), "delegate.md must name \`wb dispatch\`");
	ok(delegate.includes("--card"), "delegate.md dispatch line must document --card");
	const readme = readFileSync(join(WAYNE_BOT, "README.md"), "utf8");
	ok(readme.includes("wb board"), "README.md must name \`wb board\`");
	ok(readme.includes("inbox_watch"), "README.md MCP section must keep inbox_watch");
	ok(readme.includes("tests/boundary.test.mjs"), "README.md must name the fast gate");
});

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
