/**
 * Teams digest and scheduled-job tools on the bash path (`wb inbox ask|fact`): U26 legacy tool normalization through
 * the real fire, U27 checker writes, U28 chained-write recovery, U29 shipped template.
 *
 *   node inbox/tests/digest-wb.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { createJiti, PI } from "../../tests/host.mjs";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";
import { live } from "./rows.mjs";

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});
const jobs = await jiti.import("../cli/jobs.ts");
const { checkDigest } = await jiti.import("../cli/digest.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const { patchRunState } = await jiti.import("../../state/schedule.ts");
const { stamp } = await jiti.import("../cli/ledger.ts");

const HERE = dirname(fileURLToPath(import.meta.url));
const TEMPLATE = join(HERE, "..", "templates", "rules.yaml");

let failed = 0;
let store;
/** A fresh inbox owned by bot alfred, with a rules.yaml from the template-free default (no jobs). */
function ownedHome(prefix) {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	process.env.WAYNE_INBOX_DIR = dir;
	process.env.WAYNE_BOTS_DIR = join(dir, "bots");
	makeBot(process.env.WAYNE_BOTS_DIR, "alfred", { inbox: dir });
	writeFileSync(join(dir, "rules.yaml"), "github:\n  acme:\n    - when: {review: requested}\n      action: notify\n      tag: pr\n");
	return openStore(dir, "alfred", process.env.WAYNE_BOTS_DIR);
}
async function check(label, fn) {
	store = ownedHome("digest-wb-");
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

const since = "2024-01-02 09:00";
const until = "2024-01-02 13:00";
const RECEIPT = { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: 'teams digest: 1 findings\n{"complete":true,"chats":2,"findings":1,"failed":[]}' }] } };
const OPS = "wb inbox fact --kind info --key sample-report --source teams-digest --note 'Ops weekly, Lin, 01-02 10:00' -- 'Sample report ready'";

/** The events of a digest run that read the chat list, the self-chat and Ops, then ran `calls` (command, result, error). */
function digestRun(calls) {
	const ev = [
		{ type: "tool_execution_start", toolCallId: "t1", toolName: "teams_chats", args: { active_since: since } },
		{ type: "tool_execution_end", toolCallId: "t1", toolName: "teams_chats", result: { content: [{ type: "text", text: "1 chat(s)\n- Ops weekly  [group]  id: 19:ops@thread.v2" }] } },
		{ type: "tool_execution_start", toolCallId: "t2", toolName: "teams_read", args: { target: "self", since, until, images: false } },
		{ type: "tool_execution_end", toolCallId: "t2", toolName: "teams_read", result: { content: [{ type: "text", text: "(no messages)" }] } },
		{ type: "tool_execution_start", toolCallId: "t3", toolName: "teams_read", args: { chat_id: "19:ops@thread.v2", since, until, images: false } },
		{ type: "tool_execution_end", toolCallId: "t3", toolName: "teams_read", result: { content: [{ type: "text", text: "[01-02 10:00] Lin, Ops: Sample report ready" }] } },
	];
	calls.forEach(([command, text, isError], i) => {
		const toolCallId = `w${i}`;
		ev.push({ type: "tool_execution_start", toolCallId, toolName: "bash", args: { command } });
		ev.push({ type: "tool_execution_end", toolCallId, toolName: "bash", result: { content: [{ type: "text", text }] }, ...(isError ? { isError: true } : {}) });
	});
	ev.push(RECEIPT);
	return ev.map((e) => JSON.stringify(e)).join("\n");
}
const failedChats = (stream) => checkDigest(stream, since, until).failed.map((f) => f.chat);

