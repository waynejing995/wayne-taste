/**
 * A picture sent as a file (a PNG dragged into a chat, not pasted) is a picture too: the watch card and teams_read
 * attach it as an image part with its saved path, the same as a pasted one. Its bytes come through the share
 * (/shares/{id}/driveItem) with the Graph token, the size is capped and the type sniffed; a file that is not a picture
 * by name is never fetched, and one that fails says why.
 *
 * End to end on the Graph backend: the extension loads with fetch and the token stubbed. Synthetic data only.
 */
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// Before the extension loads: a temp HOME and cache (no teams.json: the Graph backend), and a uid of our own, so the
// watch's socket names never meet a live session's.
const home = mkdtempSync(join(tmpdir(), "teams-attachments-"));
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
process.env.HOME = home;
process.env.XDG_CACHE_HOME = join(home, ".cache");
process.env.WAYNE_INBOX_DIR = join(home, "inbox");
process.getuid = () => 0x7e580000 + (process.pid & 0xffff);
mkdirSync(join(home, ".cache", "pi", "teams-auth"), { recursive: true });
writeFileSync(join(home, ".cache", "pi", "teams-auth", "identity.json"), JSON.stringify({ displayName: "Synthetic Self", upn: "self@contoso.test", oid: "oid-self", tid: "tid-1" }));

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
const auth = await jiti.import(join(ROOT, "core", "auth.ts"));
const { shareId } = await jiti.import(join(ROOT, "core", "shares.ts"));
const teams = await jiti.import(join(ROOT, "teams", "index.ts"), { default: true });
const { registerFauxProvider, fauxAssistantMessage } = await jiti.import("@earendil-works/pi-ai");
const faux = registerFauxProvider();

let failed = 0;
const check = (label, got, want) => {
	const ok = JSON.stringify(got) === JSON.stringify(want);
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"} ${label}${ok ? "" : ` (got ${JSON.stringify(got)}, want ${JSON.stringify(want)})`}`);
};

const GRAPH = "https://graph.microsoft.com/v1.0";
const GROUP = "19:attachments@thread.v2";
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const FILES = "https://contoso.sharepoint.com/personal/lin_contoso_test/Documents/Microsoft%20Teams%20Chat%20Files";
/** The share behind each file: what driveItem says, and its bytes. */
const shares = {
	[`${FILES}/shot.png`]: { item: { name: "shot.png", size: PNG.length, file: { mimeType: "image/png" } }, bytes: PNG },
	[`${FILES}/fake.png`]: { item: { name: "fake.png", size: 7, file: { mimeType: "image/png" } }, bytes: Buffer.from("TOKEN=x") },
	// driveItem says 16 bytes; the content is endless. Only the byte stream can catch it.
	[`${FILES}/liar.png`]: { item: { name: "liar.png", size: 16, file: { mimeType: "image/png" } }, endless: true },
	[`${FILES}/notes.pdf`]: { item: { name: "notes.pdf", size: 3, file: { mimeType: "application/pdf" } }, bytes: Buffer.from("pdf") },
};
const byShare = Object.fromEntries(Object.entries(shares).map(([url, s]) => [shareId(url), { url, ...s }]));

/** The chat, newest first as Graph returns it. */
const chat = [];
const message = (id, at, attachments) => ({
	id,
	createdDateTime: at,
	messageType: "message",
	from: { user: { id: "oid-lin", displayName: "Lin" } },
	body: { contentType: "html", content: attachments.map((a) => `<attachment id="${a.id}"></attachment>`).join("") },
	attachments,
});
const file = (id, name) => ({ id, contentType: "reference", name, contentUrl: `${FILES}/${name}` });

let liarRead = 0;
let liarCancelled = false;
const assert_never = () => {
	throw new Error("the endless share was buffered whole");
};
/** Every share fetched, by its file name. */
const fetched = [];
const reply = (status, body) => {
	const bytes = Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body));
	return { status, text: async () => bytes.toString("utf8"), arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) };
};
globalThis.fetch = async (url) => {
	const u = String(url);
	if (u.startsWith(`${GRAPH}/me/chats`)) return reply(200, { value: [] });
	if (u.startsWith(`${GRAPH}/chats/${GROUP}/messages`)) return reply(200, { value: chat });
	const m = u.match(/\/shares\/([^/]+)\/driveItem(\/content)?$/);
	if (m && byShare[m[1]]) {
		const s = byShare[m[1]];
		if (!m[2]) return reply(200, s.item);
		fetched.push(s.item.name);
		if (s.endless) {
			// 1 MiB chunks, made only as they are read: what was pulled is what a download buffered.
			const chunk = Buffer.concat([PNG, Buffer.alloc(1024 * 1024 - PNG.length)]);
			const body = new ReadableStream({ pull: (c) => ((liarRead += chunk.length), c.enqueue(chunk)), cancel: () => void (liarCancelled = true) });
			return { status: 200, body: { getReader: () => body.getReader() }, text: async () => "", arrayBuffer: async () => assert_never() };
		}
		return reply(200, s.bytes);
	}
	return reply(404, { error: { code: "itemNotFound", message: u } });
};
auth.getToken = async () => "SYNTHETIC-TOKEN";

