/**
 * When a watch card reaches the agent, offline: the omp extension API and fetch_teams.py are both faked, and the
 * tiny-model gate answers from pi-ai's faux provider.
 *
 * A self-chat note is the user's own. While the agent works, it must reach that turn at the next tool-call
 * boundary as a steer, the way an `omp:`/`pi:` prompt does, not wait until the turn ends. A card from another
 * chat quotes other people, so it starts a turn only when its chat's policy gate answers YES; on NO, with no
 * policy (no model call at all), or when the gate is missing, throws, or answers off-format, the card is
 * dropped: never sent to the agent, its ids completed in the cursor, the drop logged. Every delivered card
 * reaches the agent once, and each step is logged with its message ids.
 *
 * What omp does with a steered card on Esc is outside this fake; the throwaway-session smoke proves that.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Before the extension loads: a temp HOME and cache (teams.json, rules.yaml, the card log), and a uid of our own.
// The watch lease is an abstract socket named by uid and chat, so a live session watching 48:notes cannot refuse us.
const home = mkdtempSync(join(tmpdir(), "teams-delivery-"));
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
writeFileSync(join(home, "fetch_teams.py"), "# stand-in: pi.exec is faked\n");
writeFileSync(join(home, ".pi", "agent", "teams.json"), JSON.stringify({ backend: "script", script: join(home, "fetch_teams.py"), selfReply: false }));
process.env.HOME = home;
process.env.XDG_CACHE_HOME = join(home, ".cache");
process.env.WAYNE_INBOX_DIR = join(home, "inbox");
process.getuid = () => 0x7e570000 + (process.pid & 0xffff);
const { createJiti, PI } = await import("./host.mjs");

const ROOT = realpathSync(dirname(dirname(fileURLToPath(import.meta.url))));
const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});
const teams = await jiti.import(join(ROOT, "teams", "index.ts"), { default: true });
const { loadCursor } = await jiti.import(join(ROOT, "teams", "cursor-store.ts"));
// The same pi-ai module the extension imports: its completeSimple dispatches to this faux provider.
const { registerFauxProvider, fauxAssistantMessage } = await jiti.import("@earendil-works/pi-ai");
const faux = registerFauxProvider();
/** Every gate call's context, in order. */
const gateCalls = [];
/** The next gate call answers with `reply` (a faux assistant message). */
const gateAnswers = (reply) => faux.setResponses([(context) => (gateCalls.push(context), reply)]);

let failed = 0;
const check = (label, got, want) => {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
};

const GROUP = `19:delivery-${process.pid}@thread.v2`;
const notes = [{ id: "100", at: "2026-11-06T11:00:00Z", text: "before the watch" }];
const group = [{ sender: "Lin", at: "2026-11-06T11:00:00Z", mine: false, text: "before the watch" }];
const AMS = "https://us-api.asm.skype.com/v1/objects";
const PNG_BYTES = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
/** Every url the script was asked to download. */
const imageAsks = [];
const exec = async (_cmd, argv) => {
	const args = argv.slice(argv.findIndex((a) => a.endsWith(".py")) + 1);
	const json = (o) => ({ stdout: JSON.stringify(o), stderr: "", code: 0 });
	if (args[0] === "chats" && args.includes("--self")) {
		const since = args.includes("--since-id") ? Number(args[args.indexOf("--since-id") + 1]) : -1;
		return json({ messages: notes.filter((n) => Number(n.id) > since) });
	}
	if (args[0] === "chats" && args.includes("--list")) return json({ chats: [{ id: GROUP, label: "Release Sync", display: "Release Sync", chat_type: "group" }] });
	if (args[0] === "image") {
		const url = args[args.indexOf("--url") + 1];
		imageAsks.push(url);
		const kind = url.split("/").at(-3);
		if (kind === "broken") return { stdout: "", stderr: "boom", code: 1 };
		const file = join(home, `${kind}.bin`);
		const big = (n) => Buffer.concat([PNG_BYTES, Buffer.alloc(n)]);
		writeFileSync(file, { ok: PNG_BYTES, text: Buffer.from("TOKEN=x"), huge: big(21 * 1024 * 1024), big: big(6 * 1024 * 1024) }[kind]);
		return json({ path: file });
	}
	if (args[0] === "chats") return json({ messages: group });
	return json({ unread_chats: 0, items: [] });
};