// U27: the checker counts `wb inbox ask|fact` and legacy `inbox ask|fact` as writes, in both forms the packet names.
await check("U27: a bash `wb inbox fact` is a successful write", () => {
	deepStrictEqual(failedChats(digestRun([[OPS, "added info:sample-report"]])), []);
});
await check("U27: a legacy bare `inbox ask` is a successful write", () => {
	deepStrictEqual(failedChats(digestRun([["inbox ask --key k --source teams-digest --note 'Ops weekly, Lin, 01-02 10:00' -- t", "notify 9 ask-wayne"]])), []);
});
await check("U27: `wb --bot alfred inbox fact` is a successful write", () => {
	deepStrictEqual(failedChats(digestRun([["wb --bot alfred inbox fact --kind info --key k2 --source teams-digest --note 'Ops weekly, Lin, 01-02 10:00' -- t", "added info:k2"]])), []);
});
await check("U27: a native inbox_fact tool call is not a write", () => {
	const ev = digestRun([]).split("\n");
	ev.splice(-1, 0, JSON.stringify({ type: "tool_execution_start", toolCallId: "n1", toolName: "inbox_fact", args: { kind: "bogus", key: "k", source: "teams-digest", note: "Ops weekly, Lin, 01-02 10:00", text: "t" } }), JSON.stringify({ type: "tool_execution_end", toolCallId: "n1", toolName: "inbox_fact", result: { content: [{ type: "text", text: "Error: --kind must be one of endpoint, cred, decision, owed, info" }] }, isError: true }));
	deepStrictEqual(failedChats(ev.join("\n")), [], "an ignored native call must not fail the chat");
});
await check("U27: a failed bash `wb inbox fact` names its chat", () => {
	deepStrictEqual(failedChats(digestRun([[OPS, "--kind must be one of endpoint, cred, decision, owed, info", true]])), ["Ops weekly"]);
});

// The `--help` skip and the read-only `inbox` command skip, in both forms (the advisory's two gaps).
await check("U27: `wb inbox fact --help` with a failed exit is not a write, the same as `inbox fact --help`", () => {
	deepStrictEqual(failedChats(digestRun([["wb inbox fact --help", "Usage: inbox fact TEXT", true]])), []);
	deepStrictEqual(failedChats(digestRun([["inbox fact --help", "Usage: inbox fact TEXT", true]])), []);
	deepStrictEqual(failedChats(digestRun([["wb --bot alfred inbox ask --help", "Usage: inbox ask TEXT", true]])), []);
});

// U28: a chain of one plain write with a read-only `inbox` command, in both forms, fails until a single write recovers it.
const CHAIN_WB = `wb inbox facts | head -5; ${OPS}`;
const CHAIN_BARE = `inbox facts | head -5; ${OPS.replace("wb inbox", "inbox")}`;
for (const [label, chain] of [
	["wb", CHAIN_WB],
	["bare", CHAIN_BARE],
])
	await check(`U28: a ${label} \`inbox facts\` read chained with a write fails the chat until a single write of the same key recovers it`, () => {
		const reason = checkDigest(digestRun([[chain, "added info:sample-report"]]), since, until).failed[0]?.reason ?? "";
		deepStrictEqual(failedChats(digestRun([[chain, "added info:sample-report"]])), ["Ops weekly"]);
		ok(reason.includes("one plain `inbox ask|fact` per bash call"), reason);
		deepStrictEqual(failedChats(digestRun([[chain, "added info:sample-report"], [OPS, "unchanged info:sample-report"]])), []);
	});
// U28: `wb inbox ask ... && wb inbox fact ...` in one bash call fails the chat with the one-plain-command reason; a later
// single `wb inbox ask` of the same key recovers it.
const ASK_AND_FACT = "wb inbox ask --key k --source teams-digest --note 'Ops weekly, Lin, 01-02 10:00' -- t && wb inbox fact --kind info --key k2 --source teams-digest --note 'Ops weekly, Lin, 01-02 10:00' -- t";
const ASK_SINGLE = "wb inbox ask --key k --source teams-digest --note 'Ops weekly, Lin, 01-02 10:00' -- t";
const FACT_K2 = "wb inbox fact --kind info --key k2 --source teams-digest --note 'Ops weekly, Lin, 01-02 10:00' -- t";
await check("U28: a chained `wb inbox ask && wb inbox fact` in one bash call fails the chat with the one-plain-command reason", () => {
	const out = checkDigest(digestRun([[ASK_AND_FACT, "notify 9 ask-wayne"]]), since, until);
	deepStrictEqual(out.failed.map((f) => f.chat), ["Ops weekly"]);
	ok(out.failed[0].reason.includes("one plain `inbox ask|fact` per bash call"), out.failed[0].reason);
});
await check("U28: a later single `wb inbox ask` and `wb inbox fact` of the chained writes' keys recover the chained write", () => {
	deepStrictEqual(failedChats(digestRun([[ASK_AND_FACT, "notify 9 ask-wayne"], [ASK_SINGLE, "notify 9 ask-wayne"], [FACT_K2, "added info:k2"]])), []);
});
await check("U28: recovering only the chained ask leaves the chained fact unrecovered, so the chat still fails", () => {
	deepStrictEqual(failedChats(digestRun([[ASK_AND_FACT, "notify 9 ask-wayne"], [ASK_SINGLE, "notify 9 ask-wayne"]])), ["Ops weekly"]);
});
await check("U28: a `wb inbox facts` read alone is not a write", () => {
	deepStrictEqual(failedChats(digestRun([["wb inbox facts | head -5", "## [info:x]"]])), []);
});