const tools = {};
const sent = [];
await teams({
	registerTool: (t) => (tools[t.name] = t),
	registerCommand: () => {},
	registerShortcut: () => {},
	on: () => {},
	exec: async () => {
		throw new Error("the graph backend shelled out");
	},
	sendUserMessage: () => {},
	sendMessage: (m, o) => sent.push({ m, o }),
});
const notices = [];
const ctx = {
	hasUI: false,
	cwd: "/tmp",
	isIdle: () => true,
	sessionManager: { getSessionId: () => "attachments-session" },
	ui: { theme: { fg: (_c, s) => s }, setStatus: () => {}, notify: (text, level) => notices.push({ text, level }) },
	models: { resolve: (spec) => (spec === "@tiny" ? faux.getModel() : undefined) },
	modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "faux-key" }) },
};
const realSetInterval = globalThis.setInterval;
let pollFn;
globalThis.setInterval = (fn) => {
	pollFn = fn;
	return realSetInterval(() => {}, 1 << 30);
};
const poll = async () => {
	pollFn();
	await new Promise((r) => setTimeout(r, 50));
};
const texts = (content) => (Array.isArray(content) ? content : [{ type: "text", text: content }]).filter((p) => p.type === "text").map((p) => p.text).join("\n");
const images = (content) => (Array.isArray(content) ? content : []).filter((p) => p.type === "image");

console.log("== a watched chat: a PNG sent as a file arrives as a picture ==");
{
	faux.setResponses([fauxAssistantMessage("YES")]);
	await tools.teams_watch.execute("w", { action: "start", chat_id: GROUP, policy: "Inject when: a picture arrives. Ignore when: a message with no picture." }, null, null, ctx);
	chat.unshift(message("1", "2026-11-12T08:00:00Z", [file("a1", "shot.png"), file("a2", "notes.pdf")]));
	await poll();
	const card = sent.at(-1)?.m;
	check("one card", sent.length, 1);
	check("with the picture as an image part", images(card?.content).map((p) => [p.mimeType, p.data]), [["image/png", PNG.toString("base64")]]);
	const text = texts(card?.content);
	const saved = text.match(/image 1 saved: (\S+)\]/)?.[1] ?? "";
	check("its saved path, inside the untrusted block", /<untrusted-teams-content>[\s\S]*image 1 saved: [\s\S]*<\/untrusted-teams-content>/.test(text), true);
	check("the file there is the picture", saved ? readFileSync(saved).equals(PNG) : false, true);
	check("the file line is still there for teams_download", text.includes("notes.pdf"), true);
	check("a file that is not a picture by name is not fetched", fetched, ["shot.png"]);
	await tools.teams_watch.execute("w", { action: "stop", chat_id: GROUP }, null, null, ctx);
}

console.log("\n== teams_read: the same, and a file named .png that is not one says so ==");
{
	chat.unshift(message("2", "2026-11-12T08:05:00Z", [file("b1", "fake.png")]));
	fetched.length = 0;
	const r = await tools.teams_read.execute("r", { target: "chat", chat_id: GROUP, limit: 5 }, null, null, ctx);
	const text = texts(r.content);
	check("the picture is an image part", images(r.content).map((p) => p.data), [PNG.toString("base64")]);
	check("with its saved path", /\[image 1 saved: \S+\]/.test(text), true);
	check("a .png that is not a picture is refused, with the reason", /\[image 2: download failed: not a PNG, JPEG, GIF or WebP image\]/.test(text), true);
	check("only the pictures were fetched", fetched.sort(), ["fake.png", "shot.png"]);
	const off = await tools.teams_read.execute("r", { target: "chat", chat_id: GROUP, limit: 5, images: false }, null, null, ctx);
	check("images: false fetches nothing", images(off.content).length, 0);
}