const tools = {};
const handlers = {};
/** Every pi.sendMessage call: the card and its delivery options. */
const sent = [];
/** Every pi.sendUserMessage call: an omp:/pi: command sent as a prompt. */
const prompts = [];
await teams({
	registerTool: (t) => (tools[t.name] = t),
	registerCommand: () => {},
	registerShortcut: () => {},
	on: (ev, h) => (handlers[ev] = h),
	exec,
	sendUserMessage: (m, o) => prompts.push({ m, o }),
	sendMessage: (m, o) => sent.push({ m, o }),
});
let idle = true;
const ctx = {
	hasUI: false,
	cwd: "/tmp",
	isIdle: () => idle,
	sessionManager: { getSessionId: () => "delivery-session" },
	ui: { theme: { fg: (_c, s) => s }, setStatus: () => {}, notify: (text, level) => notices.push({ text, level }) },
	// omp's model facade: `@tiny` is the configured tiny role.
	models: { resolve: (spec) => (spec === "@tiny" ? faux.getModel() : undefined) },
	modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "faux-key" }) },
};
/** Every ui.notify call. */
const notices = [];
// The watch poll runs on an interval; capture its callback and fire it by hand.
const realSetInterval = globalThis.setInterval;
let pollFn;
globalThis.setInterval = (fn) => {
	pollFn = fn;
	return realSetInterval(() => {}, 1 << 30);
};
const tick = () => new Promise((r) => setTimeout(r, 20));
const poll = async () => {
	pollFn();
	await tick();
};
const watch = (params) => tools.teams_watch.execute("w", params, null, null, ctx).then((r) => r.content[0].text);
/** A group message id is settled once the cursor's done list or watermark is past it. */
const settled = (id) => {
	const c = loadCursor(GROUP);
	return !!c && (c.done.includes(id) || c.watermark >= id);
};
await watch({ action: "start", chat_id: "48:notes" });
await watch({ action: "start", chat_id: GROUP });
await poll();
check("history already there is not news", sent.length, 0);

const notesIn = (s) => s.m.content.match(/note-\d/g) ?? [];
/** How many times each self-chat note reached the agent, over every card sent. */
const noteCounts = () => Object.fromEntries(["note-1", "note-2", "note-3"].map((n) => [n, sent.flatMap(notesIn).filter((x) => x === n).length]));

console.log("== the agent is busy (a long tool call): a self-chat note is steered in at once ==");
idle = false;
notes.push({ id: "101", at: "2026-11-06T11:01:00Z", text: "note-1" });
await poll();
check("one card, with no turn end", sent.length, 1);
check("it steers the running turn and would start one if the turn just ended", sent[0]?.o, { triggerTurn: true, deliverAs: "steer" });
check("it carries the note", notesIn(sent[0] ?? { m: { content: "" } }), ["note-1"]);
check("its details name the message id", sent[0]?.m.details.ids, ["101"]);

console.log("\n== another chat's card without a policy is dropped, never sent, and its id settled ==");
group.push({ sender: "Lin", at: "2026-11-06T11:02:00Z", mine: false, text: "group-1" });
await poll();
check("not sent: dropped", sent.length, 1);
check("no gate call for a chat with no policy", gateCalls.length, 0);
check("its id is settled in the cursor", settled("2026-11-06T11:02:00Z"), true);

console.log("\n== two notes in one poll: one card, steered ==");
notes.push({ id: "102", at: "2026-11-06T11:03:00Z", text: "note-2" }, { id: "103", at: "2026-11-06T11:03:05Z", text: "note-3" });
await poll();
check("a second card", sent.length, 2);
check("steered", sent[1]?.o?.deliverAs, "steer");

console.log("\n== the turn ends: the dropped group card never follows ==");
idle = true;
await handlers.agent_end({}, ctx);
await tick();
check("no group card at idle", sent.length, 2);
await poll();
check("a later poll sends nothing", sent.length, 2);
check("each note reached the agent exactly once", noteCounts(), { "note-1": 1, "note-2": 1, "note-3": 1 });

const POLICY = "Inject when: a message @-mentions me and asks for something. Ignore when: everything else.";
await watch({ action: "start", chat_id: GROUP, policy: POLICY });
const groupCard = () => sent.at(-1)?.m.details.chatId === GROUP;

