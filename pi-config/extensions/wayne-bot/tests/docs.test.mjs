/**
 * U29 (I9): docs match the single SQLite store, `pr watch`, `hint`, `bot db`, and database cursors,
 * and no longer instruct hand-editing `when: { number:` rules into `rules.yaml`.
 */
import { ok, strictEqual } from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const WAYNE_BOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(WAYNE_BOT, "..", "..", "..");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { CARD_STATUSES } = await jiti.import("../state/board.ts");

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

check("U29: wayne-inbox/SKILL.md uses `pr watch` and database cursors, with no `when: { number:` instruction", () => {
	const text = readFileSync(join(REPO, "wayne-inbox", "SKILL.md"), "utf8");
	strictEqual(text.includes("when: { number:"), false, "SKILL.md must not instruct hand-editing `when: { number:`");
	ok(text.includes("pr watch"), "SKILL.md must document `pr watch`");
	ok(text.includes("hint add"), "SKILL.md must document `hint add`");
	ok(text.includes("wayne-bot.sqlite") && text.includes("database cursors"), "SKILL.md resume note must point to database cursors");
	strictEqual(text.includes("cursors/session-push.id"), false, "SKILL.md must not tell agents to resume from cursors/session-push.id");
});

check("U29: README.md describes wayne-bot.sqlite, bot db, pr watch, and hint verbs", () => {
	const text = readFileSync(join(WAYNE_BOT, "README.md"), "utf8");
	ok(text.includes("wayne-bot.sqlite"), "README.md must name wayne-bot.sqlite");
	for (const needle of ["db import", "db status", "db export", "pr watch", "hint add"]) {
		ok(text.includes(needle), `README.md must document ${needle}`);
	}
});

check("U29: README.md status table names every CARD_STATUSES value and documents hold", () => {
	const text = readFileSync(join(WAYNE_BOT, "README.md"), "utf8");
	const match = text.match(/\| Status \| Means \| Who sets it \|\n\| --- \| --- \| --- \|\n([\s\S]*?)\n\n/);
	ok(match, "README.md must contain the board Status table");
	const table = match[1];
	for (const status of CARD_STATUSES) {
		ok(table.includes(`| \`${status}\` |`), `README.md status table must include \`${status}\``);
	}
	ok(text.includes("hold") && text.includes("held by:"), "README.md must document hold and `held by:`");
});

check("U29: wayne-inbox/references/internals.md describes wayne-bot.sqlite tables and static rules.yaml", () => {
	const text = readFileSync(join(REPO, "wayne-inbox", "references", "internals.md"), "utf8");
	for (const needle of ["wayne-bot.sqlite", "inbox_rows", "pr_watches", "agent_watches", "schedule_state", "hints", "pr watch", "db import"]) {
		ok(text.includes(needle), `internals.md must name ${needle}`);
	}
	ok(text.includes("static at runtime"), "internals.md must mark rules.yaml static at runtime");
	strictEqual(text.includes("To watch a PR, add its number"), false, "internals.md must not tell operators to hand-add PR numbers");
});

check("U29: wayne-inbox/references/delegate.md checks open PRs with `wb pr ls`", () => {
	const text = readFileSync(join(REPO, "wayne-inbox", "references", "delegate.md"), "utf8");
	ok(text.includes("wb pr ls"), "delegate.md must use `wb pr ls`");
	strictEqual(text.includes("check `rules.yaml` for any other open PRs"), false, "delegate.md must not tell agents to check rules.yaml for open PRs");
});

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
