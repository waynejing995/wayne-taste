/**
 * Tests for pollGithub and `inbox github poll` (U8-U20, U34-U37).
 *
 *   node inbox/tests/github-poll.test.mjs
 */
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import fc from "fast-check";
import { createJiti } from "../../tests/host.mjs";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { pollGithub, prSnapshots, REPO_EVENT_KINDS } = await jiti.import("../cli/github/poll.ts");
const { readCursor, writeCursor } = await jiti.import("../cli/github/cursor.ts");
const { getCursor } = await jiti.import("../../state/cursors.ts");
const { withRead } = await jiti.import("../../state/db.ts");
const { tombstoneLine } = await jiti.import("../../state/legacy-import.ts");
const { AUTO } = await jiti.import("../cli/github/auto-review.ts");
const { inbox } = await jiti.import("../cli/main.ts");
const { InboxError, stamp } = await jiti.import("../cli/ledger.ts");
const { syncPrSnapshots, watchPr } = await jiti.import("../../state/watches.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const jobs = await jiti.import("../cli/jobs.ts");
import { archived, live } from "./rows.mjs";

let failed = 0;

async function check(label, fn) {
	const dir = mkdtempSync(join(tmpdir(), "inbox-poll-"));
	// The inbox's owner is the one profile under the bots root; the child jobs inherit WAYNE_BOTS_DIR.
	const botsDir = join(dir, "bots");
	const savedBots = process.env.WAYNE_BOTS_DIR;
	process.env.WAYNE_BOTS_DIR = botsDir;
	makeBot(botsDir, "alfred", { inbox: dir });
	try {
		await fn(dir, openStore(dir, "alfred", botsDir));
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		if (savedBots === undefined) delete process.env.WAYNE_BOTS_DIR;
		else process.env.WAYNE_BOTS_DIR = savedBots;
		rmSync(dir, { recursive: true, force: true });
	}
}

function writeRules(dir, yaml) {
	writeFileSync(join(dir, "rules.yaml"), yaml);
}

function ledgerRows(store) {
	return live(store);
}

function archiveRows(store) {
	return archived(store);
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

/**
 * `hashDir` minus SQLite's own sidecars. A read-only connection to a WAL database whose `-wal`/`-shm` are absent
 * creates both and cannot remove them on close, so `-shm` (the wal-index cache) and an empty `-wal` are not data.
 * A `-wal` with bytes is data and stays in the comparison, as does the main database.
 */
function dataHashes(dir) {
	const files = hashDir(dir);
	for (const [key, sha] of Object.entries(files)) {
		if (key.endsWith(".sqlite-shm") || (key.endsWith(".sqlite-wal") && sha === EMPTY_SHA256)) delete files[key];
	}
	return files;
}

const okJson = (data) => ({ code: 0, stdout: JSON.stringify(data), stderr: "" });
const failRes = (code, stderr) => ({ code, stdout: "", stderr });

const FIXED_NOW = new Date("2026-12-08T12:00:00Z");
const SINCE = "2026-12-08T10:00:00Z";

function seedPrCursor(store, repos, at = SINCE) {
	const prs = {};
	for (const r of repos) prs[r] = at;
	writeCursor(store, { version: 1, prs, events: {} });
}

// U8: human review after since
await check("U8: human review after since produces exact key, subject, note, link, and fields", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { number: "17", event: review, state: APPROVED, actor: alice }
      action: notify
      tag: pr-review
`,
	);
	seedPrCursor(store, ["o/r"]);

	const exec = async (args) => {
		if (args.includes("all")) {
			return okJson([
				{
					number: 17,
					title: "Title",
					url: "https://github.com/o/r/pull/17",
					state: "OPEN",
					mergedAt: null,
					reviews: [
						{ id: 456, body: "LGTM", state: "APPROVED", submittedAt: "2026-12-08T10:30:00Z", author: { login: "alice" } },
						{ id: 111, body: "old", state: "COMMENTED", submittedAt: "2026-12-08T09:00:00Z", author: { login: "bob" } },
					],
					comments: [],
					statusCheckRollup: [],
				},
			]);
		}
		return okJson([]);
	};

	const out = await pollGithub(store, { exec, now: () => FIXED_NOW });
	strictEqual(out, "github:o/r#17:review:456 -> notify 1 pr-review");
	const rows = ledgerRows(store);
	strictEqual(rows.length, 1);
	strictEqual(rows[0].key, "github:o/r#17:review:456");
	strictEqual(rows[0].subject, "r#17");
	strictEqual(rows[0].note, "alice APPROVED: Title");
	strictEqual(rows[0].link, "https://github.com/o/r/pull/17");
	strictEqual(rows[0].tag, "pr-review");
});

// U9: auto-review review, auto-review comment, marker-less correction, and non-auto comment ignored
await check("U9: auto-review review, auto-review comment, marker-less correction emit auto-review fields; normal comment skipped", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review, actor: auto-review, verdict: clean, commit: "123456789" }
      action: notify
      tag: auto-clean
    - when: { event: review, actor: auto-review, state: COMMENTED, verdict: critical }
      action: notify
      tag: auto-crit-comment
    - when: { event: review, actor: auto-review }
      action: notify
      tag: auto-other
`,
	);
	seedPrCursor(store, ["o/r"]);

	const exec = async (args) => {
		if (args.includes("all")) {
			return okJson([
				{
					number: 22,
					title: "Fix bug",
					url: "https://github.com/o/r/pull/22",
					state: "OPEN",
					mergedAt: null,
					reviews: [
						{
							id: "PRR_1",
							body: `${AUTO}\nReviewed commit: 123456789abcdef\nNo critical issues found.`,
							state: "COMMENTED",
							submittedAt: "2026-12-08T10:10:00Z",
							author: { login: "wayne" },
						},
					],
					comments: [
						{
							id: "IC_2",
							url: "https://github.com/o/r/pull/22#issuecomment-2",
							createdAt: "2026-12-08T10:15:00Z",
							body: `${AUTO}\n### CRITICAL\n1. Bug here`,
						},
						{
							id: "IC_3",
							url: "https://github.com/o/r/pull/22#issuecomment-3",
							createdAt: "2026-12-08T10:20:00Z",
							body: "**Correction: this comment replaces my earlier summary (issuecomment-1).**\n### CRITICAL\n1. Missed issue",
						},
						{
							id: "IC_4",
							url: "https://github.com/o/r/pull/22#issuecomment-4",
							createdAt: "2026-12-08T10:25:00Z",
							body: "Just a normal discussion comment.",
						},
					],
					statusCheckRollup: [],
				},
			]);
		}
		return okJson([]);
	};

	const out = await pollGithub(store, { exec, now: () => FIXED_NOW });
	const lines = out.split("\n");
	strictEqual(lines.length, 3);
	strictEqual(lines[0], "github:o/r#22:review:PRR_1 -> notify 1 auto-clean");
	strictEqual(lines[1], "github:o/r#22:comment:IC_2 -> notify 2 auto-crit-comment");
	strictEqual(lines[2], "github:o/r#22:comment:IC_3 -> notify 3 auto-crit-comment");

	const rows = ledgerRows(store);
	strictEqual(rows.length, 3);
	strictEqual(rows[0].note, "auto-review review verdict=clean commit=123456789: Fix bug");
	strictEqual(rows[1].note, "auto-review comment verdict=critical: Fix bug");
	strictEqual(rows[1].link, "https://github.com/o/r/pull/22#issuecomment-2");
	strictEqual(rows[2].note, "auto-review comment verdict=critical: Fix bug");
	strictEqual(rows[2].link, "https://github.com/o/r/pull/22#issuecomment-3");
});

