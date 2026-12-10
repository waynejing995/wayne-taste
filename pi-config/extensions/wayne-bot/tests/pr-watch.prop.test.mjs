/**
 * U19, U20, U21, U22, U44 (I7): PR watches in `pr_watches`, the fixed classification rule set applied
 * before place rules, the one-time lift of canonical triples out of rules.yaml, and the `pr watch|unwatch|ls`
 * verbs.
 *
 *   node tests/pr-watch.prop.test.mjs
 */
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";
import { live, archived } from "../inbox/tests/rows.mjs";

const MODULE = dirname(dirname(fileURLToPath(import.meta.url)));
const INBOX_BIN = join(MODULE, "bin", "inbox");

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { addEvent, firstMatch, InboxError, loadRules, recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { listPrWatches, PR_RULES, unwatchPr, watchPr } = await jiti.import("../state/watches.ts");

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

// One bots root for the whole file; every check gets its own bot slugs, so their partitions never meet.
const ROOT = mkdtempSync(join(tmpdir(), "pr-watch-"));
const { WAYNE_BOT_INBOX: _drop, ...BASE_ENV } = process.env;

function fresh(slug, rules) {
	const bot = makeBot(ROOT, slug);
	mkdirSync(bot.inbox, { recursive: true });
	if (rules !== undefined) writeFileSync(join(bot.inbox, "rules.yaml"), rules);
	return openStore(bot.inbox, slug, ROOT);
}

function runCli(slug, args) {
	return spawnSync(INBOX_BIN, ["--bot", slug, ...args], { encoding: "utf8", env: { ...BASE_ENV, WAYNE_BOTS_DIR: ROOT } });
}

const PLACE = "o/r";
const BROAD_RULES = "github:\n  o/r:\n    - when: { event: review, actor: auto-review }\n      action: log\n      tag: rr\n";
const evFields = (f) => Object.entries(f).map(([k, v]) => `${k}=${v}`);
/** addEvent's output with the row id removed: classification, position-free. */
const noId = (out) => out.replace(/ \d+ /, " ");
const rulesYaml = (rules) => `github:\n  ${PLACE}:\n${rules.map((r) => `    - ${JSON.stringify(r)}`).join("\n")}\n`;

// The canonical triple rules.yaml held for one watched PR, as YAML rule objects: PR_RULES with `number` set.
const tripleRulesOf = (n, owner) =>
	PR_RULES.map((r) => ({ when: { number: n, ...r.when }, action: r.action, tag: r.tag, ...(r.action === "do" ? { owner } : {}) }));

// U19 (S11): classification with lifted pr_watches + the rules.yaml remainder equals classification with the
// original rules.yaml, until a merged event closes that number's watch.
{
	const numArb = fc.integer({ min: 1, max: 99 });
	const ownerArb = fc.array(fc.constantFrom(..."abcdefgh"), { minLength: 2, maxLength: 6 }).map((a) => a.join(""));
	const tripleArb = fc.record({ n: numArb, owner: ownerArb });
	const valArb = fc.constantFrom(
		"review", "check", "merged", "conflict", "APPROVED", "COMMENTED", "CHANGES_REQUESTED",
		"SUCCESS", "FAILURE", "TIMED_OUT", "CANCELLED", "MERGED", "CONFLICTING", "auto-review", "alice", "bob", "!merged",
	);
	const pairArb = fc.record({ key: fc.constantFrom("event", "actor", "state"), val: valArb });
	const broadArb = fc.record({
		when: fc.uniqueArray(pairArb, { maxLength: 3, selector: (p) => p.key }).map((pairs) => Object.fromEntries(pairs.map((p) => [p.key, p.val]))),
		action: fc.constantFrom("notify", "ignore", "log", "do"),
		tag: fc.constantFrom("broad-a", "broad-b", "broad-c"),
		owner: fc.option(fc.constant("broad-owner"), { nil: undefined }),
	});
	const evArb = fc.record({
		n: numArb,
		event: fc.constantFrom("review", "check", "merged", "conflict", "push"),
		state: valArb,
		actor: fc.constantFrom("auto-review", "alice", "bob"),
	});
	const proj = (rows) =>
		rows.map((r) => ({ key: r.key, subject: r.subject, source: r.source, tag: r.tag, action: r.action, state: r.state, owner: r.owner, note: r.note, link: r.link }));
	let caseN = 0;
	await check("U19: watched numbers classify like the original number rules until the merge closes the watch", async () => {
		await fc.assert(
			fc.asyncProperty(
				fc.record({
					triples: fc.uniqueArray(tripleArb, { maxLength: 3, selector: (t) => t.n }),
					broad: fc.array(broadArb, { minLength: 1, maxLength: 4 }),
					events: fc.array(evArb, { minLength: 0, maxLength: 10 }),
				}),
				async ({ triples, broad, events }) => {
					caseN++;
					// A holds the original rules.yaml: canonical triples above broad rules.
					const storeA = fresh(`u19a${caseN}`, rulesYaml([...triples.flatMap((t) => tripleRulesOf(t.n, t.owner)), ...broad]));
					// B holds the remainder only; the watches come from the verb.
					const storeB = fresh(`u19b${caseN}`, rulesYaml(broad));
					const originalRules = loadRules(storeA); // captured before any access imports and lifts
					// The one-time import runs on each bot's first write: A lifts its triples before anything is classified.
					recordDirect(storeA, "probe", "log", "probe", "probe", "probe");
					recordDirect(storeB, "probe", "log", "probe", "probe", "probe");
					for (const t of triples) watchPr(storeB, PLACE, t.n, t.owner, "");
					const watched = new Set(triples.map((t) => t.n));
					for (const [i, ev] of events.entries()) {
						const fields = { number: String(ev.n), event: ev.event, state: ev.state, actor: ev.actor };
						const args = { source: "github", place: PLACE, key: `e:${i}:${ev.n}:${ev.event}`, subject: `s ${ev.n}`, fields: evFields(fields) };
						const outA = addEvent(storeA, args);
						const outB = addEvent(storeB, args);
						const oracle = firstMatch(originalRules, "github", PLACE, fields);
						const want = oracle === undefined ? "skip unmatched" : oracle.action === "ignore" ? "skip ignore" : `${oracle.action} ${oracle.tag}`;
						strictEqual(noId(outA), want, `A: ${outA}`);
						strictEqual(noId(outB), want, `B: ${outB}`);
						strictEqual(outB, outA, "the two stores record the same row");
						deepStrictEqual(proj(live(storeB)), proj(live(storeA)));
						deepStrictEqual(proj(archived(storeB)), proj(archived(storeA)));
						// A merged event for a watched number closes the watch: past it the two rule sets disagree.
						if (ev.event === "merged" && watched.has(ev.n)) break;
					}
					// A's import lifted exactly the triples; what is left is the broad remainder, which B holds verbatim.
					deepStrictEqual(loadRules(storeA), loadRules(storeB));
				},
			),
			{ numRuns: 60 },
		);
	});
}

// U20 (S12): a merged event writes the `log pr-merged` row and closes the watch in one transaction; the next
// review on that PR falls through to the place rules.
await check("U20: merged logs pr-merged and closes the watch; later events fall to place rules", async () => {
	const store = fresh("u20", BROAD_RULES);
	watchPr(store, PLACE, 5, "own1", "note1");
	strictEqual(
		addEvent(store, { source: "github", place: PLACE, key: "m1", subject: "s", fields: evFields({ number: "5", event: "merged", state: "MERGED", actor: "alice" }) }),
		"log 1 pr-merged",
	);
	deepStrictEqual(archived(store).map((r) => r.tag), ["pr-merged"], "the log row is in the archive");
	const w = listPrWatches(store, true).find((x) => x.repo === PLACE && x.number === 5);
	ok(w.closed_at, "the watch closed with the row");
	strictEqual(w.close_reason, "merged");
	strictEqual(
		addEvent(store, { source: "github", place: PLACE, key: "r1", subject: "s", fields: evFields({ number: "5", event: "review", state: "APPROVED", actor: "auto-review" }) }),
		"log 2 rr",
		"the next auto-review falls to the place rules",
	);
	strictEqual(
		addEvent(store, { source: "github", place: PLACE, key: "c1", subject: "s", fields: evFields({ number: "5", event: "check", state: "FAILURE", actor: "alice" }) }),
		"skip unmatched",
		"a failed check after the close falls through and matches nothing",
	);
	strictEqual(listPrWatches(store, true).find((x) => x.repo === PLACE && x.number === 5).closed_at, w.closed_at, "the watch stays closed");
});

// U21 (S13): a number rule that is not the canonical triple, or one below a broad rule, stays in rules.yaml
// and the import report lists it.
await check("U21: non-canonical and below-broad number rules stay in rules.yaml and are reported", async () => {
	const store = fresh(
		"u21",
		rulesYaml([
			...tripleRulesOf(7, "w7"),
			{ when: { number: 8, event: "review", actor: "auto-review" }, action: "notify", tag: "pr-review", owner: "w8" },
			{ when: { number: 9, event: "merged" }, action: "log", tag: "pr-merged" },
			{ when: { event: "push" }, action: "log", tag: "pushed" },
			...tripleRulesOf(10, "w10"),
		]),
	);
	const lines = [];
	const origWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk) => (lines.push(String(chunk)), true);
	try {
		deepStrictEqual(
			listPrWatches(store).map((w) => `${w.repo}#${w.number}:${w.owner}`),
			["o/r#7:w7"],
			"only the canonical triple at the head is lifted",
		);
	} finally {
		process.stderr.write = origWrite;
	}
	deepStrictEqual(
		loadRules(store).github[PLACE].map((r) => r.when.number).filter((n) => n !== undefined),
		[8, 9, 10, 10, 10],
		"the unlifted number rules stay",
	);
	ok(lines.some((l) => /imported u21 prs: 1 prs/.test(l)), lines.join(""));
	for (const n of [8, 9, 10]) ok(lines.some((l) => l.includes(`${PLACE}#${n}`)), `the report lists ${PLACE}#${n}`);
	ok(!lines.some((l) => l.includes(`${PLACE}#7`)), "the lifted number is not reported");
});

