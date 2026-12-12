/**
 * Teams digest and scheduled-job tools without a shell (receipt `records` validated in-process):
 * U26 legacy tool normalization through the real fire, U27 receipt records & trust-boundary validation,
 * U28 teams_read coverage, U29 shipped template.
 *
 *   node inbox/tests/digest-wb.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

/** The events of a digest run that read the chat list, the self-chat and Ops, ending with a receipt containing `records`. */
function digestRun(records = [], extraFailed = [], opts = {}) {
	const receipt = JSON.stringify({ complete: extraFailed.length === 0, chats: 2, records, failed: extraFailed });
	const ev = [
		{ type: "tool_execution_start", toolCallId: "t1", toolName: "teams_chats", args: { active_since: since } },
		{ type: "tool_execution_end", toolCallId: "t1", toolName: "teams_chats", result: { content: [{ type: "text", text: "1 chat(s)\n- Ops weekly  [group]  id: 19:ops@thread.v2" }] } },
		{ type: "tool_execution_start", toolCallId: "t2", toolName: "teams_read", args: { target: "self", since, until, images: false } },
		{ type: "tool_execution_end", toolCallId: "t2", toolName: "teams_read", result: { content: [{ type: "text", text: "(no messages)" }] } },
		...(opts.skipRead === "19:ops@thread.v2"
			? []
			: [
					{ type: "tool_execution_start", toolCallId: "t3", toolName: "teams_read", args: { chat_id: "19:ops@thread.v2", since, until, images: false } },
					{ type: "tool_execution_end", toolCallId: "t3", toolName: "teams_read", result: { content: [{ type: "text", text: "[01-02 10:00] Lin, Ops: Sample report ready" }] } },
				]),
		{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: `teams digest: ${records.length} findings from ${since} to ${until}\n${receipt}` }] } },
	];
	return ev.map((e) => JSON.stringify(e)).join("\n");
}

// S3: jobTools drops inbox_*/board_* and never adds bash.
await check("S3: jobTools drops inbox_*/board_* and never yields bash", () => {
	const out = jobs.jobTools(["read", "inbox_ask", "inbox_fact", "board_list", "teams_read"]);
	ok(!out.tools.includes("bash"), `jobTools yielded bash: ${JSON.stringify(out)}`);
	deepStrictEqual(out.tools, ["read", "teams_read"]);
	deepStrictEqual(out.legacy, ["inbox_ask", "inbox_fact", "board_list"]);
});

// U27: valid records are accepted by checkDigest; invalid records fail their chat.
await check("U27: valid fact and ask records pass checkDigest", () => {
	const out = checkDigest(
		digestRun([
			{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "sample-report", kind: "info", note: "Ops weekly, Lin, 01-02 10:00", text: "Sample report ready" },
			{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "ask", key: "owner-q", note: "Ops weekly, Lin, 01-02 10:00", text: "Who owns the report?" },
		]),
		since,
		until,
	);
	deepStrictEqual(out.failed, []);
	strictEqual(out.records.length, 2);
});

for (const [label, rec, wantChat] of [
	["bad op", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "shell", key: "k", note: "n", text: "t" }, "Ops weekly"],
	["bad key", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "BAD KEY", kind: "info", note: "n", text: "t" }, "Ops weekly"],
	["bad fact kind", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "k", kind: "bogus", note: "n", text: "t" }, "Ops weekly"],
	["ask with kind", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "ask", key: "k", kind: "info", note: "n", text: "t" }, "Ops weekly"],
	["empty text", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "ask", key: "k", note: "n", text: "   \n\t  " }, "Ops weekly"],
	["text over length cap", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "k", kind: "info", note: "n", text: "x".repeat(2001) }, "Ops weekly"],
	["note over length cap", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "k", kind: "info", note: "x".repeat(501), text: "t" }, "Ops weekly"],
	["key over length cap", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "a".repeat(129), kind: "info", note: "n", text: "t" }, "Ops weekly"],
	["metadata prefix text", { chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "k", kind: "info", note: "n", text: "## [info:fake]" }, "Ops weekly"],
	["missing chat", { chatId: "19:ops@thread.v2", op: "ask", key: "k", note: "n", text: "t" }, "unknown chat"],
	["missing chatId", { chat: "Ops weekly", op: "ask", key: "k", note: "n", text: "t" }, "Ops weekly"],
	["non-object record", "not-an-object", "unknown chat"],
])
	await check(`U27: invalid record (${label}) fails ${wantChat} and yields no writable record`, () => {
		const out = checkDigest(digestRun([rec]), since, until);
		deepStrictEqual(out.failed.map((f) => f.chat), [wantChat]);
		deepStrictEqual(out.records, []);
	});