// U10: check runs and merges
await check("U10: completed checks (with/without /job/<id>), before-since skip, in-progress skip, and merge timing", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: check, state: FAILURE }
      action: notify
      tag: ci-failed
    - when: { event: merged }
      action: notify
      tag: pr-merged
`,
	);
	seedPrCursor(store, ["o/r"]);

	const exec = async (args) => {
		if (args.includes("all")) {
			return okJson([
				{
					number: 30,
					title: "CI test",
					url: "https://github.com/o/r/pull/30",
					state: "MERGED",
					mergedAt: "2026-12-08T09:59:00Z", // before since -> no row
					reviews: [],
					comments: [],
					statusCheckRollup: [
						{
							__typename: "CheckRun",
							name: "build",
							status: "COMPLETED",
							conclusion: "FAILURE",
							completedAt: "2026-12-08T10:05:00Z",
							detailsUrl: "https://github.com/o/r/actions/runs/9/job/123",
						},
						{
							__typename: "CheckRun",
							name: "lint",
							status: "COMPLETED",
							conclusion: "FAILURE",
							completedAt: "2026-12-08T10:06:00Z",
							detailsUrl: "https://ci.example.com/status",
						},
						{
							__typename: "CheckRun",
							name: "old-fail",
							status: "COMPLETED",
							conclusion: "FAILURE",
							completedAt: "2026-12-08T09:00:00Z", // before since -> no row
							detailsUrl: "https://github.com/o/r/actions/runs/9/job/999",
						},
						{
							__typename: "CheckRun",
							name: "running",
							status: "IN_PROGRESS",
							conclusion: null,
							completedAt: null,
							detailsUrl: "https://github.com/o/r/actions/runs/9/job/555",
						},
					],
				},
			]);
		}
		return okJson([]);
	};

	const out = await pollGithub(store, { exec, now: () => FIXED_NOW });
	deepStrictEqual(out.split("\n"), [
		"github:o/r#30:check:123 -> notify 1 ci-failed",
		"github:o/r#30:check:lint -> notify 2 ci-failed",
	]);
	const rows = ledgerRows(store);
	strictEqual(rows.length, 2);
	strictEqual(rows[0].note, "build FAILURE: CI test");
	strictEqual(rows[1].note, "lint FAILURE: CI test");
});

// U11: conflicts per headRefOid
await check("U11: CONFLICTING head aaa -> 1 row; rerun same head -> seen; head bbb -> new row", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: conflict, state: CONFLICTING }
      action: notify
      tag: pr-conflict
`,
	);
	let head = "aaa";
	const exec = async (args) => {
		if (args.includes("open")) {
			return okJson([
				{ number: 41, title: "Rebase me", url: "https://github.com/o/r/pull/41", mergeable: "CONFLICTING", headRefOid: head },
				{ number: 42, title: "Clean", url: "https://github.com/o/r/pull/42", mergeable: "MERGEABLE", headRefOid: "ccc" },
			]);
		}
		return okJson([]);
	};

	strictEqual(await pollGithub(store, { exec, now: () => FIXED_NOW }), "github:o/r#41:conflict:aaa -> notify 1 pr-conflict");
	strictEqual(await pollGithub(store, { exec, now: () => FIXED_NOW }), "github:o/r#41:conflict:aaa -> seen 1 pr-conflict");
	head = "bbb";
	strictEqual(await pollGithub(store, { exec, now: () => FIXED_NOW }), "github:o/r#41:conflict:bbb -> notify 2 pr-conflict");
	strictEqual(ledgerRows(store).length, 2);
});

// U12: legacy seed from cursors/github-prs.since, imported into github-prs-seed and fenced; next run uses github.json
await check("U12: seeds since from cursors/github-prs.since (fenced to tombstone + .migrated); next run uses new date", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	mkdirSync(store.file("cursors"), { recursive: true });
	const legacyFile = store.file("cursors", "github-prs.since");
	const legacyBytes = "2026-12-01T08:30:00Z\n";
	writeFileSync(legacyFile, legacyBytes);

	const calls = [];
	const exec = async (args) => {
		calls.push(args);
		return okJson([]);
	};

	const now1 = new Date("2026-12-08T14:00:00Z");
	await pollGithub(store, { exec, now: () => now1 });

	const firstAll = calls.find((a) => a.includes("all"));
	ok(firstAll.includes("updated:>=2026-12-01"), `expected legacy seed date in ${JSON.stringify(firstAll)}`);
	strictEqual(readCursor(store).prs["o/r"], "2026-12-08T14:00:00Z");
	strictEqual(getCursor(store, "github-prs-seed"), "2026-12-01T08:30:00Z");
	strictEqual(readFileSync(legacyFile, "utf8"), `${tombstoneLine("github-prs.since")}\n`);
	strictEqual(readFileSync(`${legacyFile}.migrated`, "utf8"), legacyBytes);

	calls.length = 0;
	const now2 = new Date("2026-12-09T01:00:00Z");
	await pollGithub(store, { exec, now: () => now2 });
	const secondAll = calls.find((a) => a.includes("all"));
	ok(secondAll.includes("updated:>=2026-12-08"), `expected updated cursor date in ${JSON.stringify(secondAll)}`);
	strictEqual(readCursor(store).prs["o/r"], "2026-12-09T01:00:00Z");
	strictEqual(getCursor(store, "github-prs-seed"), "2026-12-01T08:30:00Z");
	strictEqual(readFileSync(legacyFile, "utf8"), `${tombstoneLine("github-prs.since")}\n`);
	strictEqual(readFileSync(`${legacyFile}.migrated`, "utf8"), legacyBytes);
});

// U13: partial scope failure keeps failed scope's position while advancing healthy scope
await check("U13: o/ok advances while o/bad keeps prior position; InboxError lists ok lines and bad failure", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/ok:
    - when: { event: review }
      action: notify
      tag: pr-review
  o/bad:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	const priorOk = "2026-12-07T00:00:00Z";
	const priorBad = "2026-12-06T00:00:00Z";
	writeCursor(store, { version: 1, prs: { "o/ok": priorOk, "o/bad": priorBad }, events: {} });

	const exec = async (args) => {
		const repo = args[args.indexOf("-R") + 1];
		if (repo === "o/bad") return failRes(1, "network error");
		if (args.includes("all")) {
			return okJson([
				{
					number: 1,
					title: "Good",
					url: "https://github.com/o/ok/pull/1",
					state: "OPEN",
					mergedAt: null,
					reviews: [{ id: 10, body: "ok", state: "APPROVED", submittedAt: "2026-12-08T10:00:00Z", author: { login: "bob" } }],
					comments: [],
					statusCheckRollup: [],
				},
			]);
		}
		return okJson([]);
	};

	await rejects(
		() => pollGithub(store, { exec, now: () => FIXED_NOW }),
		(err) => {
			ok(err instanceof InboxError, "expected InboxError");
			ok(err.message.includes("github:o/ok#1:review:10 -> notify 1 pr-review"), `missing ok line: ${err.message}`);
			ok(err.message.includes("pr o/bad failed:"), `missing failed scope: ${err.message}`);
			return true;
		},
	);

	const after = readCursor(store);
	strictEqual(after.prs["o/ok"], "2026-12-08T12:00:00Z");
	strictEqual(after.prs["o/bad"], priorBad);
});