// U22 (S14): the CLI verbs: watch lists, unwatch unknown exits 1, watch after a merge reopens.
await check("U22: pr watch / ls / unwatch / reopen after merge", async () => {
	fresh("u22", BROAD_RULES);
	strictEqual(runCli("u22", ["pr", "watch", "o/r#3", "--owner", "s1", "--note", "loop"]).stdout, "watching o/r#3 for s1\n");
	const ls = runCli("u22", ["pr", "ls"]);
	strictEqual(ls.status, 0);
	const [header, row] = ls.stdout.trim().split("\n");
	strictEqual(header, "repo\tnumber\towner\tadded_at\tclosed_at\tnote");
	const cells = row.split("\t");
	deepStrictEqual([cells[0], cells[1], cells[2], cells[4], cells[5]], ["o/r", "3", "s1", "", "loop"]);
	match(cells[3], /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}/, "added_at is a stamp");
	const bad = runCli("u22", ["pr", "unwatch", "o/r#99"]);
	strictEqual(bad.status, 1);
	strictEqual(bad.stderr, "Error: no open watch for o/r#99\n");
	// A merged event closes the watch; watching again reopens it and classification follows the watch again.
	const store = openStore(join(ROOT, "u22", "inbox"), "u22", ROOT);
	strictEqual(
		addEvent(store, { source: "github", place: "o/r", key: "m3", subject: "s", fields: evFields({ number: "3", event: "merged", state: "MERGED", actor: "alice" }) }),
		"log 1 pr-merged",
	);
	strictEqual(runCli("u22", ["pr", "ls"]).stdout.trim(), header, "the closed watch leaves the default listing");
	const all = runCli("u22", ["pr", "ls", "--all"]);
	ok(all.stdout.trim().split("\n").length === 2 && all.stdout.includes("\t"), "--all lists the closed watch");
	strictEqual(runCli("u22", ["pr", "watch", "o/r#3", "--owner", "s2"]).stdout, "watching o/r#3 for s2\n");
	const again = runCli("u22", ["pr", "ls"]).stdout.split("\n")[1];
	deepStrictEqual(again.split("\t").slice(0, 3).concat(again.split("\t").slice(4)), ["o/r", "3", "s2", "", ""], "the reopened watch has no note until one is given");
	strictEqual(
		addEvent(store, { source: "github", place: "o/r", key: "r3", subject: "s", fields: evFields({ number: "3", event: "review", state: "APPROVED", actor: "auto-review" }) }),
		"do 2 pr-review",
		"the reopened watch owns classification again",
	);
});

