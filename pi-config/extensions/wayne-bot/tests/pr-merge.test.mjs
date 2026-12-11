/**
 * U40 (I13): `wb pr merge` merges through `gh pr merge --merge --match-head-commit`, closes the PR's watch once, and
 * leaves the agent card where the settle rule puts it. Every `gh` call runs a stub first on PATH: no real gh runs.
 *
 *   node tests/pr-merge.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG = resolve(HERE, "..");
const BIN_WB = join(PKG, "bin", "wb");
const REPO = "o/r";
const RULES = "github:\n  o/r:\n    - action: ignore\n";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { pollGithub } = await jiti.import("../inbox/cli/github/poll.ts");
const { agentCardFor, openBoard } = await jiti.import("../state/board.ts");
const { withRead } = await jiti.import("../state/db.ts");
const { putAgentWatch, watchPr } = await jiti.import("../state/watches.ts");

const STUB = `#!/bin/sh
printf '%s\\n' "$*" >> "$STUB_DIR/calls.log"
case "$1 $2" in
  "pr merge")
    if [ -f "$STUB_DIR/refuse" ]; then echo "GraphQL: Pull request is not mergeable" >&2; exit 1; fi
    exit 0 ;;
  "pr list")
    case "$*" in
      *"--state all"*) cat "$STUB_DIR/all.json" ;;
      *) cat "$STUB_DIR/open.json" ;;
    esac ;;
  *) echo "stub gh: unexpected call: $*" >&2; exit 2 ;;
esac
`;

let failed = 0;
const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-pr-merge-"));

const entryOf = (name) => ({ name, mux: "tern", host: "local", pane: "1", goal: `goal ${name}`, since: "2026-01-01 00:00:01" });

function cleanEnv() {
	const env = { ...process.env };
	delete env.WAYNE_BOT;
	delete env.WAYNE_BOT_INBOX;
	delete env.WAYNE_INBOX_DIR;
	delete env.WB_BOT;
	return env;
}

function prJson(number, state) {
	return {
		number,
		title: `PR ${number}`,
		url: `https://github.com/${REPO}/pull/${number}`,
		state,
		mergedAt: state === "MERGED" ? new Date().toISOString() : null,
		reviews: [],
		comments: [],
		statusCheckRollup: [],
		mergeable: "MERGEABLE",
		headRefOid: `head${number}`,
	};
}

/** Every bot-scoped row the scenarios compare, copied out of the database. */
function snapshot(botsDir) {
	return withRead(botsDir, { prs: [], cards: [], comments: [] }, (db) => ({
		prs: db.prepare("SELECT repo, number, owner, closed_at, close_reason FROM pr_watches ORDER BY number").all().map((r) => ({ ...r })),
		cards: db.prepare("SELECT id, source_key, status, owner, agent_name FROM board_cards ORDER BY id").all().map((r) => ({ ...r })),
		comments: db.prepare("SELECT card_id, author, body FROM board_comments ORDER BY id").all().map((r) => ({ ...r })),
	}));
}

const mergedComments = (botsDir) => snapshot(botsDir).comments.filter((c) => c.body === `PR ${REPO}#1 merged`).length;

function cardStatus(botsDir, name) {
	const db = openBoard({ root: botsDir, busyTimeoutMs: 5000, create: false });
	if (!db) return undefined;
	try {
		return agentCardFor(db, "alpha", name)?.status;
	} finally {
		db.close();
	}
}