// U14: fast-check property — random failures across scopes never duplicate any key across ledger + archive
await check("U14: fast-check random scope failures never duplicate a key across ledger.tsv and archive.tsv", async () => {
	await fc.assert(
		fc.asyncProperty(
			fc.array(
				fc.record({
					failPr: fc.boolean(),
					failNotif: fc.boolean(),
					failEvents: fc.boolean(),
				}),
				{ minLength: 2, maxLength: 8 },
			),
			async (runs) => {
				const dir = mkdtempSync(join(tmpdir(), "inbox-fc-"));
				try {
					const botsDir = join(dir, "bots");
					makeBot(botsDir, "alfred", { inbox: dir });
					const store = openStore(dir, "alfred", botsDir);
					writeRules(
						dir,
						`github:
  o/r:
    - when: { event: [review, pr_opened] }
      action: notify
      tag: gh-ev
    - when: { event: merged }
      action: log
      tag: gh-merged
  notifications:
    - when: { event: mention }
      action: notify
      tag: gh-notif
`,
					);
					writeCursor(store, {
						version: 1,
						prs: { "o/r": "2026-12-08T10:00:00Z" },
						notifications: "2026-12-08T10:00:00Z",
						events: { "o/r": "ts:2026-12-08T10:00:00.000Z" },
					});

					for (const step of runs) {
						const exec = async (args) => {
							if (args[0] === "pr") {
								if (step.failPr) return failRes(1, "boom pr");
								if (args.includes("all")) {
									return okJson([
										{
											number: 5,
											title: "PR5",
											url: "https://github.com/o/r/pull/5",
											state: "MERGED",
											mergedAt: "2026-12-08T11:00:00Z",
											reviews: [{ id: 50, body: "ok", state: "APPROVED", submittedAt: "2026-12-08T10:30:00Z", author: { login: "alice" } }],
											comments: [],
											statusCheckRollup: [],
										},
									]);
								}
								return okJson([]);
							}
							if (args[0] === "api" && args.some((a) => a.startsWith("notifications"))) {
								if (step.failNotif) return failRes(1, "boom notif");
								return okJson([
									{
										id: "n1",
										reason: "mention",
										updated_at: "2026-12-08T10:40:00Z",
										subject: { title: "Ping", url: "https://api.github.com/repos/o/r/pulls/5", type: "PullRequest" },
										repository: { full_name: "o/r" },
									},
								]);
							}
							if (args[0] === "api" && args.some((a) => a.startsWith("repos/"))) {
								if (step.failEvents) return failRes(1, "boom events");
								return okJson([
									{
										id: "e1",
										type: "PullRequestEvent",
										created_at: "2026-12-08T10:50:00Z",
										actor: { login: "bob" },
										payload: { action: "opened", pull_request: { number: 5, title: "PR5", html_url: "https://github.com/o/r/pull/5" } },
									},
								]);
							}
							return okJson([]);
						};

						try {
							await pollGithub(store, { exec, now: () => FIXED_NOW });
						} catch (e) {
							if (!(e instanceof InboxError)) throw e;
						}
					}

					const keys = [...ledgerRows(store), ...archiveRows(store)].map((r) => r.key);
					strictEqual(new Set(keys).size, keys.length, `duplicate key found: ${JSON.stringify(keys)}`);
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
		),
		{ numRuns: 20 },
	);
});

// U15: notifications seeding + 7 reasons + multi-page paginate parsing
await check("U15: notifications run 1 seeds without --paginate; run 2 parses multi-page output and maps 7 reasons", async (dir, store) => {
	writeRules(
		dir,
		`github:
  notifications:
    - action: notify
      tag: notif
`,
	);
	const calls = [];
	let run = 1;
	const exec = async (args) => {
		calls.push(args);
		if (run === 1) {
			return okJson([
				{
					id: "seed1",
					reason: "mention",
					updated_at: "2026-12-08T10:00:00Z",
					subject: { title: "Seed", url: "https://api.github.com/repos/o/r/issues/1", type: "Issue" },
					repository: { full_name: "o/r" },
				},
			]);
		}
		const page1 = [
			{ id: "1", reason: "mention", updated_at: "2026-12-08T10:01:00Z", subject: { title: "One", url: "https://api.github.com/repos/o/r/pulls/10", type: "PullRequest" }, repository: { full_name: "o/r" } },
			{ id: "2", reason: "team_mention", updated_at: "2026-12-08T10:02:00Z", subject: { title: "Two [ghp_secretTokenValue1234567890]", url: "https://api.github.com/repos/o/r/issues/11", type: "Issue" }, repository: { full_name: "o/r" } },
			{ id: "3", reason: "review_requested", updated_at: "2026-12-08T10:03:00Z", subject: { title: "Three][bracket", url: "https://api.github.com/repos/o/r/pulls/12", type: "PullRequest" }, repository: { full_name: "o/r" } },
			{ id: "4", reason: "assign", updated_at: "2026-12-08T10:04:00Z", subject: { title: "Four", url: "https://api.github.com/repos/o/r/issues/13", type: "Issue" }, repository: { full_name: "o/r" } },
		];
		const page2 = [
			{ id: "5", reason: "comment", updated_at: "2026-12-08T10:05:00Z", subject: { title: "Five", url: "https://api.github.com/repos/o/r/pulls/14", type: "PullRequest" }, repository: { full_name: "o/r" } },
			{ id: "6", reason: "ci_activity", updated_at: "2026-12-08T10:06:00Z", subject: { title: "Six", url: null, type: "CheckSuite" }, repository: { full_name: "o/r" } },
			{ id: "7", reason: "state_change", updated_at: "2026-12-08T10:07:00Z", subject: { title: "Seven", url: "https://api.github.com/repos/o/r/issues/15", type: "Issue" }, repository: { full_name: "o/r" } },
		];
		return { code: 0, stdout: `${JSON.stringify(page1)}${JSON.stringify(page2)}`, stderr: "" };
	};

	strictEqual(await pollGithub(store, { exec, now: () => FIXED_NOW }), "");
	strictEqual(calls.length, 1);
	ok(!calls[0].includes("--paginate"), `seed call must not pass --paginate: ${JSON.stringify(calls[0])}`);
	strictEqual(readCursor(store).notifications, "2026-12-08T10:00:00Z");
	strictEqual(ledgerRows(store).length, 0);

	run = 2;
	calls.length = 0;
	const out = await pollGithub(store, { exec, now: () => FIXED_NOW });
	ok(calls[0].includes("--paginate"), `subsequent call must pass --paginate: ${JSON.stringify(calls[0])}`);
	strictEqual(out.split("\n").length, 7);
	strictEqual(readCursor(store).notifications, "2026-12-08T10:07:00Z");

	const rows = ledgerRows(store);
	strictEqual(rows.length, 7);
	deepStrictEqual(
		rows.map((r) => [r.key, r.subject, r.link]),
		[
			["github:notif:1:2026-12-08T10:01:00Z", "r#10", "https://github.com/o/r/pull/10"],
			["github:notif:2:2026-12-08T10:02:00Z", "r#11", "https://github.com/o/r/issues/11"],
			["github:notif:3:2026-12-08T10:03:00Z", "r#12", "https://github.com/o/r/pull/12"],
			["github:notif:4:2026-12-08T10:04:00Z", "r#13", "https://github.com/o/r/issues/13"],
			["github:notif:5:2026-12-08T10:05:00Z", "r#14", "https://github.com/o/r/pull/14"],
			["github:notif:6:2026-12-08T10:06:00Z", "o/r", ""],
			["github:notif:7:2026-12-08T10:07:00Z", "r#15", "https://github.com/o/r/issues/15"],
		],
	);
	ok(rows[1].note.startsWith("mention: Two [«redacted»]"), `expected redacted mention note, got ${rows[1].note}`);
	strictEqual(rows[3].note, "assigned: Four");
	strictEqual(rows[5].note, "ci_activity: Six");
	strictEqual(rows[6].note, "state_change: Seven");
});

// U16: subscribed dropped; rules without notifications make no notifications API call
await check("U16: subscribed notification produces no row; absent notifications place makes no api notifications call", async (dir, store) => {
	writeRules(
		dir,
		`github:
  notifications:
    - action: notify
      tag: notif
`,
	);
	writeCursor(store, { version: 1, prs: {}, notifications: "2026-12-08T10:00:00Z", events: {} });
	const out = await pollGithub(store, {
		exec: async () => okJson([{ id: "s1", reason: "subscribed", updated_at: "2026-12-08T10:10:00Z", subject: { title: "Noise", type: "Issue" }, repository: { full_name: "o/r" } }]),
		now: () => FIXED_NOW,
	});
	strictEqual(out, "");
	strictEqual(ledgerRows(store).length, 0);
	strictEqual(readCursor(store).notifications, "2026-12-08T10:10:00Z");

	// Without notifications place: no api notifications call
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	const calls = [];
	await pollGithub(store, {
		exec: async (args) => {
			calls.push(args);
			return okJson([]);
		},
		now: () => FIXED_NOW,
	});
	ok(!calls.some((a) => a.some((x) => x.includes("notifications"))), `unexpected notifications call: ${JSON.stringify(calls)}`);
});

// U17: events seeding (newest + 1 ms) and all 9 event mappings
await check("U17: events run 1 seeds ts:newest+1ms with no rows; run 2 maps all 9 REPO_EVENT_KINDS", async (dir, store) => {
	strictEqual(REPO_EVENT_KINDS.length, 9);
	ok(!REPO_EVENT_KINDS.includes("pr_ready") && !REPO_EVENT_KINDS.includes("pr_pushed"), JSON.stringify(REPO_EVENT_KINDS));
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: [pr_opened] }
      action: notify
      tag: repo-ev
    - when: { event: [pr_merged, pr_closed, issue_opened, issue_closed, labeled, issue_comment, pr_review, pr_review_comment] }
      action: notify
      tag: repo-ev
`,
	);
	writeCursor(store, { version: 1, prs: { "o/r": "2026-12-08T12:00:00Z" }, events: {} });

	let run = 1;
	const exec = async (args) => {
		if (args[0] === "pr") return okJson([]);
		if (run === 1) {
			return okJson([
				{ id: "seed1", type: "IssuesEvent", created_at: "2026-12-08T10:00:00Z", actor: { login: "a" }, payload: { action: "opened", issue: { number: 1, title: "Old" } } },
			]);
		}
		return okJson([
			{ id: "e0", type: "IssuesEvent", created_at: "2026-12-08T09:30:00Z", actor: { login: "a" }, payload: { action: "opened", issue: { number: 1, title: "Old" } } }, // outside the 10-minute look-back behind ts:+1ms -> skipped
			{ id: "e1", type: "PullRequestEvent", created_at: "2026-12-08T10:00:01Z", actor: { login: "u1" }, payload: { action: "opened", pull_request: { number: 10, title: "T1", html_url: "https://github.com/o/r/pull/10" } } },
			{ id: "e2", type: "PullRequestEvent", created_at: "2026-12-08T10:00:02Z", actor: { login: "u2" }, payload: { action: "ready_for_review", pull_request: { number: 10, title: "T2", html_url: "https://github.com/o/r/pull/10" } } }, // no mapped kind -> no row
			{ id: "e3", type: "PullRequestEvent", created_at: "2026-12-08T10:00:03Z", actor: { login: "u3" }, payload: { action: "synchronize", pull_request: { number: 10, title: "T3", html_url: "https://github.com/o/r/pull/10" } } }, // no mapped kind -> no row
			{ id: "e4", type: "PullRequestEvent", created_at: "2026-12-08T10:00:04Z", actor: { login: "u4" }, payload: { action: "merged", pull_request: { number: 10, title: "T4", html_url: "https://github.com/o/r/pull/10", merged: true } } },
			{ id: "e4c", type: "PullRequestEvent", created_at: "2026-12-08T10:00:04.500Z", actor: { login: "u4c" }, payload: { action: "closed", pull_request: { number: 12, title: "T4c", html_url: "https://github.com/o/r/pull/12", merged: true } } },
			{ id: "e5", type: "PullRequestEvent", created_at: "2026-12-08T10:00:05Z", actor: { login: "u5" }, payload: { action: "closed", pull_request: { number: 11, title: "T5", html_url: "https://github.com/o/r/pull/11", merged: false } } },
			{ id: "e6", type: "IssuesEvent", created_at: "2026-12-08T10:00:06Z", actor: { login: "u6" }, payload: { action: "opened", issue: { number: 20, title: "T6", html_url: "https://github.com/o/r/issues/20" } } },
			{ id: "e7", type: "IssuesEvent", created_at: "2026-12-08T10:00:07Z", actor: { login: "u7" }, payload: { action: "closed", issue: { number: 20, title: "T7", html_url: "https://github.com/o/r/issues/20" } } },
			{ id: "e8", type: "IssuesEvent", created_at: "2026-12-08T10:00:08Z", actor: { login: "u8" }, payload: { action: "labeled", issue: { number: 20, title: "T8", html_url: "https://github.com/o/r/issues/20" } } },
			{ id: "e9", type: "IssueCommentEvent", created_at: "2026-12-08T10:00:09Z", actor: { login: "u9" }, payload: { issue: { number: 20, title: "T9" }, comment: { html_url: "https://github.com/o/r/issues/20#issuecomment-9" } } },
			{ id: "e10", type: "PullRequestReviewEvent", created_at: "2026-12-08T10:00:10Z", actor: { login: "u10" }, payload: { pull_request: { number: 10, title: "T10" }, review: { html_url: "https://github.com/o/r/pull/10#pullrequestreview-10" } } },
			{ id: "e11", type: "PullRequestReviewCommentEvent", created_at: "2026-12-08T10:00:11Z", actor: { login: "u11" }, payload: { pull_request: { number: 10, title: "T11" }, comment: { html_url: "https://github.com/o/r/pull/10#discussion_r11" } } },
			{ id: "e12", type: "WatchEvent", created_at: "2026-12-08T10:00:12Z", actor: { login: "u12" }, payload: {} },
		]);
	};

	strictEqual(await pollGithub(store, { exec, now: () => FIXED_NOW }), "");
	strictEqual(readCursor(store).events["o/r"], "ts:2026-12-08T10:00:00.001Z");
	strictEqual(ledgerRows(store).length, 0);

	run = 2;
	const out = await pollGithub(store, { exec, now: () => FIXED_NOW });
	strictEqual(out.split("\n").length, 10);
	strictEqual(readCursor(store).events["o/r"], "ts:2026-12-08T10:00:12.000Z");

	const rows = ledgerRows(store);
	strictEqual(rows.length, 10);
	deepStrictEqual(
		rows.map((r) => [r.key, r.subject, r.note, r.link]),
		[
			["github:event:e1", "r#10", "pr_opened by u1: T1", "https://github.com/o/r/pull/10"],
			["github:event:e4", "r#10", "pr_merged by u4: T4", "https://github.com/o/r/pull/10"],
			["github:event:e4c", "r#12", "pr_merged by u4c: T4c", "https://github.com/o/r/pull/12"],
			["github:event:e5", "r#11", "pr_closed by u5: T5", "https://github.com/o/r/pull/11"],
			["github:event:e6", "r#20", "issue_opened by u6: T6", "https://github.com/o/r/issues/20"],
			["github:event:e7", "r#20", "issue_closed by u7: T7", "https://github.com/o/r/issues/20"],
			["github:event:e8", "r#20", "labeled by u8: T8", "https://github.com/o/r/issues/20"],
			["github:event:e9", "r#20", "issue_comment by u9: T9", "https://github.com/o/r/issues/20#issuecomment-9"],
			["github:event:e10", "r#10", "pr_review by u10: T10", "https://github.com/o/r/pull/10#pullrequestreview-10"],
			["github:event:e11", "r#10", "pr_review_comment by u11: T11", "https://github.com/o/r/pull/10#discussion_r11"],
		],
	);
});

// U18: negated event or PR-feed event does not trigger events feed; event: review does not match pr_review
await check("U18: !pr_opened and event: review do not activate events scope; event: review skips pr_review", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: '!pr_opened' }
      action: notify
      tag: neg
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	const calls = [];
	await pollGithub(store, {
		exec: async (args) => {
			calls.push(args);
			return okJson([]);
		},
		now: () => FIXED_NOW,
	});
	ok(!calls.some((a) => a.some((x) => x.includes("/events"))), `unexpected events call: ${JSON.stringify(calls)}`);

	// Also prove an explicit event: review rule does NOT match pr_review when events scope IS active
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
    - when: { event: pr_opened }
      action: notify
      tag: pr-opened
`,
	);
	writeCursor(store, { version: 1, prs: { "o/r": "2026-12-08T12:00:00Z" }, events: { "o/r": "ts:2026-12-08T10:00:00.000Z" } });
	const out = await pollGithub(store, {
		exec: async (args) => {
			if (args[0] === "pr") return okJson([]);
			return okJson([
				{ id: "ev1", type: "PullRequestReviewEvent", created_at: "2026-12-08T11:00:00Z", actor: { login: "alice" }, payload: { pull_request: { number: 7, title: "X" }, review: { html_url: "https://github.com/o/r/pull/7#r1" } } },
			]);
		},
		now: () => FIXED_NOW,
	});
	strictEqual(out, "github:event:ev1 -> skip unmatched");
});

