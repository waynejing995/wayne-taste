/**
 * The MCP server over an in-memory transport: the tool listing, a call round trip, argument validation, the sign-in
 * hint, image content, and the channel: who gets pushes, the saved watches it resumes or skips, and inbox cards.
 *
 *   unshare -rn bun mcp/tests/server.test.mjs
 *
 * Offline: the inbox and the token cache are temp directories, and fetch throws. Watch locks are abstract sockets,
 * per network namespace, so tests/run.mjs runs this under `unshare -rn`: a live session's locks are not in its way.
 */
import { deepStrictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "m365-mcp-test-"));
process.env.WAYNE_INBOX_DIR = join(tmp, "inbox");
process.env.XDG_CACHE_HOME = join(tmp, "cache");
process.env.HOME = tmp;
globalThis.fetch = async (url) => {
	throw new Error(`a test reached the network: ${url}`);
};

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer, mcpContent, requireLogin } = await import("../server.ts");
const { agentFooterText } = await import("../../teams/card.ts");
const { startChannel } = await import("../channel.ts");
const { claim, listOwners } = await import("../../teams/watch.ts");

let failed = 0;
const check = (label, fn) => {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}: ${e.message}`);
	}
};

async function connect(clientName, capabilities = {}) {
	const server = createServer();
	const [a, b] = InMemoryTransport.createLinkedPair();
	const client = new Client({ name: clientName, version: "0" }, { capabilities });
	const events = [];
	client.fallbackNotificationHandler = async (n) => void events.push(n);
	await server.connect(a);
	await client.connect(b);
	return { server, client, events };
}

const until = async (pred, ms = 5000) => {
	const end = Date.now() + ms;
	while (!pred() && Date.now() < end) await new Promise((r) => setTimeout(r, 50));
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rules = (chats, channels = []) =>
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "rules.yaml"), `teams_watch:\n  chats:\n${chats.map((c) => `    - { chat: '${c.chat}', chat_id: '${c.id}', policy: '' }\n`).join("") || "    []\n"}  channels:\n${channels.map((c) => `    - { channel: '${c.channel}', team_id: '${c.team_id}', channel_id: '${c.channel_id}', mode: '${c.mode ?? "shared"}', policy: '' }\n`).join("") || "    []\n"}`);
/** Another session's lock on `chatId`: a lease held in this process under a pid that is not ours. */
const holdAs = async (chatId, pid) => {
	const claimed = await claim({ chatId, label: chatId, pid, sessionId: `other-${pid}`, cwd: "/elsewhere", since: new Date().toISOString() });
	if (!("lease" in claimed)) throw new Error(`could not hold ${chatId}`);
	return claimed.lease;
};
const ownerOf = async (chatId) => (await listOwners()).find((o) => o.chatId === chatId);
const text = (r) => (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");
mkdirSync(process.env.WAYNE_INBOX_DIR, { recursive: true });
rules([]);

// ── Tools ───────────────────────────────────────────────────────────────────
{
	const { client, server } = await connect("test");
	const { tools } = await client.listTools();
	const names = tools.map((t) => t.name);
	check("lists every teams_* tool", () =>
		deepStrictEqual(names.filter((n) => n.startsWith("teams_")).sort(), ["teams_board", "teams_channels", "teams_chats", "teams_download", "teams_edit", "teams_people", "teams_react", "teams_read", "teams_send", "teams_transcript", "teams_unread", "teams_watch"]),
	);
	const props = (name) => Object.keys(tools.find((t) => t.name === name).inputSchema.properties);
	check("teams_edit takes a chat or channel address, the message id and the new body", () =>
		deepStrictEqual([props("teams_edit"), tools.find((t) => t.name === "teams_edit").inputSchema.required], [["chat_id", "team_id", "channel_id", "reply_to", "message_id", "message"], ["message_id", "message"]]),
	);
	check("teams_send takes files, teams_react a chat or channel, message and reaction", () =>
		deepStrictEqual([props("teams_send").includes("files"), props("teams_react"), tools.find((t) => t.name === "teams_react").inputSchema.required], [true, ["chat_id", "team_id", "channel_id", "reply_to", "message_id", "reaction", "remove"], ["message_id", "reaction"]]),
	);
	check("lists ten outlook_* tools", () => deepStrictEqual(names.filter((n) => n.startsWith("outlook_")).length, 10));
	check("lists zero inbox_* tools", () => deepStrictEqual(names.filter((n) => n.startsWith("inbox_")), []));
	check("every tool has an object input schema", () => deepStrictEqual(tools.filter((t) => t.inputSchema?.type !== "object").map((t) => t.name), []));
	check("claude/channel is always declared", () => deepStrictEqual(client.getServerCapabilities()?.experimental, { "claude/channel": {} }));
	check("the footer names the client from initialize", () => deepStrictEqual(agentFooterText(), "sent by test agent"));
	const read = tools.find((t) => t.name === "teams_read");
	const chats = tools.find((t) => t.name === "teams_chats");
	check("teams_read takes a since/until window and teams_chats active_since over MCP", () =>
		deepStrictEqual(["since" in read.inputSchema.properties, "until" in read.inputSchema.properties, "active_since" in chats.inputSchema.properties], [true, true, true]),
	);

	const unknown = await client.callTool({ name: "nope", arguments: {} });
	check("an unknown tool is an error", () => deepStrictEqual(unknown.isError, true));

	// No token cache in this HOME: the hint names omp, where the sign-in lives.
	const mail = await client.callTool({ name: "outlook_folders", arguments: {} });
	check("signed out: the error says to run /teams init in omp", () => deepStrictEqual([mail.isError, /run \/teams init in omp/.test(text(mail))], [true, true]));
	check("requireLogin fails loudly without a token cache", () => {
		let message = "";
		try {
			requireLogin();
		} catch (e) {
			message = e.message;
		}
		deepStrictEqual(/not signed in.*run \/teams init in omp/.test(message), true);
	});

	// "test" names no push support and advertises none: its watch cards would go nowhere.
	const watch = await client.callTool({ name: "teams_watch", arguments: { action: "start", chat_id: "48:notes" } });
	check("a client that cannot take pushes is refused teams_watch start", () =>
		deepStrictEqual([watch.isError, /cannot receive pushed events/.test(text(watch))], [true, true]),
	);
	await server.close();
}

// ── No environment variables ────────────────────────────────────────────────
{
	const root = dirname(dirname(new URL(import.meta.url).pathname));
	const files = ["server.ts", "channel.ts"].map((f) => join(root, f)).concat(join(dirname(root), "README.md"));
	check("no M365_ environment variable is read or documented", () => deepStrictEqual(files.filter((f) => /M365_/.test(readFileSync(f, "utf8"))), []));
}

// ── Images ──────────────────────────────────────────────────────────────────
{
	const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
	const kept = mcpContent([{ type: "text", text: "[image 1 saved: /tmp/x.png]" }, { type: "image", data: png, mimeType: "image/png" }]);
	check("an image with its own saved path is passed through", () => deepStrictEqual(kept.map((c) => c.type), ["text", "image"]));
	const saved = mcpContent([{ type: "text", text: "[photo.png]" }, { type: "image", data: png, mimeType: "image/png" }]);
	const path = /\[image saved: (.+)\]/.exec(saved[1]?.text ?? "")?.[1];
	check("an image without a file is saved and named by its path", () => deepStrictEqual([saved.map((c) => c.type), !!path && existsSync(path)], [["text", "text", "image"], true]));
}

// ── Saved watches: nothing at start; teams_watch start with no chat resumes them, a held chat skipped, never taken ──
{
	rules([
		{ chat: "self-chat", id: "48:notes" },
		{ chat: "Team", id: "19:team@thread.v2" },
		{ chat: "Busy", id: "19:busy@thread.v2" },
	]);
	const busy = await holdAs("19:busy@thread.v2", 999991);
	const started = [];
	const teams = { startWatch: async (_ctx, chatId) => (started.push(chatId), `Watching ${chatId}`), setWatchInterval: () => "", stopAllWatches: () => {} };
	const pushed = [];
	const channel = startChannel({ teams, context: {}, push: async (e) => void pushed.push(e.kind) });
	await sleep(300);
	check("a started channel claims nothing: no watch, no event", () => deepStrictEqual([started, pushed], [[], []]));
	const summary = await channel.resume();
	check("resume starts the saved chats, the self-chat included", () => deepStrictEqual(started.sort(), ["19:team@thread.v2", "48:notes"]));
	check("a chat another session holds is skipped and named with its holder", () =>
		deepStrictEqual([channel.held.map((h) => [h.chatId, h.owner.pid]), /Skipped "Busy": held by pid 999991/.test(summary)], [[["19:busy@thread.v2", 999991]], true]),
	);
	const still = (await ownerOf("19:busy@thread.v2"))?.pid;
	check("its lock stays with its holder", () => deepStrictEqual(still, 999991));
	channel.stop();

	// Through the server: a Claude Code client claims nothing on connect; teams_watch start {} resumes, list names the held chat.
	rules([{ chat: "Busy", id: "19:busy@thread.v2" }]);
	const { client, server, events } = await connect("claude-code");
	await sleep(300);
	const owners = (await listOwners()).filter((o) => o.pid === process.pid);
	check("a Claude Code client connecting claims nothing and gets no event", () => deepStrictEqual([owners, events.filter((e) => e.method === "notifications/claude/channel")], [[], []]));
	const resumed = await client.callTool({ name: "teams_watch", arguments: { action: "start" } });
	const list = await client.callTool({ name: "teams_watch", arguments: { action: "list" } });
	check("teams_watch start with no chat resumes the saved list, and list shows the held chat by pid", () =>
		deepStrictEqual([resumed.isError ?? false, /Skipped "Busy"/.test(text(resumed)), /Busy.*held by pid 999991/s.test(text(list))], [false, true, true]),
	);
	const { tools } = await client.listTools();
	check("teams_watch says it works only in an interactive dev-channel session", () =>
		deepStrictEqual(/--dangerously-load-development-channels server:m365/.test(tools.find((t) => t.name === "teams_watch").description), true),
	);
	await server.close();
	busy.close();
	rules([]);
}

// ── Saved channels: resumed with the chats; one held by another pid is skipped and named; start with channel_id starts the channel ──
{
	rules([{ chat: "self-chat", id: "48:notes" }], [
		{ channel: "General", team_id: "team-1", channel_id: "19:fake-channel@thread.skype", mode: "personal" },
		{ channel: "Held", team_id: "team-1", channel_id: "19:held@thread.skype", mode: "shared" },
	]);
	const heldChannel = await holdAs("channel:team-1/19:held@thread.skype", 999994);
	const startedChannels = [];
	const chanTeams = {
		startWatch: async (_ctx, chatId) => (startedChannels.push(chatId), `Watching ${chatId}`),
		startChannelWatch: async (_ctx, opts) => (startedChannels.push(`channel:${opts.teamId}/${opts.channelId}:${opts.mode}`), `Watching #General`),
		setWatchInterval: () => "",
		stopAllWatches: () => {},
	};
	const chanEvents = [];
	const direct = startChannel({ teams: chanTeams, context: {}, push: async (e) => void chanEvents.push(e.kind) });
	const channelSummary = await direct.resume();
	check("resume starts the saved channels with the chats, in their saved mode", () =>
		deepStrictEqual(startedChannels.sort(), ["48:notes", "channel:team-1/19:fake-channel@thread.skype:personal"]),
	);
	check("a channel another session holds is skipped and named with its holder", () =>
		deepStrictEqual([direct.held.map((hh) => [hh.chatId, hh.owner.pid]), /Skipped "#Held": held by pid 999994/.test(channelSummary)], [[["channel:team-1/19:held@thread.skype", 999994]], true]),
	);
	direct.stop();
	heldChannel.close();

	// Through the server: a held channel is named by resume and by list; start with channel_id starts the channel, not a resume.
	rules([], [{ channel: "Held", team_id: "team-1", channel_id: "19:held@thread.skype", mode: "shared" }]);
	const heldAgain = await holdAs("channel:team-1/19:held@thread.skype", 999995);
	const { client: chanClient, server: chanServer } = await connect("claude-code");
	const resumedChannels = await chanClient.callTool({ name: "teams_watch", arguments: { action: "start" } });
	const listChannels = await chanClient.callTool({ name: "teams_watch", arguments: { action: "list" } });
	check("teams_watch resume names the held channel, and so does list", () =>
		deepStrictEqual([resumedChannels.isError ?? false, /Skipped "#Held": held by pid 999995/.test(text(resumedChannels)), /#Held.*held by pid 999995/s.test(text(listChannels))], [false, true, true]),
	);
	const startOne = await chanClient.callTool({ name: "teams_watch", arguments: { action: "start", team_id: "team-1", channel_id: "19:fake-channel@thread.skype" } });
	check("start with channel_id starts that channel instead of resuming", () =>
		deepStrictEqual([startOne.isError, /not authenticated.*run \/teams init in omp/.test(text(startOne)), /Skipped/.test(text(startOne))], [true, true, false]),
	);
	await chanServer.close();
	heldAgain.close();
	rules([]);
}

rmSync(tmp, { recursive: true, force: true });
console.log(failed === 0 ? "\nall ok" : `\nFAIL ${failed}`);
process.exit(failed === 0 ? 0 : 1);