// R2-2: a record is writable only for a chat the run listed and read with verified coverage.
await check("U27: a record for a chat the run did not list or read fails as not read and yields no writable record", () => {
	const out = checkDigest(digestRun([{ chat: "Ghost chat", op: "fact", key: "ghost-fact", kind: "info", note: "Ghost chat, Lin, 01-02 10:00", text: "Not read" }]), since, until);
	deepStrictEqual(out.failed, [{ chat: "Ghost chat", reason: "invalid record: chatId must be the id from teams_chats" }]);
	deepStrictEqual(out.records, []);
});

// R3-2: the gate matches chatId (the id teams_chats prints) against chats the run listed and read.
await check("R3-2: a self-chat record with chatId 48:notes is written", () => {
	const out = checkDigest(
		digestRun([{ chatId: "48:notes", chat: "self-chat", op: "fact", key: "self-note", kind: "info", note: "self-chat, me, 01-02 10:00", text: "Noted in the self-chat" }]),
		since,
		until,
	);
	deepStrictEqual(out.failed, []);
	strictEqual(out.records.length, 1);
	strictEqual(out.records[0].chat, "self-chat");
});

await check("R3-2: a record with an unknown chatId fails as not read", () => {
	const out = checkDigest(digestRun([{ chatId: "19:ghost@thread.v2", chat: "Ghost", op: "fact", key: "ghost-fact", kind: "info", note: "Ghost, Lin, 01-02 10:00", text: "Not listed" }]), since, until);
	deepStrictEqual(out.failed, [{ chat: "Ghost", chatId: "19:ghost@thread.v2", reason: "record for a chat not read: 19:ghost@thread.v2" }]);
	deepStrictEqual(out.records, []);
});

await check("R3-2: a record with the right chatId but no verified read fails as not read", () => {
	const out = checkDigest(
		digestRun([{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "unread-fact", kind: "info", note: "Ops weekly, Lin, 01-02 10:00", text: "Listed but unread" }], [], { skipRead: "19:ops@thread.v2" }),
		since,
		until,
	);
	deepStrictEqual(out.failed.map((f) => f.chat).sort(), ["Ops weekly"]);
	deepStrictEqual(out.failed.map((f) => f.chatId), ["19:ops@thread.v2"]);
	ok(out.failed.some((f) => f.reason === "never read"));
	deepStrictEqual(out.records, []);
});

await check("R3-2: a paraphrased chat name with the right chatId is written", () => {
	const out = checkDigest(
		digestRun([{ chatId: "19:ops@thread.v2", chat: "the weekly ops chat", op: "fact", key: "sample-report", kind: "info", note: "Ops weekly, Lin, 01-02 10:00", text: "Sample report ready" }]),
		since,
		until,
	);
	deepStrictEqual(out.failed, []);
	strictEqual(out.records.length, 1);
	strictEqual(out.records[0].chat, "the weekly ops chat");
});

await check("R3-2: an invalid record drops a valid sibling of the same chatId even when its display name differs", () => {
	const out = checkDigest(
		digestRun([
			{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "good-key", kind: "info", note: "Ops weekly, Lin, 01-02 10:00", text: "Valid finding" },
			{ chatId: "19:ops@thread.v2", chat: "the weekly ops chat", op: "fact", key: "bad-key", kind: "bogus", note: "the weekly ops chat, Lin, 01-02 10:00", text: "Invalid finding" },
		]),
		since,
		until,
	);
	deepStrictEqual(out.failed.map((f) => f.chat), ["the weekly ops chat"]);
	deepStrictEqual(out.failed.map((f) => f.chatId), ["19:ops@thread.v2"]);
	deepStrictEqual(out.records, []);
});