// U19: dry run across PR, notifications, and events changes no data file sha256 and creates no github.json
await check("U19: dryRun previews rules across all three feeds without writing any data or creating github.json", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review, actor: bob }
      action: ignore
    - when: { event: review }
      action: notify
      tag: pr-review
    - when: { event: pr_opened }
      action: do
      tag: pr-opened
  notifications:
    - when: { event: mention }
      action: notify
      tag: notif-mention
`,
	);
	// Dry run when github.json does NOT exist: notifications seeds (0 events), PR feed runs against 24h fallback, events seeds (0 events)
	const beforeNoCursor = dataHashes(dir);
	const execSeed = async (args) => {
		if (args[0] === "pr" && args.includes("all")) {
			return okJson([
				{
					number: 9,
					title: "Dry",
					url: "https://github.com/o/r/pull/9",
					state: "OPEN",
					mergedAt: null,
					reviews: [
						{ id: 1, body: "hi", state: "APPROVED", submittedAt: "2026-12-08T11:00:00Z", author: { login: "alice" } },
						{ id: 2, body: "me", state: "COMMENTED", submittedAt: "2026-12-08T11:05:00Z", author: { login: "bob" } },
					],
					comments: [],
					statusCheckRollup: [],
				},
			]);
		}
		return okJson([]);
	};
	const dryOut1 = await pollGithub(store, { dryRun: true, exec: execSeed, now: () => FIXED_NOW });
	deepStrictEqual(dryOut1.split("\n"), [
		"github:o/r#9:review:1 -> would notify pr-review",
		"github:o/r#9:review:2 -> would skip ignore",
	]);
	ok(!existsSync(store.file("cursors", "github.json")), "dry run must not create github.json");
	deepStrictEqual(dataHashes(dir), beforeNoCursor);

	// Also test dryRun when cursors exist so notifications + events items are previewed too
	writeCursor(store, {
		version: 1,
		prs: { "o/r": "2026-12-08T10:00:00Z" },
		notifications: "2026-12-08T10:00:00Z",
		events: { "o/r": "ts:2026-12-08T10:00:00.000Z" },
	});
	const beforeWithCursor = dataHashes(dir);
	const dryOut2 = await pollGithub(store, {
		dryRun: true,
		exec: async (args) => {
			if (args[0] === "pr" && args.includes("all")) {
				return okJson([
					{
						number: 9,
						title: "Dry",
						url: "https://github.com/o/r/pull/9",
						state: "OPEN",
						mergedAt: null,
						reviews: [{ id: 1, body: "hi", state: "APPROVED", submittedAt: "2026-12-08T11:00:00Z", author: { login: "alice" } }],
						comments: [],
						statusCheckRollup: [{ __typename: "CheckRun", name: "test", status: "COMPLETED", conclusion: "SUCCESS", completedAt: "2026-12-08T11:00:00Z", detailsUrl: "https://github.com/o/r/actions/runs/1/job/5" }],
					},
				]);
			}
			if (args[0] === "api" && args.some((a) => a.startsWith("notifications"))) {
				return okJson([{ id: "n9", reason: "mention", updated_at: "2026-12-08T11:00:00Z", subject: { title: "Hi", url: "https://api.github.com/repos/o/r/pulls/9", type: "PullRequest" }, repository: { full_name: "o/r" } }]);
			}
			if (args[0] === "api" && args.some((a) => a.startsWith("repos/"))) {
				return okJson([{ id: "ev9", type: "PullRequestEvent", created_at: "2026-12-08T11:00:00Z", actor: { login: "carol" }, payload: { action: "opened", pull_request: { number: 9, title: "Dry", html_url: "https://github.com/o/r/pull/9" } } }]);
			}
			return okJson([]);
		},
		now: () => FIXED_NOW,
	});
	deepStrictEqual(dryOut2.split("\n"), [
		"github:o/r#9:review:1 -> would notify pr-review",
		"github:o/r#9:check:5 -> would skip unmatched",
		"github:notif:n9:2026-12-08T11:00:00Z -> would notify notif-mention",
		"github:event:ev9 -> would do pr-opened",
	]);
	deepStrictEqual(dataHashes(dir), beforeWithCursor);
});

// U20: failing scope's stderr with ghp_ token is redacted in InboxError
await check("U20: failing scope stderr with ghp_ token is redacted in thrown InboxError", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWX";
	await rejects(
		() => pollGithub(store, { exec: async () => failRes(1, `bad auth token=${secret}`), now: () => FIXED_NOW }),
		(err) => {
			ok(err instanceof InboxError);
			ok(!err.message.includes(secret), `token leaked: ${err.message}`);
			ok(err.message.includes("«redacted»"), `missing mask: ${err.message}`);
			return true;
		},
	);
});

// U34: corrupt cursors/github.json fails before any gh call, bytes unchanged
await check("U34: corrupt cursors/github.json throws InboxError naming file, zero gh calls, file unchanged", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	mkdirSync(store.file("cursors"), { recursive: true });
	const cursorFile = store.file("cursors", "github.json");
	const corrupt = "{not valid json";
	writeFileSync(cursorFile, corrupt);

	let calls = 0;
	await rejects(
		() =>
			pollGithub(store, {
				exec: async () => {
					calls++;
					return okJson([]);
				},
				now: () => FIXED_NOW,
			}),
		(err) => err instanceof InboxError && err.message.includes(cursorFile),
	);
	strictEqual(calls, 0);
	strictEqual(readFileSync(cursorFile, "utf8"), corrupt);
});

// U35: jobs.ts running ["inbox", "github", "poll"] with fake gh on PATH settles redacted incident row
await check("U35: scheduled job running inbox github poll with failing gh settles redacted incident row", async (dir, store) => {
	const secret = "ghp_ABCDEFGHIJKLMNOPQRSTUVWX";
	const fakeBin = join(dir, "fake-bin");
	mkdirSync(fakeBin, { recursive: true });
	const fakeGh = join(fakeBin, "gh");
	writeFileSync(fakeGh, `#!/usr/bin/env bash\necho "token=${secret}" >&2\nexit 1\n`);
	chmodSync(fakeGh, 0o755);

	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	await inbox(["schedule", "add", "gh-poll", "--every", "1", "--kind", "shell", "--action", '["inbox","github","poll"]', "--quiet"], store);
	const { patchRunState } = await jiti.import("../../state/schedule.ts");
	patchRunState(store, "gh-poll", (s) => ({ ...s, next_fire: "2026-12-08 12:00" }));

	// Also verify `inbox github poll --help` shows `[repo...]` and no-scope fails cleanly
	const help = await inbox(["github", "poll", "--help"], store);
	ok(help.includes("Usage: wb inbox github poll [repo...]"), `unexpected usage: ${help}`);

	const oldPath = process.env.PATH;
	process.env.PATH = `${fakeBin}${delimiter}${oldPath ?? ""}`;
	try {
		const res = await jobs.runDue(store, { session: false }, jobs.parseStamp("2026-12-08 12:00"));
		ok(res[0].startsWith("fail gh-poll "), `expected fail outcome, got: ${res[0]}`);
	} finally {
		process.env.PATH = oldPath;
	}

	const rows = ledgerRows(store);
	const inc = rows.find((r) => r.key === "incident:gh-poll");
	ok(inc, `expected incident:gh-poll row, got ${JSON.stringify(rows)}`);
	ok(!inc.note.includes(secret), `token leaked into incident note: ${inc.note}`);
	ok(inc.note.includes("«redacted»"), `expected «redacted» in incident note: ${inc.note}`);
});