console.log("\n== a policy, and the gate says YES: the card starts a turn ==");
gateAnswers(fauxAssistantMessage("YES"));
group.push({ sender: "Lin", at: "2026-11-06T11:04:00Z", mine: false, mentions_me: true, text: "group-yes: can you check the build?" });
await poll();
check("one gate call", gateCalls.length, 1);
// The faux provider sees the transcript: the system prompt as its first message, then the user turn.
const text = (c) => (typeof c === "string" ? c : (c ?? []).map((p) => p.text ?? "").join(""));
const said = (role) => (gateCalls[0]?.messages ?? []).filter((m) => m.role === role).map((m) => text(m.content)).join("\n");
check("the policy is the system prompt", said("system").includes(POLICY), true);
const asked = said("user");
check("the message goes in as JSON data, with the @you flag from Teams", [asked.includes('"text": "group-yes: can you check the build?"'), asked.includes('"mentions_user": true')], [true, true]);
check("the policy is not in the user turn", asked.includes(POLICY), false);
check("sent with a turn", [sent.length, groupCard(), sent.at(-1)?.o], [3, true, { triggerTurn: true }]);

console.log("\n== the gate says NO: the card is dropped, never sent, never re-gated ==");
gateAnswers(fauxAssistantMessage("NO"));
group.push({ sender: "Mei", at: "2026-11-06T11:05:00Z", mine: false, text: "group-no: lively in here" });
await poll();
const gatesAfterNo = gateCalls.length;
check("no card sent", sent.length, 3);
check("its id is settled in the cursor", settled("2026-11-06T11:05:00Z"), true);
await poll();
check("a second poll does not re-gate or send", [gateCalls.length, sent.length], [gatesAfterNo, 3]);

console.log("\n== NO while the agent is busy: dropped at once, nothing held for idle ==");
idle = false;
gateAnswers(fauxAssistantMessage("NO"));
group.push({ sender: "Mei", at: "2026-11-06T11:06:00Z", mine: false, text: "group-no-busy" });
await poll();
check("dropped, not held", sent.length, 3);
idle = true;
await handlers.agent_end({}, ctx);
await tick();
check("nothing follows at idle", sent.length, 3);

console.log("\n== at idle, a dropped group card goes nowhere; the note's turn is the only card ==");
idle = false;
gateAnswers(fauxAssistantMessage("NO"));
group.push({ sender: "Mei", at: "2026-11-06T11:07:00Z", mine: false, text: "group-no-held" });
await poll();
idle = true;
notes.push({ id: "104", at: "2026-11-06T11:07:30Z", text: "note-4" });
await poll();
check("only the note's turn", sent.slice(3).map((s) => [s.m.details.chatId, s.o]), [
	["48:notes", { triggerTurn: true }],
]);

console.log("\n== the agent's own card in the self-chat is not news: no echo loop ==");
{
	const { buildCard, cardText } = await jiti.import(join(ROOT, "teams", "card.ts"));
	const before = sent.length;
	const card = buildCard({ title: "Ship?", text: "pick one", decision: { question: "Which?", options: [{ label: "a" }, { label: "b" }], recommended: 0 } });
	// The text the self-chat read gives a card (skype.ts projects properties.cards through cardText).
	notes.push({ id: "104.5", at: "2026-11-06T11:07:45Z", text: cardText(card) });
	await poll();
	check("no card, no turn for the agent's own card", [sent.length - before, prompts.length], [0, 0]);
}

console.log("\n== the gate fails or answers off-format: warn, and drop the card ==");
gateAnswers(fauxAssistantMessage("", { stopReason: "error", errorMessage: "gateway 503" }));
group.push({ sender: "Lin", at: "2026-11-06T11:08:00Z", mine: false, text: "group-error" });
await poll();
check("an error drops the card, nothing sent", [sent.length, settled("2026-11-06T11:08:00Z")], [4, true]);
check("and warns", notices.some((n) => n.level === "warning" && n.text.includes("policy check failed")), true);
gateAnswers(fauxAssistantMessage("Sure, YES."));
group.push({ sender: "Lin", at: "2026-11-06T11:09:00Z", mine: false, text: "group-offformat" });
await poll();
check("an answer that is not exactly YES or NO drops the card", [sent.length, settled("2026-11-06T11:09:00Z")], [4, true]);
check("and warns for the new reason", notices.filter((n) => n.level === "warning" && n.text.includes("policy check failed")).length, 2);