console.log("\n== a picture file whose size Graph under-reports is cut off while it streams ==");
{
	chat.unshift(message("3", "2026-11-12T08:10:00Z", [file("c1", "liar.png")]));
	const r = await tools.teams_read.execute("r", { target: "chat", chat_id: GROUP, limit: 1 }, null, null, ctx);
	const text = texts(r.content);
	check("it says the download failed, over the cap", /\[image 1: download failed: [^\]]*over 20 MB/.test(text), true);
	check("the stream was cancelled", liarCancelled, true);
	check("no more than the cap plus one chunk was read", liarRead <= 21 * 1024 * 1024 + 1024 * 1024, true);
	check("no image part", images(r.content).length, 0);
}

console.log("\n== one bad attachment keeps the message text ==");
{
	const bad = message("4", "2026-11-12T08:11:00Z", [file("bad", "note.txt")]);
	bad.body = { contentType: "text", content: "the text remains" };
	bad.attachments = { map() { throw new Error("bad attachment"); } };
	chat.unshift(bad);
	const r = await tools.teams_read.execute("r", { target: "chat", chat_id: GROUP, limit: 1 }, null, null, ctx);
	const text = texts(r.content);
	check("the message text survives", text.includes("the text remains"), true);
	check("the attachment is marked unreadable", text.includes("[unreadable attachment]"), true);
}

for (const [label, content] of [["JSON null", "null"], ["malformed JSON", '{"messagePreview": "half']]) {
	console.log(`\n== a reply whose quoted content is ${label} keeps the message ==`);
	const quote = { id: "q1", contentType: "messageReference", content };
	const reply = message("5", "2026-11-12T08:12:00Z", [quote, file("d1", "notes.pdf")]);
	reply.body = { contentType: "html", content: `<attachment id="q1"></attachment><p>please run the deploy</p><attachment id="d1"></attachment>` };
	chat.unshift(reply);
	const r = await tools.teams_read.execute("r", { target: "chat", chat_id: GROUP, limit: 1 }, null, null, ctx);
	chat.shift();
	const text = texts(r.content);
	check("the instruction survives", text.includes("please run the deploy"), true);
	check("the sender survives", text.includes("Lin"), true);
	const { htmlToMarkdown } = await jiti.import(join(ROOT, "teams", "markdown.ts"));
	const md = htmlToMarkdown(reply.body.content, reply.attachments);
	check("the quote is marked unreadable where it sits", md.includes("[unreadable attachment]"), true);
	check("not rendered as a quoted reply", md.includes("replying to"), false);
	check("the pane keeps the instruction and the file", md.includes("please run the deploy") && md.includes("notes.pdf"), true);
	check("the other attachment survives", text.includes("notes.pdf"), true);
	check("not the whole-message fallback", text.includes("(system)"), false);
}

console.log("\n== teams_send does not read a local path written as Markdown ==");
{
	const secret = join(home, "secret.png");
	writeFileSync(secret, PNG);
	const seen = [];
	const original = Object.getPrototypeOf(tools.teams_send).constructor;
	const backendModule = await jiti.import(join(ROOT, "teams", "graph-backend.ts"));
	const originalSend = backendModule.GraphBackend.prototype.send;
	backendModule.GraphBackend.prototype.send = async function (_target, message, _html, _mentions, images) {
		seen.push({ message, images });
	};
	try {
		await tools.teams_send.execute("send", { target: "self", message: `look ![secret](${secret})`, card: false }, null, null, ctx);
	} finally {
		backendModule.GraphBackend.prototype.send = originalSend;
	}
	check("the path stays text", seen[0]?.message.includes(secret), true);
	check("nothing is uploaded", seen[0]?.images ?? [], []);
	void original;
}

console.log("\n== teams_send lists uploaded image paths ==");
{
	const image = join(home, "shot.png");
	writeFileSync(image, PNG);
	const backendModule = await jiti.import(join(ROOT, "teams", "graph-backend.ts"));
	const originalSend = backendModule.GraphBackend.prototype.send;
	backendModule.GraphBackend.prototype.send = async () => {};
	try {
		const plain = await tools.teams_send.execute("send", { target: "self", message: "look", images: [image], card: false }, null, null, ctx);
		check("plain result lists the absolute path", texts(plain.content).includes(image), true);
		const card = await tools.teams_send.execute("send", { target: "self", message: "look", images: [image], card: true }, null, null, ctx);
		check("card result lists the absolute path", texts(card.content).includes(image), true);
	} finally {
		backendModule.GraphBackend.prototype.send = originalSend;
	}
}

console.log(failed === 0 ? "\nall ok" : `\nFAIL ${failed}`);
process.exit(failed === 0 ? 0 : 1);