// U36: notification updated exactly at position T -> seen, position stays T
await check("U36: notification updated at cursor T produces seen and keeps position T", async (dir, store) => {
	writeRules(
		dir,
		`github:
  notifications:
    - action: notify
      tag: notif
`,
	);
	const T = "2026-12-08T10:00:00Z";
	writeCursor(store, { version: 1, prs: {}, notifications: T, events: {} });

	const payload = [
		{ id: "n42", reason: "mention", updated_at: T, subject: { title: "Same second", url: "https://api.github.com/repos/o/r/pulls/42", type: "PullRequest" }, repository: { full_name: "o/r" } },
	];
	const exec = async () => okJson(payload);

	strictEqual(await pollGithub(store, { exec, now: () => FIXED_NOW }), "github:notif:n42:2026-12-08T10:00:00Z -> notify 1 notif");
	strictEqual(readCursor(store).notifications, T);

	strictEqual(await pollGithub(store, { exec, now: () => FIXED_NOW }), "github:notif:n42:2026-12-08T10:00:00Z -> seen 1 notif");
	strictEqual(ledgerRows(store).length, 1);
	strictEqual(readCursor(store).notifications, T);
});

// U37: PR --state all adds review, then --state open fails -> position stays P, row kept; rerun reads seen
await check("U37: PR --state all review kept when --state open fails; cursor stays P; rerun answers seen", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	const P = "2026-12-08T09:00:00Z";
	writeCursor(store, { version: 1, prs: { "o/r": P }, events: {} });

	let failOpen = true;
	const exec = async (args) => {
		if (args.includes("all")) {
			return okJson([
				{
					number: 77,
					title: "Partial",
					url: "https://github.com/o/r/pull/77",
					state: "OPEN",
					mergedAt: null,
					reviews: [{ id: 88, body: "ok", state: "APPROVED", submittedAt: "2026-12-08T10:00:00Z", author: { login: "alice" } }],
					comments: [],
					statusCheckRollup: [],
				},
			]);
		}
		if (failOpen) return failRes(1, "open query failed");
		return okJson([]);
	};

	await rejects(
		() => pollGithub(store, { exec, now: () => FIXED_NOW }),
		(err) => err instanceof InboxError && err.message.includes("pr o/r"),
	);
	strictEqual(readCursor(store).prs["o/r"], P);
	strictEqual(ledgerRows(store).length, 1);
	strictEqual(ledgerRows(store)[0].key, "github:o/r#77:review:88");

	failOpen = false;
	const out = await pollGithub(store, { exec, now: () => FIXED_NOW });
	strictEqual(out, "github:o/r#77:review:88 -> seen 1 pr-review");
	strictEqual(ledgerRows(store).length, 1);
	strictEqual(readCursor(store).prs["o/r"], "2026-12-08T12:00:00Z");
});