console.log("\n== an omp: command waits for the poll's gates so hand-offs run after watchInFlight clears ==");
let releaseGate;
faux.setResponses([(context) => (gateCalls.push(context), new Promise((r) => (releaseGate = () => r(fauxAssistantMessage("NO")))))]);
const gatesBefore = gateCalls.length;
const sentBefore = sent.length;
notes.push({ id: "105", at: "2026-11-06T11:09:30Z", text: "omp: rerun build 412" });
group.push({ sender: "Mei", at: "2026-11-06T11:09:40Z", mine: false, text: "group-slow-gate" });
await poll();
check("the gate on the group chat is still waiting", [gateCalls.length - gatesBefore, typeof releaseGate, sent.length - sentBefore], [1, "function", 0]);
check("my command waits until the poll gates settle", prompts.map((p) => p.m), []);
releaseGate();
await tick();
check("the group card is dropped once its gate answers NO", [sent.length - sentBefore, settled("2026-11-06T11:09:40Z")], [0, true]);
check("my command reaches the agent once the poll finishes", prompts.map((p) => ({ m: p.m, o: p.o })), [{ m: "[Teams self-chat instruction]\nrerun build 412", o: undefined }]);

console.log("\n== every card step is logged with its message ids ==");
// The host echoes each card as a message once it is in the conversation.
for (const s of sent) await handlers.message_end({ message: { role: "custom", customType: "teams-watch", content: s.m.content, details: s.m.details } }, ctx);
idle = false;
gateAnswers(fauxAssistantMessage("YES"));
group.push({ sender: "Lin", at: "2026-11-06T11:10:00Z", mine: false, text: "group-dropped" });
await poll();
await handlers.session_switch({}, ctx); // /new while that card is held: it goes with the old session
const log = readFileSync(join(home, ".cache", "pi", "teams-watch.log"), "utf8")
	.trim()
	.split("\n")
	.map((l) => JSON.parse(l));
const steps = (id) => log.filter((e) => e.ids.includes(id)).map((e) => e.event);
const entry = (event, id) => log.find((e) => e.event === event && e.ids.includes(id));
check("a steered note: queued, flushed, delivered", steps("101"), ["queued", "flushed", "delivered"]);
check("a no-policy group message: dropped, never queued", steps("2026-11-06T11:02:00Z"), ["dropped"]);
check("a card dropped with its session: queued, dropped", steps("2026-11-06T11:10:00Z"), ["queued", "dropped"]);
check("a flush says how it went in", ["101", "2026-11-06T11:04:00Z"].map((id) => entry("flushed", id)?.how), ["steer", "turn"]);
check("a queued card says what the gate did", entry("queued", "2026-11-06T11:04:00Z")?.gate?.split(" ")[0], "YES");
check("a dropped card says why", [entry("dropped", "2026-11-06T11:02:00Z")?.gate, entry("dropped", "2026-11-06T11:05:00Z")?.gate?.split(" ")[0], entry("dropped", "2026-11-06T11:10:00Z")?.reason], ["no policy", "NO", "watch stopped"]);