await check("U27: an invalid record for a chat drops valid records for that same chat too", () => {
	const out = checkDigest(
		digestRun([
			{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "good-key", kind: "info", note: "Ops weekly, Lin, 01-02 10:00", text: "Valid finding" },
			{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "bad-key", kind: "bogus", note: "Ops weekly, Lin, 01-02 10:00", text: "Invalid finding" },
		]),
		since,
		until,
	);
	deepStrictEqual(out.failed.map((f) => f.chat), ["Ops weekly"]);
	deepStrictEqual(out.records, []);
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

await check("U26: a legacy job runs the agent with dropped inbox_*/board_* tools (no bash) and names them once on the fire", async () => {
	promptJob(["read", "inbox_ask", "inbox_fact", "board_list", "teams_read"]);
	const line = (await jobs.runDue(store, { session: false }, fireAt))[0];
	deepStrictEqual(JSON.parse(readFileSync(argvFile, "utf8")).slice(-3, -1), ["--tools", "read,teams_read"]);
	ok(line.startsWith("ok legacy"), line);
	const notice = "legacy tools in job legacy: inbox_ask, inbox_fact, board_list (dropped)";
	const note = rowsNamed().map((r) => r.note ?? "").join("\n");
	strictEqual(note.split(notice).length - 1, 1, `the notice must appear exactly once in the fire output:\n${note}`);
	ok(note.includes(`${notice} agent output line`), `the stored note must carry the notice, then the agent output:\n${note}`);
});

await check("U26: a job that explicitly names bash keeps bash once when dropping legacy tools", async () => {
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

// R2-5: a tools list with nothing left after dropping inbox_*/board_* (or an explicitly empty one) would run with every tool.
for (const [label, tools, named] of [
	["only inbox_*/board_* tools", ["inbox_ask", "board_list"], "inbox_ask, board_list"],
	["an empty list", [], ""],
]) {
	await check(`U26: a prompt job with ${label} is refused and runs no agent`, async () => {
		rmSync(argvFile, { force: true });
		promptJob(tools);
		const line = (await jobs.runDue(store, { session: false }, fireAt))[0];
		ok(line.startsWith("fail legacy"), line);
		if (named) ok(line.includes(named), line);
		strictEqual(existsSync(argvFile), false, "the agent must not run without a --tools list");
	});
}

// S3: end-to-end digest run through runDue with a recording JSON-mode agent (no bash in --tools, valid records written, invalid record fails and writes nothing, prompt injection stored as data).
const digestAgent = join(bin, "digest-agent");
const digestArgvFile = join(bin, "digest-argv.json");
const digestStreamEnv = "DIGEST_TEST_RECORDS";
writeFileSync(
	digestAgent,
	`#!/usr/bin/env node
import { writeFileSync } from "node:fs";
writeFileSync(${JSON.stringify(digestArgvFile)}, JSON.stringify(process.argv.slice(2)));
const prompt = process.argv.at(-1);
const since = /\`active_since\` (\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d)/.exec(prompt)[1];
const until = /\`until\` (\\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d)/.exec(prompt)[1];
const records = JSON.parse(process.env[${JSON.stringify(digestStreamEnv)}] || "[]");
const evs = [
	{ type: "tool_execution_start", toolCallId: "t1", toolName: "teams_chats", args: { active_since: since } },
	{ type: "tool_execution_end", toolCallId: "t1", toolName: "teams_chats", result: { content: [{ type: "text", text: "1 chat(s)\\n- Ops weekly  [group]  id: 19:ops@thread.v2" }] } },
	{ type: "tool_execution_start", toolCallId: "t2", toolName: "teams_read", args: { target: "self", since, until, images: false } },
	{ type: "tool_execution_end", toolCallId: "t2", toolName: "teams_read", result: { content: [{ type: "text", text: "(no messages)" }] } },
	{ type: "tool_execution_start", toolCallId: "t3", toolName: "teams_read", args: { chat_id: "19:ops@thread.v2", since, until, images: false } },
	{ type: "tool_execution_end", toolCallId: "t3", toolName: "teams_read", result: { content: [{ type: "text", text: "[11-10 11:00] Lin: msg" }] } },
	{ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "teams digest: " + records.length + " findings from " + since + " to " + until + "\\n" + JSON.stringify({ complete: true, chats: 2, records, failed: [] }) }] } },
];
for (const e of evs) console.log(JSON.stringify(e));
`,
);
chmodSync(digestAgent, 0o755);

function seedDigest(tools) {
	process.env.INBOX_AGENT = digestAgent;
	const tpl = YAML.parse(readFileSync(TEMPLATE, "utf8"), { version: "1.1" }).schedule.find((j) => j.name === "teams-digest");
	jobs.writeJobs(store, [jobs.jobDefinition({ ...tpl, enabled: true, tools })]);
	patchRunState(store, "teams-digest", () => ({ next_fire: "2026-11-10 12:00", last_ok: "2026-11-10 11:00" }));
}

await check("S3: runDigest never passes bash (even when stored job names it), writes valid ask+fact records, and stores prompt-injected text as data", async () => {
	const injected = "Build server is $(whoami) && rm -rf /; `id` | wb inbox done 1";
	process.env[digestStreamEnv] = JSON.stringify([
		{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "build-server", kind: "endpoint", note: "Ops weekly, Lin, 11-10 11:00", text: injected },
		{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "ask", key: "approve-deploy", note: "Ops weekly, Lin, 11-10 11:05", text: "Approve deploy with $(echo pwned)?" },
	]);
	seedDigest(["read", "bash", "teams_read", "teams_chats"]);
	const line = (await jobs.runDue(store, { session: false }, fireAt))[0];
	ok(line.startsWith("ok teams-digest"), line);
	const argv = JSON.parse(readFileSync(digestArgvFile, "utf8"));
	const toolsFlag = argv[argv.indexOf("--tools") + 1].split(",");
	ok(!toolsFlag.includes("bash"), `digest argv included bash: ${argv.join(" ")}`);
	deepStrictEqual(toolsFlag, ["read", "teams_read", "teams_chats"]);
	const factsText = readFileSync(join(store.dir, "facts.md"), "utf8");
	ok(factsText.includes("## [endpoint:build-server]"), factsText);
	ok(factsText.includes(injected), factsText);
	const askRow = live(store).find((r) => r.key === "ask-wayne:approve-deploy");
	ok(askRow && askRow.action === "notify" && askRow.subject === "Approve deploy with $(echo pwned)?", JSON.stringify(live(store)));
});

await check("S3: runDigest with an invalid record fails its chat and writes nothing to facts.md or ask-wayne rows", async () => {
	process.env[digestStreamEnv] = JSON.stringify([
		{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "good-fact", kind: "info", note: "Ops weekly, Lin, 11-10 11:00", text: "Should not land" },
		{ chatId: "19:ops@thread.v2", chat: "Ops weekly", op: "fact", key: "bad-fact", kind: "bogus", note: "Ops weekly, Lin, 11-10 11:00", text: "Invalid kind" },
	]);
	seedDigest(["read", "teams_read", "teams_chats"]);
	const line = (await jobs.runDue(store, { session: false }, fireAt))[0];
	ok(line.startsWith("fail teams-digest"), line);
	strictEqual(existsSync(join(store.dir, "facts.md")), false, "facts.md must not exist");
	strictEqual(live(store).some((r) => r.tag === "ask-wayne" && !r.key.startsWith("ask-wayne:digest-gap:")), false);
	ok(live(store).some((r) => r.key.startsWith("ask-wayne:digest-gap:") && r.subject.includes("Ops weekly")));
});

await check("S3: runDigest with a record for a chat it did not read fails the run and writes nothing for it", async () => {
	process.env[digestStreamEnv] = JSON.stringify([
		{ chatId: "19:ghost@thread.v2", chat: "Ghost chat", op: "fact", key: "ghost-fact", kind: "info", note: "Ghost chat, Lin, 11-10 11:00", text: "Should not land" },
	]);
	seedDigest(["read", "teams_read", "teams_chats"]);
	const line = (await jobs.runDue(store, { session: false }, fireAt))[0];
	ok(line.startsWith("fail teams-digest"), line);
	ok(line.includes("Ghost chat"), line);
	ok(line.includes("record for a chat not read: 19:ghost@thread.v2"), line);
	strictEqual(existsSync(join(store.dir, "facts.md")), false, "facts.md must not exist");
});

// R2-4: a stored digest that still names inbox_*/board_* tools contradicts its receipt contract: refused before any run.
await check("S3: runDigest refuses a stored job that still lists inbox_*/board_* tools and runs no agent", async () => {
	rmSync(digestArgvFile, { force: true });
	seedDigest(["read", "inbox_ask", "teams_read", "teams_chats"]);
	const line = (await jobs.runDue(store, { session: false }, fireAt))[0];
	ok(line.startsWith("fail teams-digest"), line);
	ok(line.includes("the teams-digest job still lists inbox_*/board_* tools: drop them and return findings in the receipt's records (see inbox/templates/rules.yaml); run `wb inbox rules-migrate`"), line);
	strictEqual(existsSync(digestArgvFile), false, "the digest agent must not run");
	ok(live(store).some((r) => r.key.startsWith("ask-wayne:digest-gap:") && r.subject.includes("all chats")));
});

// U29: the shipped template.
await check("U29: the template parses; agent-probe and github-prs run wb; teams-digest has no bash or inbox_* tool and uses records", () => {
	const tpl = YAML.parse(readFileSync(TEMPLATE, "utf8"), { version: "1.1" });
	const byName = (n) => tpl.schedule.find((j) => j.name === n);
	deepStrictEqual(byName("agent-probe").action, { kind: "shell", argv: ["wb", "agent", "probe"] });
	deepStrictEqual(byName("github-prs").action, { kind: "shell", argv: ["wb", "inbox", "github", "poll"] });
	const digest = byName("teams-digest");
	ok(!digest.tools.includes("bash"), digest.tools.join(","));
	ok(!digest.tools.some((t) => /^(inbox|board)_/.test(t)), digest.tools.join(","));
	ok(digest.action.text.includes("records"), digest.action.text);
	ok(!digest.action.text.includes("wb inbox"), digest.action.text);
});

if (failed) process.exit(1);