// S2: pr_ready/pr_pushed are no longer activators — only their rules make no events call (PR feed still runs)
await check("rules naming only pr_ready/pr_pushed do not activate the events feed; the PR feed still runs", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: [pr_ready, pr_pushed] }
      action: notify
      tag: repo-ev
`,
	);
	const calls = [];
	await pollGithub(store, {
		exec: async (args) => {
			calls.push(args);
			return okJson([]);
		},
		now: () => FIXED_NOW,
	});
	ok(!calls.some((a) => a.some((x) => x.includes("/events"))), `unexpected events call: ${JSON.stringify(calls)}`);
	ok(calls.some((a) => a.includes("-R") && a.includes("o/r")), `expected a PR feed call: ${JSON.stringify(calls)}`);
});

// S2: late event inside the 10-minute look-back is emitted once; older events stay skipped
await check("late event inside the look-back is emitted once; events outside the look-back stay skipped", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: [pr_opened, labeled] }
      action: notify
      tag: repo-ev
`,
	);
	writeCursor(store, { version: 1, prs: {}, events: { "o/r": "ts:2026-12-08T11:00:00.000Z" } });

	const late = { id: "eB", type: "IssuesEvent", created_at: "2026-12-08T10:55:00Z", actor: { login: "bob" }, payload: { action: "labeled", issue: { number: 6, title: "Late" } } }; // 11:00 - 10min <= 10:55 -> inside
	const stale = { id: "eC", type: "IssuesEvent", created_at: "2026-12-08T10:40:00Z", actor: { login: "carol" }, payload: { action: "labeled", issue: { number: 7, title: "Stale" } } }; // before 10:50 -> outside
	const fresh = { id: "eA", type: "PullRequestEvent", created_at: "2026-12-08T11:10:00Z", actor: { login: "alice" }, payload: { action: "opened", pull_request: { number: 5, title: "Fresh", html_url: "https://github.com/o/r/pull/5" } } };
	const execFor = (events) =>
		async (args) => {
			if (args[0] === "pr") return okJson([]);
			return okJson(events);
		};

	strictEqual(await pollGithub(store, { exec: execFor([late, stale]), now: () => FIXED_NOW }), "github:event:eB -> notify 1 repo-ev");
	strictEqual(readCursor(store).events["o/r"], "ts:2026-12-08T11:00:00.000Z");

	// Same list re-read: the late event is deduped by key -> seen, still exactly one ledger row
	strictEqual(await pollGithub(store, { exec: execFor([late, stale]), now: () => FIXED_NOW }), "github:event:eB -> seen 1 repo-ev");
	strictEqual(ledgerRows(store).length, 1);

	// A newer event advances the position; the late event is still inside the look-back -> re-read as seen
	deepStrictEqual((await pollGithub(store, { exec: execFor([fresh, late, stale]), now: () => FIXED_NOW })).split("\n"), [
		"github:event:eA -> notify 2 repo-ev",
		"github:event:eB -> seen 1 repo-ev",
	]);
	strictEqual(readCursor(store).events["o/r"], "ts:2026-12-08T11:10:00.000Z");

	// Once the position moved 10 minutes past it, the late event ages out of the look-back -> no line at all
	strictEqual(await pollGithub(store, { exec: execFor([fresh, late, stale]), now: () => FIXED_NOW }), "github:event:eA -> seen 2 repo-ev");
	strictEqual(ledgerRows(store).length, 2);
});