async function check(label, fn) {
	const dir = mkdtempSync(join(tmp, "case-"));
	const botsDir = join(dir, "bots");
	const inboxDir = join(dir, "inbox");
	const binDir = join(dir, "bin");
	const stubDir = join(dir, "stub");
	for (const d of [inboxDir, binDir, stubDir]) mkdirSync(d, { recursive: true });
	writeFileSync(join(binDir, "gh"), STUB);
	chmodSync(join(binDir, "gh"), 0o755);
	writeFileSync(join(inboxDir, "rules.yaml"), RULES);
	makeBot(botsDir, "alpha", { inbox: inboxDir });

	const env = {
		...cleanEnv(),
		WAYNE_BOTS_DIR: botsDir,
		WAYNE_BOT_PEERS_DIR: join(dir, "peers"),
		HOME: join(dir, "home"),
		STUB_DIR: stubDir,
		PATH: `${binDir}${delimiter}${process.env.PATH ?? ""}`,
	};
	const saved = { ...process.env };
	Object.assign(process.env, env);
	// The store and pollGithub read WAYNE_BOTS_DIR and PATH from process.env; `wb` gets `env` directly.
	const store = openStore(inboxDir, "alpha", botsDir);
	const ctx = {
		store,
		botsDir,
		stubDir,
		wb: (args) => spawnSync(BIN_WB, ["--bot", "alpha", ...args], { encoding: "utf8", cwd: PKG, env }),
		calls: () => (existsSync(join(stubDir, "calls.log")) ? readFileSync(join(stubDir, "calls.log"), "utf8").split("\n").filter(Boolean) : []),
		liveAgent(prs, closing = false) {
			putAgentWatch(store, entryOf("n"));
			for (const n of prs) watchPr(store, REPO, n, "n");
			if (closing) putAgentWatch(store, { ...entryOf("n"), closing: { at: "t", ack: "a", note: "k" } });
		},
	};
	try {
		await fn(ctx);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? (e.stack ?? e.message) : e}`);
	} finally {
		for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
		Object.assign(process.env, saved);
		rmSync(dir, { recursive: true, force: true });
	}
}

await check("U40: wb pr merge on PR 1 of 3 merges pinned to the head, closes that watch once, and leaves the card working", (ctx) => {
	ctx.liveAgent([1, 2, 3]);
	const r = ctx.wb(["pr", "merge", "o/r#1", "--match-head", "abc1234"]);
	strictEqual(r.status, 0, r.stderr);
	deepStrictEqual(r.stdout.trim().split("\n"), ["merged o/r#1 @abc1234", "watch closed", "agent n card: working"]);
	deepStrictEqual(ctx.calls(), ["pr merge 1 -R o/r --merge --match-head-commit abc1234"]);
	for (const argv of ctx.calls()) ok(!/--squash|--rebase/.test(argv), `merge argv ${argv}`);
	const s = snapshot(ctx.botsDir);
	const pr1 = s.prs.find((p) => p.number === 1);
	ok(pr1?.closed_at, "PR 1 watch closed");
	strictEqual(pr1.close_reason, "merged");
	strictEqual(s.prs.filter((p) => p.closed_at === null).length, 2, "PRs 2 and 3 stay open");
	strictEqual(mergedComments(ctx.botsDir), 1);
	strictEqual(cardStatus(ctx.botsDir, "n"), "working");
});

await check("U40: a MERGED poll after the merge adds no second merged comment", async (ctx) => {
	ctx.liveAgent([1, 2, 3]);
	let r = ctx.wb(["pr", "merge", "o/r#1", "--match-head", "abc1234"]);
	strictEqual(r.status, 0, r.stderr);
	writeFileSync(join(ctx.stubDir, "all.json"), JSON.stringify([prJson(1, "MERGED"), prJson(2, "OPEN"), prJson(3, "OPEN")]));
	writeFileSync(join(ctx.stubDir, "open.json"), JSON.stringify([prJson(2, "OPEN"), prJson(3, "OPEN")]));
	await pollGithub(ctx.store, { repos: [REPO] });
	ok(ctx.calls().some((c) => c.startsWith("pr list") && c.includes("--state all")), `poll never reached the stub: ${ctx.calls()}`);
	strictEqual(mergedComments(ctx.botsDir), 1, "the poll repeated the merged comment");
	strictEqual(snapshot(ctx.botsDir).prs.filter((p) => p.closed_at === null).length, 2);
	strictEqual(ctx.calls().filter((c) => c.startsWith("pr merge")).length, 1, "the poll merged nothing");
});

await check("U40: the last open PR of a closing agent merges and closes its card", (ctx) => {
	ctx.liveAgent([2, 3], true);
	strictEqual(cardStatus(ctx.botsDir, "n"), "working", "open PRs keep the closing agent's card working");
	let r = ctx.wb(["pr", "merge", "o/r#2", "--match-head", "head2"]);
	strictEqual(r.status, 0, r.stderr);
	strictEqual(r.stdout.trim().split("\n").at(-1), "agent n card: working");
	r = ctx.wb(["pr", "merge", "o/r#3", "--match-head", "head3"]);
	strictEqual(r.status, 0, r.stderr);
	strictEqual(r.stdout.trim().split("\n").at(-1), "agent n card: done");
	strictEqual(cardStatus(ctx.botsDir, "n"), "done");
});

await check("U40: a refused merge exits 1 with gh's stderr and changes no state", (ctx) => {
	ctx.liveAgent([1]);
	const before = snapshot(ctx.botsDir);
	writeFileSync(join(ctx.stubDir, "refuse"), "");
	const r = ctx.wb(["pr", "merge", "o/r#1", "--match-head", "abc1234"]);
	strictEqual(r.status, 1, r.stdout);
	ok(r.stderr.includes("gh pr merge failed (exit 1): GraphQL: Pull request is not mergeable"), r.stderr);
	deepStrictEqual(snapshot(ctx.botsDir), before);
	deepStrictEqual(ctx.calls(), ["pr merge 1 -R o/r --merge --match-head-commit abc1234"]);
});

await check("U40: a missing --match-head or a --squash exits 1 before gh runs", (ctx) => {
	ctx.liveAgent([1]);
	const before = snapshot(ctx.botsDir);
	const missing = ctx.wb(["pr", "merge", "o/r#1"]);
	strictEqual(missing.status, 1);
	ok(missing.stderr.includes("Missing option '--match-head'."), missing.stderr);
	const squash = ctx.wb(["pr", "merge", "o/r#1", "--match-head", "abc1234", "--squash"]);
	strictEqual(squash.status, 1);
	ok(squash.stderr.includes("No such option: --squash"), squash.stderr);
	deepStrictEqual(ctx.calls(), [], "gh must not be called");
	deepStrictEqual(snapshot(ctx.botsDir), before);
});

await check("U40: merging a PR with no open watch merges it and reports no open watch", (ctx) => {
	const r = ctx.wb(["pr", "merge", "o/r#9", "--match-head", "abc1234"]);
	strictEqual(r.status, 0, r.stderr);
	deepStrictEqual(r.stdout.trim().split("\n"), ["merged o/r#9 @abc1234", "no open watch"]);
	deepStrictEqual(ctx.calls(), ["pr merge 9 -R o/r --merge --match-head-commit abc1234"]);
});

await check("U40: wb pr --help lists merge", (ctx) => {
	const r = ctx.wb(["pr", "--help"]);
	strictEqual(r.status, 0, r.stderr);
	ok(/^\s+merge\s/m.test(r.stdout), r.stdout);
});

rmSync(tmp, { recursive: true, force: true });
console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