// U26: the real fire. A recording agent writes the argv it was given; the fire line carries the legacy notice once.
const bin = mkdtempSync(join(tmpdir(), "digest-wb-agent-"));
const recorder = join(bin, "record-agent");
const argvFile = join(bin, "argv.json");
writeFileSync(recorder, `#!/usr/bin/env node\nimport { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(argvFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.log("agent output line");\n`);
chmodSync(recorder, 0o755);

/** A shell-less prompt job with `tools`, due at 12:00, run by the recording agent. */
function promptJob(tools) {
	process.env.INBOX_AGENT = recorder;
	jobs.writeJobs(store, [jobs.jobDefinition({ name: "legacy", enabled: true, every: 1, quiet: false, judge: "off", owner: "", action: { kind: "prompt", text: "say hi" }, tools })]);
	patchRunState(store, "legacy", () => ({ next_fire: "2026-11-10 12:00", last_ok: "2026-11-10 11:00" }));
}
const fireAt = jobs.parseStamp("2026-11-10 12:00");
const rowsNamed = () => live(store).filter((r) => r.subject?.startsWith("legacy"));

await check("U26: a legacy job runs the agent with the normalized tools and names the dropped ones once on the fire", async () => {
	promptJob(["read", "inbox_ask", "inbox_fact", "board_list", "teams_read"]);
	const line = (await jobs.runDue(store, { session: false }, fireAt))[0];
	deepStrictEqual(JSON.parse(readFileSync(argvFile, "utf8")).slice(-3, -1), ["--tools", "read,teams_read,bash"]);
	ok(line.startsWith("ok legacy"), line);
	// The fire's output (the notice line, then the agent's nonempty output) is stored in the ledger row's note. The
	// ledger's clean() flattens its newlines, so the stored note is one line: the notice once, then the agent output.
	const notice = "legacy tools in job legacy: inbox_ask, inbox_fact, board_list -> bash";
	const note = rowsNamed().map((r) => r.note ?? "").join("\n");
	strictEqual(note.split(notice).length - 1, 1, `the notice must appear exactly once in the fire output:\n${note}`);
	ok(note.includes(`${notice} agent output line`), `the stored note must carry the notice, then the agent output:\n${note}`);
});

await check("U26: a job that already names bash gets bash once", async () => {
	promptJob(["read", "inbox_ask", "bash"]);
	await jobs.runDue(store, { session: false }, fireAt);
	deepStrictEqual(JSON.parse(readFileSync(argvFile, "utf8")).slice(-3, -1), ["--tools", "read,bash"]);
});

await check("U26: a job with no legacy names passes its tools through and writes no notice", async () => {
	promptJob(["read", "teams_read"]);
	await jobs.runDue(store, { session: false }, fireAt);
	deepStrictEqual(JSON.parse(readFileSync(argvFile, "utf8")).slice(-3, -1), ["--tools", "read,teams_read"]);
	deepStrictEqual(rowsNamed().flatMap((r) => (r.note ?? "").split("\n")).filter((l) => l.startsWith("legacy tools in job")), []);
});

// U29: the shipped template.
await check("U29: the template parses; agent-probe and github-prs run wb; teams-digest uses bash and no inbox_* tool", () => {
	const tpl = YAML.parse(readFileSync(TEMPLATE, "utf8"), { version: "1.1" });
	const byName = (n) => tpl.schedule.find((j) => j.name === n);
	deepStrictEqual(byName("agent-probe").action, { kind: "shell", argv: ["wb", "agent", "probe"] });
	deepStrictEqual(byName("github-prs").action, { kind: "shell", argv: ["wb", "inbox", "github", "poll"] });
	const digest = byName("teams-digest");
	ok(digest.tools.includes("bash"), digest.tools.join(","));
	ok(!digest.tools.some((t) => t.startsWith("inbox_")), digest.tools.join(","));
	ok(digest.action.text.includes("wb inbox ask"), digest.action.text);
});

if (failed) process.exit(1);