// S2: a repo added after the cutover seeds from the newest existing prs position, not the frozen legacy since
await check("new repo after cutover seeds from the newest prs position; legacy github-prs.since only when github.json has none", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/old:
    - when: { event: review }
      action: notify
      tag: pr-review
  o/new:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	mkdirSync(store.file("cursors"), { recursive: true });
	writeFileSync(store.file("cursors", "github-prs.since"), "2026-11-01T00:00:00Z\n");
	writeCursor(store, { version: 1, prs: { "o/old": "2026-12-08T10:00:00Z" }, events: {} });

	const calls = [];
	const exec = async (args) => {
		calls.push(args);
		return okJson([]);
	};
	await pollGithub(store, { exec, now: () => FIXED_NOW });
	const allFor = (repo) => calls.find((a) => a.includes("-R") && a[a.indexOf("-R") + 1] === repo && a.includes("all"));
	ok(allFor("o/new").includes("updated:>=2026-12-08"), `o/new must seed from the newest prs position: ${JSON.stringify(allFor("o/new"))}`);
	ok(!allFor("o/new").includes("2026-11-01"), `o/new must not seed from the frozen legacy date: ${JSON.stringify(allFor("o/new"))}`);
	ok(allFor("o/old").includes("updated:>=2026-12-08"), `o/old keeps its own position: ${JSON.stringify(allFor("o/old"))}`);
	strictEqual(readCursor(store).prs["o/new"], "2026-12-08T12:00:00Z");

	// github.json exists but holds no prs positions: the legacy file still seeds a new repo
	writeRules(
		dir,
		`github:
  o/fresh:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	writeCursor(store, { version: 1, prs: {}, events: {} });
	calls.length = 0;
	await pollGithub(store, { exec, now: () => FIXED_NOW });
	const freshAll = calls.find((a) => a.includes("all"));
	ok(freshAll.includes("updated:>=2026-11-01"), `no prs in github.json -> legacy seed: ${JSON.stringify(freshAll)}`);
});

// S2: a github place that is not owner/name, notifications or * is an InboxError naming it
await check("bad github place key is an InboxError naming it; * stays a valid rules-only place", async (dir, store) => {
	writeRules(
		dir,
		`github:
  "bad place!":
    - action: notify
      tag: x
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);
	let calls = 0;
	await rejects(
		() =>
			pollGithub(store, {
				exec: async () => {
					calls++;
					return okJson([]);
				},
				now: () => FIXED_NOW,
			}),
		(err) => err instanceof InboxError && err.message.includes(store.file("rules.yaml")) && err.message.includes("bad place!"),
	);
	strictEqual(calls, 0);

	// "*" is a valid rules-only wildcard place: no error, PR repos still poll
	writeRules(
		dir,
		`github:
  o/r:
    - when: { event: review }
      action: notify
      tag: pr-review
  "*":
    - action: ignore
`,
	);
	strictEqual(await pollGithub(store, { exec: async () => okJson([]), now: () => FIXED_NOW }), "");
});

// Extra check: no github scope throws InboxError naming rules.yaml; CLI positional repo args and 0-arg --dry-run
await check("empty github scope throws InboxError naming rules.yaml; CLI repo arg overrides PR list", async (dir, store) => {
	writeRules(
		dir,
		`agents:
  "*":
    - when: { event: result }
      action: notify
      tag: agent-result
`,
	);
	await rejects(
		() => pollGithub(store, { exec: async () => okJson([]), now: () => FIXED_NOW }),
		(err) => err instanceof InboxError && err.message.includes(store.file("rules.yaml")) && err.message.includes("no github scope"),
	);

	// Positional args override PR list via inbox() with fake gh on PATH
	const fakeBin = join(dir, "fake-bin");
	const argsLog = join(dir, "gh-args.log");
	mkdirSync(fakeBin, { recursive: true });
	const fakeGh = join(fakeBin, "gh");
	writeFileSync(fakeGh, `#!/usr/bin/env bash\nprintf "%s\\n" "$*" >> "${argsLog}"\necho "[]"\n`);
	chmodSync(fakeGh, 0o755);

	writeRules(
		dir,
		`github:
  o/default:
    - when: { event: review }
      action: notify
      tag: pr-review
`,
	);

	const oldPath = process.env.PATH;
	process.env.PATH = `${fakeBin}${delimiter}${oldPath ?? ""}`;
	try {
		strictEqual(await inbox(["github", "poll", "o/other", "--dry-run"], store), "");
		const logged1 = readFileSync(argsLog, "utf8");
		ok(logged1.includes("-R o/other"), `expected -R o/other in ${logged1}`);
		ok(!logged1.includes("o/default"), `unexpected o/default in ${logged1}`);

		writeFileSync(argsLog, "");
		strictEqual(await inbox(["github", "poll", "--dry-run"], store), "");
		const logged2 = readFileSync(argsLog, "utf8");
		ok(logged2.includes("-R o/default"), `expected -R o/default in ${logged2}`);
	} finally {
		process.env.PATH = oldPath;
	}

	const help = await inbox(["github", "poll", "--help"], store);
	ok(help.includes("Usage: wb inbox github poll [repo...] [OPTIONS]"), help);
});

