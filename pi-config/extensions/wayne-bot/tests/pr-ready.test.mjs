import { deepStrictEqual, equal, match, ok } from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import YAML from "yaml";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
import { live } from "../inbox/tests/rows.mjs";
const { parseAutoReview } = await jiti.import("../inbox/cli/github/auto-review.ts");
const { jobDefinition, runDue, writeJobs, parseStamp } = await jiti.import("../inbox/cli/jobs.ts");
const { patchRunState, RUN_FIELDS } = await jiti.import("../state/schedule.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { readCursor } = await jiti.import("../inbox/cli/github/cursor.ts");
const { getCursor } = await jiti.import("../state/cursors.ts");
const { tombstoneLine } = await jiti.import("../state/legacy-import.ts");
const { TEMPLATE, missingTools } = await jiti.import("../inbox/cli/setup.ts");

const root = dirname(fileURLToPath(import.meta.url));
const bin = join(root, "..", "bin");
const readyScript = join(bin, "pr-ready.sh");
const watchScript = join(bin, "watch-prs.sh");
const HEAD = "853b384b0b3cdb59b5adec6053d756aae5064fa2";
const CLEAN = `Multi-source auto-review @ ${HEAD.slice(0, 8)} (diff \`base...${HEAD.slice(0, 8)}\`): no critical issues found.`;
const GREEN = [
	{ __typename: "CheckRun", name: "Backend unit tests", status: "COMPLETED", conclusion: "SUCCESS" },
	{ __typename: "CheckRun", name: "Docs", status: "COMPLETED", conclusion: "SKIPPED" },
];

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

function pr(comments, checks = GREEN, mergeable = "MERGEABLE") {
	return {
		headRefOid: HEAD,
		mergeable,
		reviews: [],
		statusCheckRollup: checks,
		comments: comments.map(([createdAt, body]) => ({ createdAt, body })),
	};
}

function stackMeta(overrides = {}) {
	return {
		data: {
			repository: {
				defaultBranchRef: { name: "main" },
				pullRequest: {
					number: 1,
					state: "OPEN",
					baseRefName: "main",
					stackEntry: null,
					stack: null,
					...overrides,
				},
			},
		},
	};
}

function setupFakeGh(fixture, options = {}) {
	const dir = mkdtempSync(join(tmpdir(), "m365-pr-ready-"));
	const fixturePath = join(dir, "gh.json");
	const graphqlPath = join(dir, "graphql.json");
	const prsDir = join(dir, "prs");
	const ghPath = join(dir, "gh");
	writeFileSync(fixturePath, JSON.stringify(fixture));
	writeFileSync(graphqlPath, JSON.stringify(options.graphql ?? stackMeta()));
	if (options.prs) {
		mkdirSync(prsDir);
		for (const [num, data] of Object.entries(options.prs)) {
			writeFileSync(join(prsDir, `${num}.json`), JSON.stringify(data));
		}
	}
	writeFileSync(
		ghPath,
		[
			"#!/bin/sh",
			'if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then',
			'  cat "$GH_GRAPHQL_FIXTURE"',
			'elif [ "$1" = "pr" ] && [ "$2" = "view" ] && [ -n "$GH_FORBID_PR_VIEW" ]; then',
			'  echo "unexpected gh pr view $3" >&2',
			"  exit 99",
			'elif [ "$1" = "pr" ] && [ "$2" = "view" ] && [ -n "$GH_PRS_DIR" ] && [ -f "$GH_PRS_DIR/$3.json" ]; then',
			'  cat "$GH_PRS_DIR/$3.json"',
			"else",
			'  cat "$GH_FIXTURE"',
			"fi",
			"",
		].join("\n"),
	);
	chmodSync(ghPath, 0o755);
	// Each test's inbox is <dir>/inbox; one profile names it, under <dir>/bots, the root every child reads.
	makeBot(join(dir, "bots"), "alfred", { inbox: join(dir, "inbox") });
	const env = {
		...process.env,
		PATH: `${dir}:${process.env.PATH ?? ""}`,
		WAYNE_BOTS_DIR: join(dir, "bots"),
		GH_FIXTURE: fixturePath,
		GH_GRAPHQL_FIXTURE: graphqlPath,
		...(options.prs ? { GH_PRS_DIR: prsDir } : {}),
		...(options.forbidPrView ? { GH_FORBID_PR_VIEW: "1" } : {}),
	};
	return { dir, env };
}

function withFakeGh(fixture, fn, options = {}) {
	const { dir, env } = setupFakeGh(fixture, options);
	try {
		return fn(dir, env);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

async function withFakeGhAsync(fixture, fn, options = {}) {
	const { dir, env } = setupFakeGh(fixture, options);
	try {
		return await fn(dir, env);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

function run(command, args, options) {
	const result = spawnSync(command, args, { encoding: "utf8", ...options });
	if (result.error) throw result.error;
	return result;
}

function runReady(fixture, options = {}) {
	return withFakeGh(fixture, (_dir, env) => run(readyScript, ["o/r", String(options.pr ?? 1)], { env }), options);
}

function gate(out, name) {
	const line = out.split("\n").find((item) => item.startsWith(`${name} `));
	if (!line) throw new Error(`missing ${name} gate in output:\n${out}`);
	return line.trim().split(/\s+/)[1];
}

function verdict(body) {
	return `verdict=${parseAutoReview(body).verdict}`;
}


await check("a null detailsUrl does not abort the check selector", () => {
	const result = run("jq", ["-r", '(.detailsUrl // "" | capture("/job/(?<id>[0-9]+)").id) // .name'], { input: '{"detailsUrl":null,"name":"job"}' });
	if (result.status !== 0) throw new Error(result.stderr);
	equal(result.stdout.trim(), "job");
});

await check("ready when latest review is clean on head and checks pass", () => {
	const result = runReady(pr([["2026-11-10T09:00:00Z", CLEAN]]));
	equal(result.status, 0, result.stdout + result.stderr);
	deepStrictEqual(["mergeable", "review-head", "review-clean", "ci"].map((name) => gate(result.stdout, name)), ["ok", "ok", "ok", "ok"]);
	equal(result.stdout.trim().split("\n").at(-1), "READY");
});

await check("review of an older commit blocks even when an earlier one matched", () => {
	const stale = "Multi-source auto-review of 2e80d336b (frozen three-dot diff `00913b76c...2e80d336b`): no critical issue.";
	const result = runReady(pr([["2026-11-10T10:00:00Z", stale], ["2026-11-10T09:00:00Z", CLEAN]]));
	equal(result.status, 1);
	equal(gate(result.stdout, "review-head"), "FAIL");
	match(result.stdout, /2e80d336b/);
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: review-head");
});

await check("critical review on head blocks on review-clean", () => {
	const critical = `## Multi-source auto-review: PR #1 @ ${HEAD.slice(0, 7)}\n\n### CRITICAL (1, posted inline)\n| # | x |`;
	const result = runReady(pr([["2026-11-10T09:00:00Z", critical]]));
	equal(result.status, 1);
	equal(gate(result.stdout, "review-head"), "ok");
	equal(gate(result.stdout, "review-clean"), "FAIL");
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: review-clean");
});

// The real TRACE#1614 pair (2026-12-01): the CLEAN summary named the head sha, and 86 seconds later the same
// reviewer posted a correction that omits the marker phrase entirely. pr-ready filtered comments by the
// marker alone and kept the stale CLEAN summary; the correction must win instead.
const CLEAN_1614 = `Multi-source auto-review: no critical issues found (Primary + Voice 1 + Voice 2) @ ${HEAD.slice(0, 9)}.`;
const CORRECTION_1614 =
	"**Correction: this comment replaces my earlier summary (issuecomment-7483758522).** " +
	"Re-ruling the FIFO finding on impact, under the rule that a rare trigger which holds a resource indefinitely still counts as CRITICAL, " +
	"gives **1 CRITICAL** finding. It is posted inline at backend/engai/routes.py:6987.\n\n" +
	"### CRITICAL\n| Severity | File | Finding |\n";

await check("a correction without the marker supersedes the clean summary that carried the head sha (TRACE#1614)", () => {
	const result = runReady(pr([["2026-12-01T00:00:00Z", CLEAN_1614], ["2026-12-01T00:01:26Z", CORRECTION_1614]]));
	equal(result.status, 1);
	equal(gate(result.stdout, "review-head"), "FAIL");
	equal(gate(result.stdout, "review-clean"), "FAIL");
	match(result.stdout, /verdict=critical/, result.stdout);
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: review-head");
});

await check("a correction to clean that names the head clears an earlier critical auto-review", () => {
	const criticalOnHead = `Multi-source auto-review @ ${HEAD.slice(0, 9)}: 1 finding, see below.\n\n### CRITICAL\n- adopt.py:662\n`;
	const correctionClean =
		"**Correction: this comment replaces my earlier summary (issuecomment-7483758522).** " +
		`Re-ruling the finding on impact: the lock is always released, so there are no critical issues at \`${HEAD.slice(0, 9)}\` (head).`;
	const result = runReady(pr([["2026-12-01T00:00:00Z", criticalOnHead], ["2026-12-01T00:01:26Z", correctionClean]]));
	equal(result.status, 0, result.stdout + result.stderr);
	equal(gate(result.stdout, "review-head"), "ok");
	equal(gate(result.stdout, "review-clean"), "ok");
	equal(result.stdout.trim().split("\n").at(-1), "READY");
});

await check("a correction to clean without any sha still fails review-head loudly, not review-clean", () => {
	const criticalOnHead = `Multi-source auto-review @ ${HEAD.slice(0, 9)}: 1 finding, see below.\n\n### CRITICAL\n- adopt.py:662\n`;
	const correctionCleanNoSha =
		"**Correction: this comment replaces my earlier summary (issuecomment-7483758522).** " +
		"Re-ruling the finding on impact: the lock is always released, so there are no critical issues.";
	const result = runReady(pr([["2026-12-01T00:00:00Z", criticalOnHead], ["2026-12-01T00:01:26Z", correctionCleanNoSha]]));
	equal(result.status, 1);
	equal(gate(result.stdout, "review-head"), "FAIL");
	match(result.stdout, /names no commit/, result.stdout);
	equal(gate(result.stdout, "review-clean"), "ok");
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: review-head");
});

await check("a bare 'Correction: **1 CRITICAL**' supersedes the clean summary that carried the head sha", () => {
	const correction = "Correction: **1 CRITICAL** finding, posted inline at backend/engai/routes.py:6987.";
	const result = runReady(pr([["2026-12-01T00:00:00Z", CLEAN_1614], ["2026-12-01T00:01:26Z", correction]]));
	equal(result.status, 1);
	equal(gate(result.stdout, "review-clean"), "FAIL");
	match(result.stdout, /verdict=critical/, result.stdout);
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: review-head");
});

await check("a 'replaces my earlier summary' comment without the word correction supersedes the clean summary", () => {
	const correction = "This replaces my earlier summary (issuecomment-7483758522).\n\n### CRITICAL\n- backend/engai/routes.py:6987\n";
	const result = runReady(pr([["2026-12-01T00:00:00Z", CLEAN_1614], ["2026-12-01T00:01:26Z", correction]]));
	equal(result.status, 1);
	equal(gate(result.stdout, "review-clean"), "FAIL");
	match(result.stdout, /verdict=critical/, result.stdout);
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: review-head");
});

await check("superseding phrasing with no prior auto-review does not invent a review", () => {
	const stray = "Correction: **1 CRITICAL** finding in the design doc, unrelated to any review.";
	const result = runReady(pr([["2026-12-01T00:00:00Z", stray]]));
	equal(result.status, 1);
	equal(gate(result.stdout, "review-head"), "pending");
	equal(gate(result.stdout, "review-clean"), "pending");
	match(result.stdout, /no auto-review yet/, result.stdout);
});

await check("a later discussion comment mentioning critical does not break a clean auto-review", () => {
	const chatter = "The retry path could be critical under load, can you double-check that branch?";
	const result = runReady(pr([["2026-11-10T09:00:00Z", CLEAN], ["2026-11-10T10:00:00Z", chatter]]));
	equal(result.status, 0, result.stdout + result.stderr);
	equal(result.stdout.trim().split("\n").at(-1), "READY");
});

await check("a correction of a normal note does not supersede a clean auto-review", () => {
	const note = "Small correction to my earlier note: I meant routes.py, not api.py.";
	const result = runReady(pr([["2026-11-10T09:00:00Z", CLEAN], ["2026-11-10T10:00:00Z", note]]));
	equal(result.status, 0, result.stdout + result.stderr);
	equal(result.stdout.trim().split("\n").at(-1), "READY");
});

await check("a formal review's commit.oid proves the head when the body names no sha", () => {
	const body = "Multi-source auto-review: no critical issues found (Primary + Voice 1 + Voice 2).";
	const fixture = { ...pr([]), reviews: [{ submittedAt: "2026-11-10T09:00:00Z", body, commit: { oid: HEAD } }] };
	const result = runReady(fixture);
	equal(gate(result.stdout, "review-head"), "ok", result.stdout);
	equal(result.stdout.trim().split("\n").at(-1), "READY");
});

await check("a merge-base(...)...sha range names the reviewed commit", () => {
	const body = `Multi-source auto-review: no critical issues found. Reviewed frozen range merge-base(origin/main)...${HEAD.slice(0, 9)}.`;
	equal(gate(runReady(pr([["2026-11-10T09:00:00Z", body]])).stdout, "review-head"), "ok");
});

await check("a body naming an older frozen sha beats a commit.oid stamped with the newer head", () => {
	const body = "Multi-source auto-review: no critical issues found. Reviewed frozen range 00913b76c...abcdef012.";
	const fixture = { ...pr([]), reviews: [{ submittedAt: "2026-11-10T09:00:00Z", body, commit: { oid: HEAD } }] };
	const result = runReady(fixture);
	equal(gate(result.stdout, "review-head"), "FAIL", result.stdout);
});

// The first lines of real TRACE auto-review comments (gh pr view 938/937/936 --json comments, 2026-11-18): the sha is
// named with backticks, full or short. #938 printed "review-head FAIL ... names no commit" before.
const TRACE_REVIEWS = [
	["#938 Reviewed commit: full sha", "ef3daca516d79f8e51ebd3eb77daaa8c639f04fb", "2026-11-18T07:04:35Z",
		"Multi-source auto-review: no critical issues found (Primary + Voice 1 + Voice 2 + design-conformance). Approval could not be submitted because the review identity is the PR author.\n\nReviewed commit: `ef3daca516d79f8e51ebd3eb77daaa8c639f04fb` (`origin/main...ef3daca`, 37 files, +1335/−245). This covers all three commits, including the `DOMAIN\\user` split that the previous auto-review did not see.\n"],
	["#937 @ short sha", "8fcd88a3c1d2e4f5a6b7c8d9e0f1a2b3c4d5e6f7", "2026-11-18T06:01:25Z",
		"## Multi-source auto-review — PR #937 @ `8fcd88a`\n\nFrozen diff: `c7206c1...8fcd88a` (merge-base three-dot): 17 files, +746/−168, matching the PR. Sources: Primary (structured), Voice 1, Voice 2 and the design-conformance agent. All four returned.\n"],
	["#936 frozen range end", "91834197a0b1c2d3e4f5a6b7c8d9e0f1a2b3c4d5", "2026-11-18T04:13:19Z",
		"## Multi-source auto-review summary (frozen `6c0ad156e..91834197a`, 10 files, +1056/−76)\n\nSources: Primary (structured) + Voice 1 (review-voice-1) + Voice 2 (review-voice-2) + design-conformance. **No CRITICAL findings survived the hit-rate/impact gate** — approving.\n"],
	["#1573 Auto-review @ leading header", "af481eda0123456789abcdef0123456789abcdef", "2026-12-01T00:04:00Z",
		"**Auto-review @ af481eda** (approval not possible: the review identity is the PR author).\n\nMulti-source auto-review: no critical issues found (Primary + Voice 1 + Voice 2).\n\n| Finding | Reason |\n| Commit 07815dfad defers landing | later |\n"],
	["#1580 on `<sha>` in the summary", "8db87e9c901234567890123456789012345678", "2026-12-02T00:04:00Z",
		"Multi-source auto-review (Primary + Voice 1 + Voice 2 + design-conformance) on `8db87e9c9`: **no CRITICAL findings**.\n\n| Finding | Reason |\n| Commit 07815dfad defers landing | later |\n"],
];
for (const [label, head, at, body] of TRACE_REVIEWS) {
	await check(`a real TRACE review names its commit in backticks (${label}): ok on that head, FAIL on another`, () => {
		const onHead = runReady({ ...pr([[at, body]]), headRefOid: head });
		equal(gate(onHead.stdout, "review-head"), "ok", onHead.stdout);
		const elsewhere = runReady(pr([[at, body]]));
		match(elsewhere.stdout, new RegExp(`review-head\\s+FAIL\\s+auto-review at ${at} @ ${head.slice(0, 7)}`), elsewhere.stdout);
	});
}

await check("a review that names no sha still fails review-head loudly", () => {
	const result = runReady(pr([["2026-11-10T09:00:00Z", "Multi-source auto-review: no critical issues found."]]));
	match(result.stdout, /review-head\s+FAIL\s+auto-review at 2026-11-10T09:00:00Z names no commit/, result.stdout);
});

await check("a review that names no sha still fails even when a body table mentions a commit", () => {
	const body = "Multi-source auto-review: no critical issues found.\n\n| Finding | Reason |\n| Commit 07815dfad defers landing | later |\n| deferred on `07815dfad` | later |\n";
	const result = runReady(pr([["2026-11-10T09:00:00Z", body]]));
	match(result.stdout, /review-head\s+FAIL\s+auto-review at 2026-11-10T09:00:00Z names no commit/, result.stdout);
});

// Body shapes of real TRACE auto-reviews (#849 @ 2e80d336b, #833 @ 4d6a8d9, #859, #842), on this fixture's head.
const NO_NEW = `Multi-source auto-review of ${HEAD.slice(0, 9)} (frozen three-dot diff \`00913b76c...${HEAD.slice(0, 9)}\`).\n\n` +
	"Since f572cd7f1, the only change is `captain-pi/src/pg-storage.ts:216`.\n\n" +
	"**No new CRITICAL issues.** All four sources checked that `max: 1` cannot deadlock:\n" +
	"- `close()` drains admitted operations before calling `pool.end()`.\n";
const STILL_OPEN_849 = NO_NEW + "\n**Still open, already posted inline, not re-posted, and not declined by the author:**\n" +
	"- `dispatch.py:104`\n- `app.py:2418`\n\nNot approving while these remain open.\n";
const PRIOR_PRESENT_833 = NO_NEW + "\n**6 prior CRITICALs are still present.** Each has a reply on its existing thread: " +
	"adopt.py:300, reproduce.py:3746.\n";

const verdictCases = [
	{ id: "no-new", body: NO_NEW, want: "clean" },
	{ id: "849-still-open", body: STILL_OPEN_849, want: "critical" },
	{ id: "833-prior-present", body: PRIOR_PRESENT_833, want: "critical" },
	{ id: "new-criticals", body: NO_NEW + "\n**2 new CRITICALs, posted inline:**\n- adopt.py:662\n", want: "critical" },
	{ id: "critical-still-open", body: NO_NEW + "\n**CRITICAL (1, still open):** `activities.py:1395`.\n", want: "critical" },
	{ id: "candidate-downgraded", body: NO_NEW + "\n### CRITICAL candidate downgraded after checking\n| Finding | Voice 2 (CRITICAL 10) |\n", want: "clean" },
	{ id: "raised-as-downgraded", body: NO_NEW + "\n### Raised as CRITICAL, downgraded after checking\n- x\n", want: "clean" },
	{ id: "critical-heading", body: NO_NEW + "\n### CRITICAL\nNone. Voice 2 marked six items CRITICAL.\n", want: "critical" },
	{ id: "earlier-still-fixed", body: NO_NEW + "\nAll earlier criticals (`_do_resync` race) are still fixed at this head.\n", want: "clean" },
	{ id: "no-remaining", body: NO_NEW + "\nNo remaining critical issues.\n", want: "clean" },
	{ id: "none-remain-open", body: NO_NEW + "\nNo critical issues remain open.\n", want: "clean" },
	{ id: "no-new-then-prior-present", body: NO_NEW + "\nNo new criticals; 6 prior CRITICALs are still present.\n", want: "critical" },
	{ id: "no-new-but-remain-open", body: NO_NEW + "\nNo new critical issue, but the earlier critical threads remain open.\n", want: "critical" },
	{ id: "silent", body: "Multi-source auto-review @ abc1234: two findings, see inline.", want: "critical" },
];
for (const { id, body, want } of verdictCases) {
	await check(`verdict rule: ${id}`, () => equal(verdict(body), `verdict=${want}`));
}

await check("no new critical on head is ready but old criticals still open are not", () => {
	equal(runReady(pr([["2026-11-10T09:00:00Z", NO_NEW]])).stdout.trim().split("\n").at(-1), "READY");
	const result = runReady(pr([["2026-11-10T09:00:00Z", STILL_OPEN_849]]));
	equal(result.status, 1);
	equal(gate(result.stdout, "review-head"), "ok");
	equal(gate(result.stdout, "review-clean"), "FAIL");
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: review-clean");
});

await check("running check leaves CI pending", () => {
	const running = [...GREEN, { __typename: "CheckRun", name: "Repository contracts", status: "IN_PROGRESS", conclusion: "" }];
	const result = runReady(pr([["2026-11-10T09:00:00Z", CLEAN]], running));
	equal(result.status, 1);
	equal(gate(result.stdout, "ci"), "pending");
	match(result.stdout, /Repository contracts IN_PROGRESS/);
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: ci");
});

const failedChecks = [
	{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" },
	{ __typename: "StatusContext", context: "ci/legacy", state: "ERROR" },
];
for (const checkFixture of failedChecks) {
	await check(`failed ${checkFixture.__typename} check fails CI while others still run`, () => {
		const running = { __typename: "CheckRun", name: "slow", status: "QUEUED", conclusion: "" };
		const result = runReady(pr([["2026-11-10T09:00:00Z", CLEAN]], [...GREEN, running, checkFixture]));
		equal(result.status, 1);
		equal(gate(result.stdout, "ci"), "FAIL");
	});
}

await check("conflicting PR is not ready", () => {
	const result = runReady(pr([["2026-11-10T09:00:00Z", CLEAN]], GREEN, "CONFLICTING"));
	equal(result.status, 1);
	equal(gate(result.stdout, "mergeable"), "FAIL");
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: mergeable");
});

await check("conflicting PR with no review or checks reports mergeable first", () => {
	const result = runReady(pr([], [], "CONFLICTING"));
	equal(result.status, 1, result.stdout);
	equal(gate(result.stdout, "mergeable"), "FAIL");
	const lines = result.stdout.trim().split("\n");
	const mergeableAt = lines.findIndex((line) => line.startsWith("mergeable "));
	ok(mergeableAt >= 0 && mergeableAt < lines.findIndex((line) => line.startsWith("review-head ")), result.stdout);
	ok(mergeableAt < lines.findIndex((line) => line.startsWith("ci ")), result.stdout);
	equal(lines.at(-1), "NOT READY: mergeable");
});

await check("head without any check fails CI", () => {
	const result = runReady(pr([["2026-11-10T09:00:00Z", CLEAN]], []));
	equal(result.status, 1);
	ok(result.stdout.split("\n").includes("ci            FAIL     no checks on head"));
	equal(result.stdout.trim().split("\n").at(-1), "NOT READY: ci");
});

await check("native GitHub stack passes when every open lower PR through target is clean", () => {
	const gql = stackMeta({
		number: 102,
		baseRefName: "feat/layer1",
		stackEntry: { position: 2 },
		stack: {
			number: 32,
			baseRefName: "main",
			entries: {
				nodes: [
					{ position: 0, pullRequest: { number: 99, state: "MERGED" } },
					{ position: 1, pullRequest: { number: 101, state: "OPEN" } },
					{ position: 2, pullRequest: { number: 102, state: "OPEN" } },
					{ position: 3, pullRequest: { number: 103, state: "OPEN" } },
				],
			},
		},
	});
	const r = runReady(pr([]), {
		pr: 102,
		graphql: gql,
		prs: { 101: pr([["2026-11-18T10:00:00Z", CLEAN]]), 102: pr([["2026-11-18T10:01:00Z", CLEAN]]) },
	});
	equal(r.status, 0, r.stdout + r.stderr);
	match(r.stdout, /native stack #32 \(#101 -> #102\) targeting main/);
	match(r.stdout, /^READY$/m);
});

await check("native GitHub stack fails when a lower PR has a critical review even if target PR is clean", () => {
	const gql = stackMeta({
		number: 102,
		baseRefName: "feat/layer1",
		stackEntry: { position: 2 },
		stack: {
			number: 32,
			baseRefName: "main",
			entries: {
				nodes: [
					{ position: 1, pullRequest: { number: 101, state: "OPEN" } },
					{ position: 2, pullRequest: { number: 102, state: "OPEN" } },
				],
			},
		},
	});
	const crit = `Multi-source auto-review @ ${HEAD.slice(0, 8)}: 1 critical issue found.`;
	const r = runReady(pr([]), {
		pr: 102,
		graphql: gql,
		prs: { 101: pr([["2026-11-18T10:00:00Z", crit]]), 102: pr([["2026-11-18T10:01:00Z", CLEAN]]) },
	});
	equal(r.status, 1, r.stdout);
	match(r.stdout, /^NOT READY: \[#101\]:review-clean$/m);
});

await check("unregistered PR targeting a non-default branch fails stack-base", () => {
	const gql = stackMeta({ number: 102, baseRefName: "feat/layer1", stackEntry: null, stack: null });
	const r = runReady(pr([["2026-11-18T10:00:00Z", CLEAN]]), { pr: 102, graphql: gql });
	equal(r.status, 1, r.stdout);
	equal(gate(r.stdout, "stack-base"), "FAIL");
	match(r.stdout, /^NOT READY: stack-base$/m);
});

await check("native GitHub stack with a closed lower PR fails stack-base", () => {
	const gql = stackMeta({
		number: 102,
		baseRefName: "feat/layer1",
		stackEntry: { position: 2 },
		stack: {
			number: 32,
			baseRefName: "main",
			entries: {
				nodes: [
					{ position: 1, pullRequest: { number: 101, state: "CLOSED" } },
					{ position: 2, pullRequest: { number: 102, state: "OPEN" } },
				],
			},
		},
	});
	const r = runReady(pr([["2026-11-18T10:00:00Z", CLEAN]]), { pr: 102, graphql: gql });
	equal(r.status, 1, r.stdout);
	equal(gate(r.stdout, "stack-base"), "FAIL");
	match(r.stdout, /^NOT READY: stack-base$/m);
});

for (const state of ["CLOSED", "MERGED"]) {
	await check(`${state} PR fails stack-base without viewing the PR or other gates`, () => {
		const r = runReady(pr([["2026-11-18T10:00:00Z", CLEAN]]), {
			graphql: stackMeta({ state }),
			forbidPrView: true,
		});
		equal(r.status, 1, r.stdout + r.stderr);
		equal(gate(r.stdout, "stack-base"), "FAIL");
		match(r.stdout, new RegExp(`PR #1 state is ${state}`));
		match(r.stdout, /^NOT READY: stack-base$/m);
		ok(!/^review-head /m.test(r.stdout), r.stdout);
		ok(!/^review-clean /m.test(r.stdout), r.stdout);
		ok(!/^ci /m.test(r.stdout), r.stdout);
		ok(!/^mergeable /m.test(r.stdout), r.stdout);
		equal(r.stderr.includes("unexpected gh pr view"), false, r.stderr);
	});
}

await check("watch-prs records one matching review through the inbox launcher", () => {
	const fixture = [{
		number: 17,
		title: "Example review",
		url: "https://github.com/o/r/pull/17",
		state: "OPEN",
		mergedAt: null,
		reviews: [{
			id: 456,
			submittedAt: new Date().toISOString(),
			body: "Looks good",
			state: "APPROVED",
			author: { login: "reviewer" },
		}],
		comments: [],
		statusCheckRollup: [],
	}];
	withFakeGh(fixture, (dir, env) => {
		const inboxDir = join(dir, "inbox");
		mkdirSync(join(inboxDir, "cursors"), { recursive: true });
		writeFileSync(join(inboxDir, "rules.yaml"), "github:\n  o/r:\n    - when: { event: review }\n      tag: pr-review\n      action: notify\n");
		writeFileSync(join(inboxDir, "cursors", "github-prs.since"), "2000-01-01T00:00:00Z\n");
		const result = run(watchScript, [], { env: { ...env, WAYNE_INBOX_DIR: inboxDir } });
		equal(result.status, 0, result.stdout + result.stderr);
		const store = openStore(inboxDir, "alfred", join(dir, "bots"));
		const rows = live(store);
		equal(rows.length, 1, result.stdout + result.stderr);
		const row = rows[0];
		equal(row.key, "github:o/r#17:review:456");
		equal(row.tag, "pr-review");
		equal(row.action, "notify");
		const cursor = readCursor(store);
		equal(cursor.version, 1);
		ok(typeof cursor.prs["o/r"] === "string" && cursor.prs["o/r"].length > 0, JSON.stringify(cursor));
		equal(getCursor(store, "github-prs-seed"), "2000-01-01T00:00:00Z");
		equal(readFileSync(join(inboxDir, "cursors", "github-prs.since"), "utf8"), `${tombstoneLine("github-prs.since")}\n`);
		equal(readFileSync(join(inboxDir, "cursors", "github-prs.since.migrated"), "utf8"), "2000-01-01T00:00:00Z\n");
	});
});
await check("watch-prs records a marker-less correction that supersedes an auto-review (TRACE#1614)", () => {
	const fixture = [{
		number: 1614,
		title: "TRACE 1614",
		url: "https://github.com/o/r/pull/1614",
		state: "OPEN",
		mergedAt: null,
		reviews: [],
		comments: [
			{
				id: 7483758522, createdAt: "2026-12-01T00:00:00Z",
				body: "Multi-source auto-review: no critical issues found (Primary + Voice 1 + Voice 2) @ eedd7e572.",
				author: { login: "reviewer" }, url: "https://github.com/o/r/pull/1614#issuecomment-7483758522",
			},
			{
				id: 7483795240, createdAt: "2026-12-01T00:01:26Z",
				body: "**Correction: this comment replaces my earlier summary (issuecomment-7483758522).** " +
					"Re-ruling the FIFO finding on impact gives **1 CRITICAL** finding.\n\n### CRITICAL\n| Severity | File |\n",
				author: { login: "reviewer" }, url: "https://github.com/o/r/pull/1614#issuecomment-7483795240",
			},
			{
				id: 90, createdAt: "2026-12-01T00:02:00Z",
				body: "Correction: **1 CRITICAL** finding, posted inline.",
				author: { login: "reviewer" }, url: "https://github.com/o/r/pull/1614#issuecomment-90",
			},
			{
				id: 91, createdAt: "2026-12-01T00:03:00Z",
				body: "This replaces my earlier summary (issuecomment-7483758522).\n\n### CRITICAL\n- routes.py:6987",
				author: { login: "reviewer" }, url: "https://github.com/o/r/pull/1614#issuecomment-91",
			},
			{
				id: 92, createdAt: "2026-12-01T00:04:00Z",
				body: "The retry path could be critical under load, can you double-check?",
				author: { login: "someone" }, url: "https://github.com/o/r/pull/1614#issuecomment-92",
			},
			{
				id: 93, createdAt: "2026-12-01T00:05:00Z",
				body: "Small correction to my earlier note: I meant routes.py, not api.py.",
				author: { login: "reviewer" }, url: "https://github.com/o/r/pull/1614#issuecomment-93",
			},
		],
		statusCheckRollup: [],
	}];
	withFakeGh(fixture, (dir, env) => {
		const inboxDir = join(dir, "inbox");
		mkdirSync(join(inboxDir, "cursors"), { recursive: true });
		writeFileSync(join(inboxDir, "rules.yaml"), "github:\n  o/r:\n    - when: { event: review }\n      tag: pr-review\n      action: notify\n");
		writeFileSync(join(inboxDir, "cursors", "github-prs.since"), "2026-12-01T00:00:30Z\n");
		const result = run(watchScript, [], { env: { ...env, WAYNE_INBOX_DIR: inboxDir } });
		equal(result.status, 0, result.stdout + result.stderr);
		const recorded = live(openStore(inboxDir, "alfred", join(dir, "bots")));
		deepStrictEqual(recorded.map((row) => row.key).sort(), [
			"github:o/r#1614:comment:7483795240",
			"github:o/r#1614:comment:90",
			"github:o/r#1614:comment:91",
		].sort(), result.stdout + result.stderr);
		const correction = recorded.find((row) => row.key.endsWith(":comment:7483795240"));
		ok(correction.note.includes("verdict=critical"), correction.note);
	});
});

await check("watch-prs skips check runs and merges from before the cursor", () => {
	const since = "2026-11-20T00:00:00Z";
	const check = (name, completedAt) => ({
		__typename: "CheckRun", name, status: "COMPLETED", conclusion: "SUCCESS", detailsUrl: null,
		...(completedAt === undefined ? {} : { completedAt }),
	});
	const fixture = [
		{ // old merge and old check run: before the cursor, must not be re-emitted every run
			number: 18, title: "Old history", url: "https://github.com/o/r/pull/18", state: "MERGED",
			mergedAt: "2026-11-19T00:00:00Z", reviews: [], comments: [],
			statusCheckRollup: [check("old-check", "2026-11-19T12:00:00Z"), check("edge-check", since),
				check("new-check", "2026-11-21T00:00:00Z"), check("undated-check")],
		},
		{ // recent merge: at or after the cursor, must be emitted
			number: 19, title: "Fresh merge", url: "https://github.com/o/r/pull/19", state: "MERGED",
			mergedAt: "2026-11-21T06:00:00Z", reviews: [], comments: [], statusCheckRollup: [],
		},
	];
	withFakeGh(fixture, (dir, env) => {
		const inboxDir = join(dir, "inbox");
		mkdirSync(join(inboxDir, "cursors"), { recursive: true });
		writeFileSync(join(inboxDir, "rules.yaml"),
			"github:\n  o/r:\n" +
			"    - when: { event: check }\n      tag: pr-check\n      action: notify\n" +
			"    - when: { event: merged }\n      tag: pr-merged\n      action: notify\n");
		writeFileSync(join(inboxDir, "cursors", "github-prs.since"), `${since}\n`);
		const result = run(watchScript, [], { env: { ...env, WAYNE_INBOX_DIR: inboxDir } });
		equal(result.status, 0, result.stdout + result.stderr);
		const keys = live(openStore(inboxDir, "alfred", join(dir, "bots"))).map((row) => row.key).sort();
		deepStrictEqual(keys, [
			"github:o/r#18:check:edge-check",
			"github:o/r#18:check:new-check",
			"github:o/r#18:check:undated-check",
			"github:o/r#19:merged",
		].sort(), result.stdout + result.stderr);
	});
});

await check("pr-ready.sh with one argument exits 2 printing usage", () => {
	const r = spawnSync(readyScript, ["o/r"], { encoding: "utf8" });
	equal(r.status, 2);
	match(r.stderr, /usage: pr-ready\.sh <owner\/repo> <pr>/);
});

await check("watch-prs flags a PR that turns CONFLICTING once per head sha", () => {
	const OLD = "1111111111111111111111111111111111111111";
	const NEW = "2222222222222222222222222222222222222222";
	const open = (number, mergeable, headRefOid = OLD) => ({
		number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, state: "OPEN", mergedAt: null,
		mergeable, headRefOid, reviews: [], comments: [], statusCheckRollup: GREEN,
	});
	withFakeGh([open(21, "MERGEABLE")], (dir, env) => {
		const inboxDir = join(dir, "inbox");
		mkdirSync(join(inboxDir, "cursors"), { recursive: true });
		writeFileSync(join(inboxDir, "rules.yaml"),
			"github:\n  o/r:\n    - when: { event: conflict }\n      tag: pr-conflict\n      action: do\n      owner: coordinator\n" +
			"    - action: ignore\n");
		writeFileSync(join(inboxDir, "cursors", "github-prs.since"), "2000-01-01T00:00:00Z\n");
		const tick = (fixture) => {
			writeFileSync(join(dir, "gh.json"), JSON.stringify(fixture));
			const result = run(watchScript, [], { env: { ...env, WAYNE_INBOX_DIR: inboxDir } });
			equal(result.status, 0, result.stdout + result.stderr);
		};
		const conflictRows = () => live(openStore(inboxDir, "alfred", join(dir, "bots"))).filter((row) => row.key.includes(":conflict:"));

		tick([open(21, "MERGEABLE")]); // green and mergeable: no conflict row
		deepStrictEqual(conflictRows(), []);

		tick([open(21, "CONFLICTING")]); // main moved: the same head turns CONFLICTING
		const [row] = conflictRows();
		equal(row.key, `github:o/r#21:conflict:${OLD}`);
		equal(row.tag, "pr-conflict");
		equal(row.action, "do");
		equal(row.owner, "coordinator");

		tick([open(21, "CONFLICTING")]); // next 5-minute tick, same head: deduped
		equal(conflictRows().length, 1);

		tick([open(21, "CONFLICTING", NEW)]); // author pushed; still conflicting on a new head: a new row
		deepStrictEqual(conflictRows().map((row) => row.key), [
			`github:o/r#21:conflict:${OLD}`,
			`github:o/r#21:conflict:${NEW}`,
		]);
	});
});

await check("watch-prs emits no conflict for MERGEABLE or UNKNOWN PRs", () => {
	const open = (number, mergeable) => ({
		number, title: `PR ${number}`, url: `https://github.com/o/r/pull/${number}`, state: "OPEN", mergedAt: null,
		mergeable, headRefOid: HEAD, reviews: [], comments: [], statusCheckRollup: GREEN,
	});
	withFakeGh([open(31, "MERGEABLE"), open(32, "UNKNOWN")], (dir, env) => {
		const inboxDir = join(dir, "inbox");
		mkdirSync(join(inboxDir, "cursors"), { recursive: true });
		writeFileSync(join(inboxDir, "rules.yaml"),
			"github:\n  o/r:\n    - when: { event: conflict }\n      tag: pr-conflict\n      action: do\n      owner: coordinator\n" +
			"    - action: ignore\n");
		writeFileSync(join(inboxDir, "cursors", "github-prs.since"), "2000-01-01T00:00:00Z\n");
		const result = run(watchScript, [], { env: { ...env, WAYNE_INBOX_DIR: inboxDir } });
		equal(result.status, 0, result.stdout + result.stderr);
		const keys = live(openStore(inboxDir, "alfred", join(dir, "bots"))).map((row) => row.key).filter((key) => key.includes(":conflict:"));
		deepStrictEqual(keys, [], result.stdout + result.stderr);
	});
});

await check("U22: template github-prs job executes wb inbox github poll with fake gh first on PATH and setup requires only gh", async () => {
	const fixture = [{
		number: 42,
		title: "Template job review",
		url: "https://github.com/o/r/pull/42",
		state: "OPEN",
		mergedAt: null,
		reviews: [{
			id: 901,
			submittedAt: new Date().toISOString(),
			body: "Looks good",
			state: "APPROVED",
			author: { login: "reviewer" },
		}],
		comments: [],
		statusCheckRollup: [],
	}];
	await withFakeGhAsync(fixture, async (dir, env) => {
		const inboxDir = join(dir, "inbox");
		mkdirSync(join(inboxDir, "cursors"), { recursive: true });
		writeFileSync(join(inboxDir, "rules.yaml"), "github:\n  o/r:\n    - when: { event: review }\n      tag: pr-review\n      action: notify\n");
		writeFileSync(join(inboxDir, "cursors", "github-prs.since"), "2000-01-01T00:00:00Z\n");

		const tpl = YAML.parse(readFileSync(TEMPLATE, "utf8"), { version: "1.1" });
		const ghJob = tpl.schedule.find((j) => j.name === "github-prs");
		deepStrictEqual(ghJob.action, { kind: "shell", argv: ["wb", "inbox", "github", "poll"] });

		const dueAt = "2026-11-10 12:00";
		const store = openStore(inboxDir, "alfred", join(dir, "bots"));
		const enabledJob = { ...ghJob, enabled: true };
		writeJobs(store, [jobDefinition(enabledJob)]);
		patchRunState(store, enabledJob.name, () => ({ fires: 0, next_fire: dueAt }));

		const onlyNodeDir = join(dir, "only-node");
		const ghOnlyDir = join(dir, "gh-only");
		mkdirSync(onlyNodeDir);
		mkdirSync(ghOnlyDir);
		symlinkSync(process.execPath, join(onlyNodeDir, "node"));
		symlinkSync(process.execPath, join(ghOnlyDir, "node"));
		// The wb launcher is a bash script, so both dirs carry bash; only gh differs.
		const bash = spawnSync("bash", ["-c", "command -v bash"], { encoding: "utf8" }).stdout.trim();
		symlinkSync(bash, join(onlyNodeDir, "bash"));
		symlinkSync(bash, join(ghOnlyDir, "bash"));
		symlinkSync(join(dir, "gh"), join(ghOnlyDir, "gh"));

		const savedPath = process.env.PATH;
		const savedGhFixture = process.env.GH_FIXTURE;
		const savedGhGql = process.env.GH_GRAPHQL_FIXTURE;
		// The job child spawns with the parent's env: point it at this fixture's bots root so it resolves the inbox's owner.
		const savedBotsDir = process.env.WAYNE_BOTS_DIR;
		try {
			process.env.WAYNE_BOTS_DIR = join(dir, "bots");
			process.env.PATH = ghOnlyDir;
			deepStrictEqual(missingTools(store, [enabledJob]), []);
			process.env.PATH = onlyNodeDir;
			deepStrictEqual(missingTools(store, [enabledJob]), ["github-prs: gh is not on PATH"]);

			process.env.PATH = env.PATH;
			process.env.GH_FIXTURE = env.GH_FIXTURE;
			process.env.GH_GRAPHQL_FIXTURE = env.GH_GRAPHQL_FIXTURE;
			const out = await runDue(store, { session: false }, parseStamp(dueAt));
			ok(out[0]?.startsWith("ok github-prs "), out.join("\n"));
		} finally {
			process.env.PATH = savedPath;
			if (savedGhFixture === undefined) delete process.env.GH_FIXTURE;
			else process.env.GH_FIXTURE = savedGhFixture;
			if (savedGhGql === undefined) delete process.env.GH_GRAPHQL_FIXTURE;
			else process.env.GH_GRAPHQL_FIXTURE = savedGhGql;
			if (savedBotsDir === undefined) delete process.env.WAYNE_BOTS_DIR;
			else process.env.WAYNE_BOTS_DIR = savedBotsDir;
		}

		const recorded = live(openStore(inboxDir, "alfred", join(dir, "bots")));
		equal(recorded.length, 1);
		equal(recorded[0].key, "github:o/r#42:review:901");
		equal(recorded[0].tag, "pr-review");
		equal(recorded[0].action, "notify");
	});
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
