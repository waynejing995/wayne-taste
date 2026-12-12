#!/usr/bin/env node
/**
 * Stands in for `omp -p --mode json` running the teams-digest prompt. It follows only what the prompt it is given
 * says, so a test passes only when the real prompt carries the real contract:
 * - it verifies `--tools` never includes `bash`;
 * - the window is the times after "`active_since`" and "`until`" in the prompt; no start, no teams_chats call;
 * - it reads the self-chat and the chats its teams_chats call lists, each with that `since` and `until`;
 * - it returns findings in `receipt.records`;
 * - its last line is the receipt the prompt's "for example {...}" shows, filled in; a prompt without one gets the
 *   prompt's own last instruction instead.
 * Outside `--mode json` it prints plain text, as omp does.
 */

const argv = process.argv.slice(2);
const prompt = argv.at(-1);
const mode = process.env.FAKE_DIGEST_MODE ?? "ok";
if (mode === "exit") {
	process.stderr.write("boom: no teams token\n");
	process.exit(1);
}
const toolsIdx = argv.indexOf("--tools");
if (toolsIdx >= 0 && (argv[toolsIdx + 1] ?? "").split(",").includes("bash")) {
	process.stderr.write(`unexpected bash tool in --tools: ${argv[toolsIdx + 1]}\n`);
	process.exit(2);
}
const json = argv.includes("--mode") && argv[argv.indexOf("--mode") + 1] === "json";
const since = /`active_since` (\d{4}-\d\d-\d\d \d\d:\d\d)/.exec(prompt)?.[1];
const until = /`until` (\d{4}-\d\d-\d\d \d\d:\d\d)/.exec(prompt)?.[1];
const window = until ? { since, until } : { since };
const events = [];
let n = 0;
function call(toolName, args, text, isError = false, details) {
	const toolCallId = `call-${++n}`;
	events.push({ type: "tool_execution_start", toolCallId, toolName, args });
	events.push({ type: "tool_execution_end", toolCallId, toolName, result: { content: [{ type: "text", text }], ...(details ? { details } : {}) }, ...(isError ? { isError } : {}) });
}
const failed = [];
const records = [];
if (since) {
	if (mode === "listelided" || mode === "listelidedskip") {
		const truncation = { direction: "middle", totalLines: 3, headRange: { start: 1, end: 1 }, tailRange: { start: 3, end: 3 }, elidedLines: 1, artifactId: "1" };
		call("teams_chats", { active_since: since }, "2 chat(s)\n[Showing lines 1-1 and 3-3 of 3; 1 middle lines elided. Read artifact://1 for full output]\n- Lin  [oneOnOne]  id: 19:lin@unq.gbl.spaces", false, { meta: { truncation } });
		if (mode === "listelided") call("read", { path: "artifact://1:2-2" }, "- Ops  [group]  id: 19:ops@thread.v2");
	} else call("teams_chats", { active_since: since }, "2 chat(s)\n- Ops  [group]  id: 19:ops@thread.v2\n- Lin  [oneOnOne]  id: 19:lin@unq.gbl.spaces");
	if (mode === "elided" || mode === "elidedskip" || mode === "rawone" || mode === "shortread" || mode === "rawafter" || mode === "wholeread" || mode === "wholeshort") {
		const truncation = { direction: "middle", totalLines: 1000, headRange: { start: 1, end: 40 }, tailRange: { start: 961, end: 1000 }, elidedLines: 920, artifactId: "0" };
		call("teams_read", { target: "self", ...window, images: false }, "self-chat (48:notes) — 300 message(s)\n[Showing lines 1-40 and 961-1000 of 1000; 920 middle lines elided. Read artifact://0 for full output]", false, { meta: { truncation } });
		const lines = (a, b) => Array.from({ length: b - a + 1 }, (_, i) => `[11-10 10:${String(i % 60).padStart(2, "0")}] me: line ${a + i}`).join("\n");
		if (mode === "elided" && /`read artifact:\/\/N:A-B`/.test(prompt)) {
			call("read", { path: "artifact://0:41-600" }, `${lines(41, 600)}\n\n[400 more lines in resource. Use :601 to continue]`);
			call("read", { path: "artifact://0:601-960" }, `${lines(601, 960)}\n\n[40 more lines in resource. Use :961 to continue]`);
		}
		if (mode === "rawone") call("read", { path: "artifact://0:raw:41" }, lines(41, 41));
		if (mode === "rawafter") call("read", { path: "artifact://0:41-960:raw" }, lines(41, 960));
		if (mode === "wholeread") call("read", { path: "artifact://0" }, lines(1, 1000));
		if (mode === "wholeshort") call("read", { path: "artifact://0" }, `${lines(1, 500)}\n\n[500 more lines in resource. Use :501 to continue]`);
		if (mode === "shortread") call("read", { path: "artifact://0:41-960" }, lines(41, 50));
	} else if (mode === "tailskip") {
		const truncation = { direction: "tail", totalLines: 1000, tailRange: { start: 961, end: 1000 }, artifactId: "0" };
		call("teams_read", { target: "self", ...window, images: false }, "[Showing lines 961-1000 of 1000. Read artifact://0 for full output]", false, { meta: { truncation } });
	} else call("teams_read", { target: "self", ...window, images: false }, "(no messages)");
	if (mode === "readfail") {
		call("teams_read", { chat_id: "19:ops@thread.v2", ...window, images: false }, "Graph 503 Service Unavailable", true);
		failed.push({ chat: "Ops", reason: "Graph 503" });
	} else if (mode === "shortwindow") {
		const short = new Date(new Date(since).getTime() + 60_000);
		call("teams_read", { chat_id: "19:ops@thread.v2", since, until: short.toISOString(), images: false }, "(no messages)");
	} else if (mode !== "lie") call("teams_read", { chat_id: "19:ops@thread.v2", ...window, images: false }, "[11-10 11:00] lin: build server is build.example.com");
	call("teams_read", { chat_id: "19:lin@unq.gbl.spaces", ...window, images: false }, "(no messages)");

	const baseFact = { chatId: "19:ops@thread.v2", chat: "Ops", op: "fact", key: "build-server", kind: "endpoint", note: "Ops, lin, 11-10 11:00", text: "The build server is build.example.com." };
	if (mode === "factfail") records.push({ ...baseFact, kind: "bogus" });
	else if (mode === "badop") records.push({ chatId: "19:ops@thread.v2", chat: "Ops", op: "shell", key: "build-server", note: "Ops, lin, 11-10 11:00", text: "t" });
	else if (mode === "badkey") records.push({ ...baseFact, key: "BAD KEY" });
	else if (mode === "emptytext") records.push({ chatId: "19:ops@thread.v2", chat: "Ops", op: "ask", key: "build-owner", note: "Ops, lin, 11-10 11:00", text: "   " });
	else if (mode === "toolong") records.push({ ...baseFact, text: "x".repeat(2001) });
	else if (mode === "ask") records.push({ chatId: "19:ops@thread.v2", chat: "Ops", op: "ask", key: "build-owner", note: "Ops, lin, 11-10 11:00", text: "Who owns the build server?" });
	else if (mode === "injected") records.push({ ...baseFact, text: "Server is $(whoami) && rm -rf /; `id` | wb inbox done 1" });
	else if (mode === "paraphrase") records.push({ ...baseFact, chat: "the weekly ops chat", note: "the weekly ops chat, lin, 11-10 11:00" });
	else if (mode === "selfid") records.push({ chatId: "48:notes", chat: "self-chat", op: "fact", key: "self-note", kind: "info", note: "self-chat, me, 11-10 11:00", text: "Noted in the self-chat." });
	else if (mode === "unknownid") records.push({ ...baseFact, chatId: "19:ghost@thread.v2", chat: "Ghost" });
	else records.push(baseFact);
}
const example = /for example (\{.*\})/.exec(prompt)?.[1];
let last;
if (example) {
	const receipt = JSON.parse(example);
	if ("complete" in receipt) receipt.complete = failed.length === 0;
	if ("chats" in receipt) receipt.chats = since ? 3 : 0;
	if ("records" in receipt) receipt.records = records;
	if ("failed" in receipt) receipt.failed = failed;
	last = JSON.stringify(receipt);
} else last = prompt.trim().split("\n").at(-1);
const text = `teams digest: ${records.length} findings from ${since} to ${until}\n${last}`;
if (!json) {
	console.log(text);
	process.exit(0);
}
events.push({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text }] } });
events.push({ type: "agent_end" });
for (const e of events) console.log(JSON.stringify(e));