// U8 (board-v2 I3): poll caches PR snapshots on pr_watches without inserting unwatched rows or changing gh args
await check("U8 (I3): watched PR gets snapshot cached, unwatched PR skipped, dryRun writes nothing, unchanged gh argv", async (dir, store) => {
	writeRules(
		dir,
		`github:
  o/r:
    - action: ignore
`,
	);
	seedPrCursor(store, ["o/r"]);
	watchPr(store, "o/r", 101, "alice", "my pr");

	const watchRow = (num) =>
		withRead(store.root, undefined, (db) => {
			const row = db
				.prepare("SELECT pr_state, ci_state, review_verdict, head_sha, synced_at FROM pr_watches WHERE bot_slug = ? AND repo = ? AND number = ?")
				.get(store.slug, "o/r", num);
			return row ? { ...row } : undefined;
		});
	const watchCount = () =>
		withRead(store.root, 0, (db) => Number(db.prepare("SELECT COUNT(*) AS n FROM pr_watches WHERE bot_slug = ? AND repo = ?").get(store.slug, "o/r")?.n ?? 0));

	const allPayload = [
		{
			number: 101,
			title: "Watched PR",
			url: "https://github.com/o/r/pull/101",
			state: "OPEN",
			mergedAt: null,
			reviews: [
				{
					id: "PRR_10",
					body: `${AUTO}\nReviewed commit: abc1234\nNo critical issues found.`,
					state: "COMMENTED",
					submittedAt: "2026-12-08T10:10:00Z",
					author: { login: "wayne" },
				},
			],
			comments: [
				{
					id: "IC_11",
					url: "https://github.com/o/r/pull/101#issuecomment-11",
					createdAt: "2026-12-08T10:20:00Z",
					body: `${AUTO}\n### CRITICAL\n1. Bug here`,
				},
			],
			statusCheckRollup: [
				{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" },
				{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
			],
		},
		{
			number: 202,
			title: "Unwatched PR",
			url: "https://github.com/o/r/pull/202",
			state: "OPEN",
			mergedAt: null,
			reviews: [],
			comments: [],
			statusCheckRollup: [{ __typename: "CheckRun", name: "build", status: "COMPLETED", conclusion: "SUCCESS" }],
		},
	];
	const openPayload = [
		{ number: 101, title: "Watched PR", url: "https://github.com/o/r/pull/101", mergeable: "MERGEABLE", headRefOid: "sha101" },
		{ number: 202, title: "Unwatched PR", url: "https://github.com/o/r/pull/202", mergeable: "MERGEABLE", headRefOid: "sha202" },
	];

	const calls = [];
	const exec = async (args) => {
		calls.push(args);
		if (args.includes("all")) return okJson(allPayload);
		if (args.includes("open")) return okJson(openPayload);
		return okJson([]);
	};

	// Dry run must write no snapshot
	await pollGithub(store, { dryRun: true, exec, now: () => FIXED_NOW });
	deepStrictEqual(watchRow(101), {
		pr_state: null,
		ci_state: null,
		review_verdict: null,
		head_sha: null,
		synced_at: null,
	});

	// Real run writes snapshot for watched PR #101 only, never inserts unwatched #202, and sends exact 2 gh calls
	calls.length = 0;
	await pollGithub(store, { exec, now: () => FIXED_NOW });
	deepStrictEqual(calls, [
		[
			"pr",
			"list",
			"-R",
			"o/r",
			"--author",
			"@me",
			"--state",
			"all",
			"--limit",
			"50",
			"--search",
			"updated:>=2026-12-08",
			"--json",
			"number,title,url,state,mergedAt,reviews,comments,statusCheckRollup",
		],
		[
			"pr",
			"list",
			"-R",
			"o/r",
			"--author",
			"@me",
			"--state",
			"open",
			"--limit",
			"50",
			"--json",
			"number,title,url,mergeable,headRefOid",
		],
	]);
	strictEqual(watchCount(), 1);
	strictEqual(watchRow(202), undefined);
	deepStrictEqual(watchRow(101), {
		pr_state: "OPEN",
		ci_state: "FAILURE",
		review_verdict: "critical",
		head_sha: "sha101",
		synced_at: stamp(FIXED_NOW, true),
	});

	// Second poll: #101 with empty statusCheckRollup clears ci_state to NULL;
	// another watched PR #103 present only in openPrs keeps previous pr_state/ci_state/review_verdict and updates head_sha/synced_at.
	watchPr(store, "o/r", 103, "bob");
	syncPrSnapshots(
		store,
		"o/r",
		[{ number: 103, prState: "OPEN", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "old103" }],
		new Date("2026-12-08T11:00:00Z"),
	);
	const t2 = new Date("2026-12-08T12:05:00Z");
	await pollGithub(store, {
		exec: async (args) => {
			if (args.includes("all")) {
				return okJson([
					{
						number: 101,
						title: "Watched PR",
						url: "https://github.com/o/r/pull/101",
						state: "OPEN",
						mergedAt: null,
						reviews: [],
						comments: [],
						statusCheckRollup: [],
					},
				]);
			}
			return okJson([
				{ number: 101, title: "Watched PR", url: "https://github.com/o/r/pull/101", mergeable: "MERGEABLE", headRefOid: "sha101b" },
				{ number: 103, title: "Open only PR", url: "https://github.com/o/r/pull/103", mergeable: "MERGEABLE", headRefOid: "new103" },
			]);
		},
		now: () => t2,
	});
	deepStrictEqual(watchRow(101), {
		pr_state: "OPEN",
		ci_state: null,
		review_verdict: null,
		head_sha: "sha101b",
		synced_at: stamp(t2, true),
	});
	deepStrictEqual(watchRow(103), {
		pr_state: "OPEN",
		ci_state: "SUCCESS",
		review_verdict: "clean",
		head_sha: "new103",
		synced_at: stamp(t2, true),
	});
});

// U8 (board-v2 I3): prSnapshots and ciOf aggregation across failure, pending, success, and none
await check("U8 (I3): prSnapshots CI aggregation covers failure, pending (CheckRun + StatusContext), success, and none", async () => {
	const snaps = prSnapshots(
		[
			{
				number: 1,
				title: "Fail checkrun",
				url: "",
				state: "OPEN",
				statusCheckRollup: [
					{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: null },
					{ __typename: "CheckRun", status: "COMPLETED", conclusion: "TIMED_OUT" },
				],
			},
			{
				number: 2,
				title: "Fail status context",
				url: "",
				state: "OPEN",
				statusCheckRollup: [
					{ __typename: "StatusContext", state: "PENDING" },
					{ __typename: "StatusContext", state: "ERROR" },
				],
			},
			{
				number: 3,
				title: "Pending CheckRun",
				url: "",
				state: "OPEN",
				statusCheckRollup: [
					{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
					{ __typename: "CheckRun", status: "IN_PROGRESS", conclusion: null },
				],
			},
			{
				number: 4,
				title: "Pending StatusContext",
				url: "",
				state: "OPEN",
				statusCheckRollup: [{ __typename: "StatusContext", state: "PENDING" }],
			},
			{
				number: 5,
				title: "Success",
				url: "",
				state: "MERGED",
				statusCheckRollup: [
					{ __typename: "CheckRun", status: "COMPLETED", conclusion: "SUCCESS" },
					{ __typename: "StatusContext", state: "SUCCESS" },
				],
			},
			{
				number: 6,
				title: "None",
				url: "",
				state: "CLOSED",
				statusCheckRollup: [],
			},
		],
		[
			{ number: 1, title: "Fail checkrun", url: "", headRefOid: "h1" },
			{ number: 7, title: "Open only", url: "", headRefOid: "h7" },
		],
	);
	deepStrictEqual(snaps, [
		{ number: 1, prState: "OPEN", ciState: "FAILURE", reviewVerdict: null, headSha: "h1" },
		{ number: 2, prState: "OPEN", ciState: "FAILURE", reviewVerdict: null },
		{ number: 3, prState: "OPEN", ciState: "PENDING", reviewVerdict: null },
		{ number: 4, prState: "OPEN", ciState: "PENDING", reviewVerdict: null },
		{ number: 5, prState: "MERGED", ciState: "SUCCESS", reviewVerdict: null },
		{ number: 6, prState: "CLOSED", ciState: null, reviewVerdict: null },
		// A PR only the open list saw is open: prState comes with the head sha.
		{ number: 7, prState: "OPEN", headSha: "h7" },
	]);
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