console.log("\n== a note with a picture: the card carries the picture itself, and where it was saved ==");
{
	idle = true;
	await watch({ action: "start", chat_id: "48:notes" });
	await poll();
	const before = sent.length;
	notes.push({ id: "200", at: "2026-11-06T12:00:00Z", text: "[image]\nwhy is this need-me", images: [`${AMS}/ok/views/imgo`] });
	await poll();
	const card = sent[before]?.m;
	const parts = Array.isArray(card?.content) ? card.content : [];
	const text = parts.filter((p) => p.type === "text").map((p) => p.text).join("\n");
	check("one card, as text and image parts", [sent.length - before, parts.map((p) => p.type)], [1, ["text", "image"]]);
	check("the image part is the picture", [parts[1]?.mimeType, parts[1]?.data], ["image/png", PNG_BYTES.toString("base64")]);
	const saved = text.match(/image 1 saved: (\S+)\]/)?.[1] ?? "";
	check("a local path line, inside the untrusted block", /<untrusted-teams-content>[\s\S]*image 1 saved: [\s\S]*<\/untrusted-teams-content>/.test(text), true);
	check("the file there is the picture", saved ? readFileSync(saved).equals(PNG_BYTES) : false, true);
	check("the backend was asked for that url", imageAsks.at(-1), `${AMS}/ok/views/imgo`);

	console.log("\n== pictures that cannot be fetched, are not pictures, or are too big: said in the card, and warned ==");
	const n = sent.length;
	notes.push({ id: "201", at: "2026-11-06T12:01:00Z", text: "[image]", images: ["broken", "text", "huge", "big"].map((k) => `${AMS}/${k}/views/imgo`) });
	await poll();
	const failedCard = sent[n]?.m;
	const failedParts = Array.isArray(failedCard?.content) ? failedCard.content : [{ type: "text", text: failedCard?.content ?? "" }];
	const failedText = failedParts.map((p) => p.text ?? "").join("\n");
	check("the card still goes in", sent.length - n, 1);
	check("a failed download is a line, not silence", /\[image 1: download failed: [^\]]*exit 1/.test(failedText), true);
	check("a file that is not a picture is refused", /\[image 2: download failed: not a PNG, JPEG, GIF or WebP image\]/.test(failedText), true);
	check("a picture past the download cap is refused", /\[image 3: download failed: \d+ bytes, more than \d+\]/.test(failedText), true);
	check("one too big to attach is saved, and says so", /\[image 4 saved: \S+ — \d+ bytes, too large to attach; open the file\]/.test(failedText), true);
	check("no image parts for any of them", failedParts.some((p) => p.type === "image"), false);
	check("each failure warned", notices.filter((x) => x.level === "warning" && /download failed/.test(x.text)).length, 3);
}

console.log("\n== teams_watch rejects a new ambiguous policy but resumes an exact legacy policy from rules.yaml ==");
{
	const before = tools.teams_watch.description;
	check("the tool description names both sides", before.includes("Inject when:") && before.includes("Ignore when:") && before.includes("注入条件"), true);
	const param = tools.teams_watch.parameters.properties.policy.description;
	check("the policy parameter names the template and the empty drop rule", param.includes("Inject when:") && param.includes('Empty string'), true);
	let rejected = "";
	try {
		await watch({ action: "start", chat_id: GROUP, policy: "summarize only" });
	} catch (e) {
		rejected = e.message;
	}
	check("free text is rejected and names the missing sides", /Missing Inject when: and Ignore when:/.test(rejected), true);
	let half = "";
	try {
		await watch({ action: "start", chat_id: GROUP, policy: "Inject when: a direct ask." });
	} catch (e) {
		half = e.message;
	}
	check("one side is rejected", /Missing Ignore when:/.test(half), true);
	const kept = await watch({ action: "start", chat_id: GROUP, policy: "Inject when: a direct ask. Ignore when: chatter." });
	check("a two-sided policy is accepted", kept.includes("Policy: Inject when:"), true);
	const legacy = "monitor this chat and summarize only";
	const RULES = join(process.env.WAYNE_INBOX_DIR, "rules.yaml");
	writeFileSync(RULES, `teams_watch:\n  chats:\n    - { chat: 'Release Sync', chat_id: '${GROUP}', policy: '${legacy}' }\n  channels: []\n`);
	const resumed = await watch({ action: "start", chat_id: GROUP, policy: legacy });
	check("an exact saved legacy policy resumes through the tool", resumed.includes(`policy set to: ${legacy}`), true);
	let changed = "";
	try {
		await watch({ action: "start", chat_id: GROUP, policy: "a different ambiguous policy" });
	} catch (e) {
		changed = e.message;
	}
	check("a changed legacy policy is still rejected", /Missing Inject when: and Ignore when:/.test(changed), true);
	let mixed = "";
	try {
		await watch({ action: "start", team_id: "team-1", channel_id: "channel-1", chat: "self", policy: "ambiguous mixed target" });
	} catch (e) {
		mixed = e.message;
	}
	check("channel IDs cannot hide behind a self-chat name", /Missing Inject when: and Ignore when:/.test(mixed), true);
	const cleared = await watch({ action: "start", chat_id: GROUP, policy: "" });
	check("an empty policy is accepted and clears it", cleared.includes("policy cleared"), true);
	const self = await watch({ action: "start", chat_id: "48:notes", policy: "self chat accept no pi" });
	check("the self-chat keeps a free-text policy", self.includes("self chat accept no pi"), true);
}

console.log(failed === 0 ? "\nall ok" : `\nFAIL ${failed}`);
process.exit(failed === 0 ? 0 : 1);