// U44 (R5): `pr watch` on a repo rules.yaml does not list fails; `github poll --dry-run` classifies a watched
// PR's auto-review exactly like a real run would.
await check("U44: pr watch refuses an unknown github place; github poll --dry-run shows do pr-review <owner>", async () => {
	const fakeBin = mkdtempSync(join(tmpdir(), "pr-watch-gh-"));
	const at = new Date(Date.now() - 3600_000).toISOString();
	const pr = {
		number: 5,
		title: "Dry",
		url: "https://github.com/o/r/pull/5",
		state: "OPEN",
		mergedAt: null,
		reviews: [{ id: 456, body: "LGTM", state: "APPROVED", submittedAt: at, author: { login: "auto-review" } }],
		comments: [],
		statusCheckRollup: [],
	};
	writeFileSync(join(fakeBin, "gh"), `#!/usr/bin/env bash\nif [[ "$*" == *"pr list"*"--state all"* ]]; then printf '%s' '${JSON.stringify([pr])}'; else echo "[]"; fi\n`);
	chmodSync(join(fakeBin, "gh"), 0o755);
	try {
		fresh("u44", BROAD_RULES);
		const bad = runCli("u44", ["pr", "watch", "o/x#1", "--owner", "s1"]);
		strictEqual(bad.status, 1);
		strictEqual(bad.stderr, "Error: o/x is not a github place in rules.yaml; add it there first\n");
		strictEqual(runCli("u44", ["pr", "watch", "o/r#5", "--owner", "s1"]).stdout, "watching o/r#5 for s1\n");
		const dry = spawnSync(INBOX_BIN, ["--bot", "u44", "github", "poll", "--dry-run"], {
			encoding: "utf8",
			env: { ...BASE_ENV, WAYNE_BOTS_DIR: ROOT, PATH: `${fakeBin}${delimiter}${BASE_ENV.PATH ?? ""}` },
		});
		strictEqual(dry.status, 0, dry.stderr);
		strictEqual(dry.stdout, "github:o/r#5:review:456 -> would do pr-review s1\n");
		const store = openStore(join(ROOT, "u44", "inbox"), "u44", ROOT);
		deepStrictEqual(live(store), [], "the dry run records no row");
		ok(!listPrWatches(store).find((w) => w.number === 5).closed_at, "the dry run closes nothing");
} finally {
		rmSync(fakeBin, { recursive: true, force: true });
	}
});

