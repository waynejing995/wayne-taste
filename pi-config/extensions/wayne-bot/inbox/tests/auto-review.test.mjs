import { deepStrictEqual, match, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "../../tests/host.mjs";

const { AUTO, isAutoReview, isCorrection, latestAutoReview, parseAutoReview } = await createJiti(import.meta.url, {
	interopDefault: true,
}).import("../cli/github/auto-review.ts");

const root = dirname(fileURLToPath(import.meta.url));
const inboxBin = join(root, "../../bin/inbox");
const prefix = "Multi-source auto-review @ abcdef0: No new CRITICAL issues.\n\n";
const cases = [
	["downgraded table still open", "### CRITICAL candidates downgraded\n\n| Finding | Reason |\n| file.txt | still open, but not critical |\n", "clean"],
	["none and downgraded table still present", "### CRITICAL\n\nNone.\n\n### CRITICAL candidates downgraded\n\n| Finding | Reason |\n| file.txt | Still present, but not critical |\n", "clean"],
	["none alone", "### CRITICAL\n\nNone.\n\n### INFORMATIONAL\n\nOther notes.\n", "clean"],
	["none without period and CRLF", "### CRITICAL\r\n\r\nNone\r\n\r\n### INFORMATIONAL\r\n\r\nOther notes.\r\n", "clean"],
	["explicit none without summary phrase", "### CRITICAL\n\nNone.\n\n### INFORMATIONAL\n\nNotes.\n", "clean", "Multi-source auto-review @ abcdef0\n\n"],
	["empty section alone is not enough", "### CRITICAL\n\n\n### INFORMATIONAL\n\nNotes.\n", "critical", "Multi-source auto-review @ abcdef0\n\n"],
	["explicit none plus another finding", "### CRITICAL\n\nNone.\n\n### CRITICAL\n\n- A finding.\n", "critical", "Multi-source auto-review @ abcdef0\n\n"],
	["informational table", "### INFORMATIONAL\n\n| Finding | Reason |\n| file.txt | still open |\n", "clean"],
	["real critical section", "### CRITICAL\n\n- A critical finding in file.txt.\n\n### INFORMATIONAL\n\nNotes.\n", "critical"],
	["real critical after none", "### CRITICAL\n\nNone.\n\n### CRITICAL\n\n- A finding.\n", "critical"],
	["none with extra text", "### CRITICAL\n\nNone. A finding remains.\n", "critical"],
	["none followed by a finding", "### CRITICAL\n\nNone.\n\n- A finding.\n", "critical"],
	["summary persistence", "Prior CRITICALs are still present.\n\n### INFORMATIONAL\n\nNotes.\n", "critical"],
	["persistence after informational section", "### INFORMATIONAL\n\nNotes.\n\n### Summary\n\nThe findings remain open.\n", "critical"],
	["nested subsection stays informational", "### INFORMATIONAL\n\n#### Details\n\nThe item is still open.\n", "clean"],
	[
		"leading Auto-review @ sha before Multi-source",
		"| Finding | Reason |\n| Commit 07815dfad defers landing | later |\n",
		"clean",
		"**Auto-review @ af481eda** (approval not possible: the review identity is the PR author).\n\nMulti-source auto-review: no critical issues found (Primary + Voice 1 + Voice 2).\n\n",
		"af481eda",
	],
	[
		"no sha in header ignores body table commit",
		"| Finding | Reason |\n| Commit 07815dfad defers landing | later |\n",
		"clean",
		"Multi-source auto-review: no critical issues found.\n\n",
		"",
	],
	[
		"on `<sha>` in the summary",
		"| Finding | Reason |\n| Commit 07815dfad defers landing | later |\n",
		"clean",
		"Multi-source auto-review (Primary + Voice 1 + Voice 2 + design-conformance) on `8db87e9c9`: **no CRITICAL findings**.\n\n",
		"8db87e9c9",
	],
	[
		"on `<sha>` only in a body table yields no commit",
		"| Reason |\n| deferred on `07815dfad` |\n",
		"clean",
		"Multi-source auto-review: no critical issues found.\n\n",
		"",
	],
	[
		"a correction without the marker parses its verdict (TRACE#1614)",
		"Re-ruling the FIFO finding on impact, under the rule that a rare trigger which holds a resource indefinitely still counts as CRITICAL, gives **1 CRITICAL** finding. It is posted inline at backend/engai/routes.py:6987.\n\n### CRITICAL\n| Severity | File |\n",
		"critical",
		"**Correction: this comment replaces my earlier summary (issuecomment-7483758522).** ",
		"",
	],
	[
		"a correction to clean names its commit from the whole body",
		"The lock is always released, so there are no critical issues at `abcdef0` (head).\n",
		"clean",
		"**Correction: this comment replaces my earlier summary (issuecomment-111).** ",
		"abcdef0",
	],
	[
		"previous CRITICAL not fully fixed is critical",
		"The previous CRITICAL is not fully fixed.\n",
		"critical",
		"Multi-source auto-review @ abcdef0\n\n",
	],
	[
		"previous CRITICAL not yet been addressed is critical",
		"The previous CRITICAL has not yet been addressed.\n",
		"critical",
		"Multi-source auto-review @ abcdef0\n\n",
	],
	[
		"previous CRITICAL partially resolved is critical",
		"The previous CRITICAL is partly resolved.\n",
		"critical",
		"Multi-source auto-review @ abcdef0\n\n",
	],
];

let failed = 0;

function check(label, fn) {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (error) {
		failed++;
		console.error(`FAIL ${label}: ${error.stack ?? error.message}`);
	}
}

// U5: TS parseAutoReview matches every existing corpus case
for (const [label, body, expected, heading = prefix, commit = "abcdef0"] of cases) {
	check(`U5 TS ${label}`, () => {
		const want = commit ? { verdict: expected, commit } : { verdict: expected };
		deepStrictEqual(parseAutoReview(heading + body), want);
	});
}

// U6: six sanitized 2026-12-08 audit bodies
const auditCases = [
	{
		name: "U6 #1622 review: correction quoting a superseded 'no critical issues found' is critical",
		body:
			'Correction to the earlier auto-review: 1 CRITICAL finding (supersedes "no critical issues found").\n' +
			"- `src/worker.py:120`: a reserved slot whose exit cannot be confirmed is held with no retry or timeout, so the consumer can block forever.\n" +
			"Architecture Bar: check 9 finding: the reservation has no bounded re-check. Checks 4 and 5 found no violations.\n",
		expect: { verdict: "critical" },
		is_correction: true,
	},
	{
		name: "U6 #1630 comment: 'The CRITICAL from the previous round ... is resolved' is clean",
		body:
			"## Multi-source auto-review: PR #1630 @ `c266491`\n\n" +
			"Diff: `7a59a744c...c2664918b` (three-dot), 13 files, +250/−127. Sources: Primary, Voice 1, Voice 2 and design-conformance. All four returned output.\n\n" +
			"The CRITICAL from the previous round (the restore upgraded over rows a test keeps on purpose, so the migration refused) is resolved. The restore now rebuilds the schema instead of upgrading over what the test left.\n\n" +
			"### CRITICAL candidates downgraded\n\n" +
			"| Severity | File:line | Problem | Hit rate / impact | Source |\n" +
			"| --- | --- | --- | --- | --- |\n" +
			"| INFORMATIONAL | `tests/conftest.py:231` | The restore always connects to one database URL. | About 0%. This is the same item as last round, raised again. | Voice 2 |\n\n" +
			"### Informational\n\n" +
			"| Severity | File:line | Problem | Hit rate / impact | Source |\n" +
			"| --- | --- | --- | --- | --- |\n" +
			"| INFORMATIONAL | `tests/conftest.py:230` | `report.skipped` is also true for an xfailed test. | rare | Voice 1 |\n",
		expect: { verdict: "clean", commit: "c266491" },
	},
	{
		name: "U6 #1640 comment: '(previous CRITICAL): fixed.' is clean",
		body:
			"## Multi-source auto-review: PR #1640 @ `9d052588`\n\n" +
			"Frozen diff: `f16fe20b..9d052588`, a three-dot diff against `feat/base-branch`. It has 15 files, +2275/−141, matching the PR. Four sources ran: Primary, Voice 1, Voice 2 and the design-conformance agent. Voice 2 returned NO FINDINGS.\n\n" +
			"Re-check of the previous round's fixes:\n" +
			"- **writer.py:221 TL authority (previous CRITICAL): fixed.** `push_docs` now refuses a non-TL push before review. The other writers cannot reach the file through this route:\n" +
			"  - `propose_push` is reached only after this check.\n" +
			"- **reconcile.py fence (previous INFO): fixed.** The snapshot reads the definition files.\n\n" +
			"### INFORMATIONAL (non-blocking)\n\n" +
			"| Severity | File:line | Problem | Hit rate / impact | Fix | Source |\n" +
			"| --- | --- | --- | --- | --- | --- |\n" +
			"| INFO (6/10) | `service.py:1855` | Editing a verified term resets its status. | unmeasured | Keep the status | Voice 1 |\n",
		expect: { verdict: "clean", commit: "9d052588" },
	},
	{
		name: "U6 #1644 review: Unicode ellipsis range 'd4dfac03e…24431cea4' names the commit",
		body:
			"Multi-source auto-review: no critical issues found (Primary + Voice 1 + Voice 2). (Posted as COMMENT because GitHub refuses self-approval for this account.)\n\n" +
			"Range: `d4dfac03e…24431cea4` (3-dot merge-base; 33 files, +2415/−378, matching the PR). Sources: Primary ✓ · Voice 1 ✓ · Voice 2 ✓ · design-conformance ✓.\n\n" +
			"### CRITICAL candidates downgraded\n\n" +
			"| File:line | Problem | Hit rate / impact | Source |\n" +
			"| --- | --- | --- | --- |\n" +
			"| `pool_router.py:255` | Two paths take the locks in opposite order. | Re-adjudicated: the trigger is not reachable in practice. | Voice 1 |\n",
		expect: { verdict: "clean", commit: "24431cea4" },
	},
	{
		name: "U6 #1633 comment: '1 CRITICAL candidate (downgraded below)' counts nothing",
		body:
			"**Multi-source auto-review (Primary + Voice 1 + Voice 2 + design-conformance)** of `a3c1c6a3f..c01f7240b` (25 files, +991/−699)\n\n" +
			"Design-conformance: 1 CRITICAL candidate (downgraded below) and 3 INFORMATIONAL. Primary: no critical issues.\n\n" +
			"### CRITICAL candidates downgraded\n\n" +
			"| Finding | File:line | Reason downgraded | Source |\n" +
			"| --- | --- | --- | --- |\n" +
			"| A stale doc paragraph overstates the risk of the new flag | `docs/guides/flag.md:770` | Docs only: no runtime path, and no crash, data loss or wrong state | design-conformance |\n",
		expect: { verdict: "clean", commit: "c01f7240b" },
	},
	{
		name: "U6 #1633 review: 'The round 2 CRITICAL is fixed' is a round number, not a count",
		body:
			"## Multi-source auto-review: PR #1633 @ d1ac640 (round 3)\n\n" +
			"Reviewed `8fff78ee6..d1ac640` (29 files, +2516/−342, matching the PR). Sources: Primary, Voice 1, Voice 2 and design-conformance, all received.\n\n" +
			"The round 2 CRITICAL is fixed. The new test feeds the real save path through migrate and then rollback. Voice 2 found nothing on this head.\n\n" +
			"### CRITICAL\n\n" +
			"None.\n",
		expect: { verdict: "clean", commit: "d1ac640" },
	},
];

for (const c of auditCases) {
	check(c.name, () => {
		deepStrictEqual(parseAutoReview(c.body), c.expect);
		if (c.is_correction) strictEqual(isCorrection(c.body), true);
		else strictEqual(isAutoReview(c.body), true);
	});
}

// U7: latestAutoReview and `inbox github auto-review`
function runCliAutoReview(input) {
	const r = spawnSync(inboxBin, ["github", "auto-review"], { input, encoding: "utf8" });
	if (r.error) throw r.error;
	return r;
}

const olderCriticalReview = {
	submittedAt: "2026-12-01T00:00:00Z",
	body: `${AUTO} @ 1111111: 1 finding.\n\n### CRITICAL\n- foo.ts:1\n`,
	commit: { oid: "1111111111111111111111111111111111111111" },
	author: { login: "reviewer-bot" },
};
const newerCleanReview = {
	submittedAt: "2026-12-01T01:00:00Z",
	body: `${AUTO} @ abc1234: no critical issues found.`,
	commit: { oid: "abc1234def567890123456789012345678901234" },
	author: { login: "reviewer-bot" },
};
const correctionComment = {
	createdAt: "2026-12-01T02:00:00Z",
	body: "**Correction: this comment replaces my earlier summary (issuecomment-42).** 1 CRITICAL finding.",
	author: { login: "reviewer-human" },
};
const discussionComment = {
	createdAt: "2026-12-01T03:00:00Z",
	body: "The retry branch looks critical under load, worth double-checking.",
	author: { login: "teammate" },
};

check("U7 correction supersedes newer clean review while ignoring discussion comment", () => {
	const pr = {
		reviews: [olderCriticalReview, newerCleanReview],
		comments: [correctionComment, discussionComment],
	};
	const got = latestAutoReview(pr);
	deepStrictEqual(got, {
		at: "2026-12-01T02:00:00Z",
		body: correctionComment.body,
		oid: "",
		author: "reviewer-human",
		verdict: "critical",
	});
	const cli = runCliAutoReview(JSON.stringify(pr));
	strictEqual(cli.status, 0, cli.stderr);
	strictEqual(
		cli.stdout,
		"at=2026-12-01T02:00:00Z\nauthor=reviewer-human\noid=\nverdict=critical\n",
	);
});

check("U7 without correction selects newer clean review with formal oid and commit", () => {
	const pr = {
		reviews: [olderCriticalReview, newerCleanReview],
		comments: [discussionComment],
	};
	const got = latestAutoReview(pr);
	deepStrictEqual(got, {
		at: "2026-12-01T01:00:00Z",
		body: newerCleanReview.body,
		oid: "abc1234def567890123456789012345678901234",
		author: "reviewer-bot",
		verdict: "clean",
		commit: "abc1234",
	});
	const cli = runCliAutoReview(JSON.stringify(pr));
	strictEqual(cli.status, 0, cli.stderr);
	strictEqual(
		cli.stdout,
		"at=2026-12-01T01:00:00Z\nauthor=reviewer-bot\noid=abc1234def567890123456789012345678901234\nverdict=clean\ncommit=abc1234\n",
	);
});

check("U7 superseding phrasing with no prior auto-review returns null and prints nothing", () => {
	const pr = {
		reviews: [],
		comments: [correctionComment, discussionComment],
	};
	strictEqual(latestAutoReview(pr), null);
	const cli = runCliAutoReview(JSON.stringify(pr));
	strictEqual(cli.status, 0, cli.stderr);
	strictEqual(cli.stdout, "");
});

check("U7 formal review commit.oid appears as oid even when body names no sha", () => {
	const pr = {
		reviews: [
			{
				submittedAt: "2026-12-01T04:00:00Z",
				body: `${AUTO}: no critical issues found.`,
				commit: { oid: "deadbeef1234567890" },
				author: { login: "bot" },
			},
		],
		comments: [],
	};
	const cli = runCliAutoReview(JSON.stringify(pr));
	strictEqual(cli.status, 0, cli.stderr);
	strictEqual(
		cli.stdout,
		"at=2026-12-01T04:00:00Z\nauthor=bot\noid=deadbeef1234567890\nverdict=clean\n",
	);
});

check("U7 malformed JSON on stdin exits nonzero with InboxError", () => {
	const cli = runCliAutoReview("{not-json");
	strictEqual(cli.status, 1);
	match(cli.stderr, /^Error: invalid PR JSON on stdin:/);
});

check("U7 bin/inbox --help and github auto-review --help need no bot profile", () => {
	const env = { ...process.env, WAYNE_BOTS_DIR: join(root, "__no_such_bots_dir__") };
	delete env.WAYNE_INBOX_DIR;
	delete env.WAYNE_BOT;
	for (const args of [["--help"], ["github", "auto-review", "--help"]]) {
		const r = spawnSync(inboxBin, args, { encoding: "utf8", env });
		if (r.error) throw r.error;
		strictEqual(r.status, 0, r.stderr);
		match(r.stdout, /Usage: wb inbox/);
	}
});

console.log(failed ? `${failed} failed` : "all green");
process.exitCode = failed ? 1 : 0;