// A hand-edited PR triple is not canonical, so the lift leaves it in rules.yaml and reports it.
await check("U21: an extra key, a different owner or tag, and an extra when key each stay in rules.yaml", async () => {
	const extraKey = tripleRulesOf(3, "ada");
	extraKey[0] = { ...extraKey[0], note: "hand-edited" };
	const otherOwner = tripleRulesOf(4, "ada");
	otherOwner[1] = { ...otherOwner[1], owner: "grace" };
	const otherTag = tripleRulesOf(5, "ada");
	otherTag[2] = { ...otherTag[2], tag: "pr-closed" };
	const extraWhen = tripleRulesOf(6, "ada");
	extraWhen[0] = { ...extraWhen[0], when: { ...extraWhen[0].when, draft: "true" } };
	const store = fresh("u21-variants", rulesYaml([...tripleRulesOf(2, "ada"), ...extraKey, ...otherOwner, ...otherTag, ...extraWhen]));
	const lines = [];
	const origWrite = process.stderr.write.bind(process.stderr);
	process.stderr.write = (chunk) => (lines.push(String(chunk)), true);
	try {
		deepStrictEqual(listPrWatches(store).map((w) => w.number), [2], "only the canonical triple lifts");
	} finally {
		process.stderr.write = origWrite;
	}
	const left = loadRules(store).github[PLACE];
	deepStrictEqual(left.map((r) => r.when.number), [3, 3, 3, 4, 4, 4, 5, 5, 5, 6, 6, 6], "each non-canonical triple stays");
	ok(left.some((r) => r.note === "hand-edited"), "the extra key stays on the rule");
	ok(left.some((r) => r.owner === "grace"), "the different owner stays");
	ok(left.some((r) => r.tag === "pr-closed"), "the different tag stays");
	ok(left.some((r) => r.when.draft === "true"), "the extra when key stays");
	for (const n of [3, 4, 5, 6]) {
		ok(lines.some((l) => l === `left ${PLACE}#${n} in rules.yaml: not the canonical watch rules\n`), `the report leaves ${PLACE}#${n}`);
	}
	ok(!lines.some((l) => l.includes(`${PLACE}#2`)), "the lifted number is not reported");
});

await check("U22: watchPr refuses 0 and 1.5 and a blank owner; unwatchPr refuses 0", () => {
	const store = fresh("u22-refuse", BROAD_RULES);
	const numberMsg = (n) => (e) => e instanceof Error && e.message === `PR number must be a positive whole number, got '${n}'`;
	throws(() => watchPr(store, PLACE, 0, "ada"), numberMsg(0));
	throws(() => watchPr(store, PLACE, 1.5, "ada"), numberMsg(1.5));
	throws(() => watchPr(store, PLACE, 1, "  "), (e) => e instanceof Error && e.message === "owner must not be empty");
	throws(() => unwatchPr(store, PLACE, 0), numberMsg(0));
	deepStrictEqual(listPrWatches(store, true), [], "a refusal writes no watch");
});

await check("watchPr on a rules.yaml without a github section names the repo instead of a TypeError", () => {
	const store = fresh("watch-no-github", "schedule: []\n");
	throws(() => watchPr(store, PLACE, 7, "ada"), (e) => e instanceof InboxError && e.message === `${PLACE} is not a github place in rules.yaml; add it there first`);
	deepStrictEqual(listPrWatches(store, true), [], "a refusal writes no watch");
});

rmSync(ROOT, { recursive: true, force: true });
if (failed > 0) {
	console.error(`${failed} check(s) failed`);
	process.exit(1);
}
console.log("all green");
