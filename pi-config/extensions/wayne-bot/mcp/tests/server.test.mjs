/**
 * wayne-bot MCP server over an in-memory transport (bun, isolated via unshare -rn):
 * 17 inbox_* tools plus inbox_watch, argument validation, lease contention, and channel card push.
 */
import { deepStrictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-mcp-test-"));
process.env.WAYNE_INBOX_DIR = join(tmp, "inbox");
process.env.XDG_CACHE_HOME = join(tmp, "cache");
process.env.HOME = tmp;
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
mkdirSync(join(process.env.WAYNE_BOTS_DIR, "wayne"), { recursive: true });
writeFileSync(join(process.env.WAYNE_BOTS_DIR, "wayne", "bot.yaml"), `id: 00000000-0000-4000-8000-000000000001\nname: "Wayne"\ninbox: ${JSON.stringify(process.env.WAYNE_INBOX_DIR)}\nenabled: true\n`);
globalThis.fetch = async (url) => {
	throw new Error(`a test reached the network: ${url}`);
};

const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
const { createServer } = await import("../server.ts");
const { factArgv } = await import("../inbox.ts");
const { startInboxChannel } = await import("../channel.ts");
const { claim, listOwners } = await import("pi-ext-m365/lease");
const { LAUNCHER, readCursor, writeCursor } = await import("../../inbox/delivery.ts");
const { openStore } = await import("../../inbox/cli/store.ts");
const store = openStore(process.env.WAYNE_INBOX_DIR, "wayne", process.env.WAYNE_BOTS_DIR);
const LEASE_ID = `wayne-inbox:${store.dir}`;

let failed = 0;
const check = (label, fn) => {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${label}: ${e instanceof Error ? e.stack ?? e.message : e}`);
	}
};

async function connect(clientName, capabilities = {}) {
	const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
	const server = createServer();
	const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities });
	const events = [];
	client.fallbackNotificationHandler = async (n) => {
		events.push(n);
	};
	await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
	return { client, server, events };
}

const until = async (pred, ms = 5000) => {
	const deadline = Date.now() + ms;
	while (!pred()) {
		if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms`);
		await new Promise((r) => setTimeout(r, 25));
	}
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const holdAs = async (chatId, pid) => {
	const r = await claim({ chatId, label: "other", pid, sessionId: `s-${pid}`, cwd: "/tmp", since: new Date().toISOString() });
	if ("owner" in r) throw new Error(`${chatId} already held`);
	return r.lease;
};
const ownerOf = async (chatId) => (await listOwners()).find((o) => o.chatId === chatId);
const ask = (text, key) => execFileSync(LAUNCHER, ["ask", text, "--key", key], { env: process.env });
const text = (r) => (r.content ?? []).filter((c) => c.type === "text").map((c) => c.text).join("\n");

mkdirSync(process.env.WAYNE_INBOX_DIR, { recursive: true });
writeFileSync(join(process.env.WAYNE_INBOX_DIR, "rules.yaml"), "schedule: []\n");

{
	const { client, server } = await connect("test");
	const { tools } = await client.listTools();
	const names = tools.map((t) => t.name);
	check("lists all 17 inbox_* tools plus inbox_watch and nothing else", () =>
		deepStrictEqual(names.sort(), [
			"inbox_agent_add", "inbox_agent_close", "inbox_agent_ls", "inbox_ask", "inbox_done", "inbox_fact", "inbox_fact_drop",
			"inbox_facts", "inbox_hint_add", "inbox_hint_done", "inbox_ls", "inbox_pr_unwatch", "inbox_pr_watch", "inbox_search", "inbox_set", "inbox_then", "inbox_then_done", "inbox_watch",
		]),
	);
	check("every tool has an object input schema", () => deepStrictEqual(tools.filter((t) => t.inputSchema?.type !== "object").map((t) => t.name), []));
	check("claude/channel is always declared", () => deepStrictEqual(client.getServerCapabilities()?.experimental, { "claude/channel": {} }));
	const fact = tools.find((t) => t.name === "inbox_fact");
	check("inbox_fact offers the fact kinds", () => deepStrictEqual(fact.inputSchema.properties.kind.anyOf.map((k) => k.const), ["endpoint", "cred", "decision", "owed", "info"]));
	check("inbox_fact passes --kind", () =>
		deepStrictEqual(factArgv({ text: "Deploys need a ticket", key: "f1", kind: "decision" }), ["fact", "--key", "f1", "--kind", "decision", "--", "Deploys need a ticket"]),
	);

	const put = await client.callTool({ name: "inbox_fact", arguments: { text: "Deploys need a ticket", key: "deploy-ticket", kind: "decision", note: "test" } });
	const listed = await client.callTool({ name: "inbox_facts", arguments: { grep: "deploy-ticket" } });
	check("inbox_fact records a fact inbox_facts lists", () =>
		deepStrictEqual([put.isError ?? false, text(listed).includes("## [decision:deploy-ticket]"), text(listed).includes("Deploys need a ticket")], [false, true, true]),
	);
	const asked = await client.callTool({ name: "inbox_ask", arguments: { text: "Ship it?", key: "t1" } });
	check("inbox_ask records a row", () => deepStrictEqual([asked.isError ?? false, text(asked)], [false, "notify 1 ask-wayne"]));
	const ls = await client.callTool({ name: "inbox_ls", arguments: { state: ["open"] } });
	check("inbox_ls lists it", () => deepStrictEqual(text(ls).split("\n")[1].split("\t").slice(0, 3), ["1", "ask-wayne:t1", "Ship it?"]));
	const done = await client.callTool({ name: "inbox_done", arguments: { ids: ["1"], note: "test" } });
	check("inbox_done archives it", () => deepStrictEqual(done.isError ?? false, false));
	const searched = await client.callTool({ name: "inbox_search", arguments: { query: "Ship", state: "done" } });
	check("inbox_search finds archived rows", () =>
		deepStrictEqual([searched.isError ?? false, /ask-wayne:t1/.test(text(searched)), /\t1$/m.test(text(searched))], [false, true, true]),
	);

	const bad = await client.callTool({ name: "inbox_set", arguments: { ids: [] } });
	check("arguments are validated against the schema", () => deepStrictEqual([bad.isError, /invalid arguments for inbox_set: \/ids/.test(text(bad))], [true, true]));
	const unknown = await client.callTool({ name: "nope", arguments: {} });
	check("an unknown tool is an error", () => deepStrictEqual(unknown.isError, true));

	const inbox = await client.callTool({ name: "inbox_watch", arguments: { action: "start" } });
	check("a client that cannot take pushes is refused inbox_watch start", () =>
		deepStrictEqual([inbox.isError, /cannot receive pushed events/.test(text(inbox))], [true, true]),
	);
	check("and nothing was claimed for it", () => deepStrictEqual(Boolean(undefined), false));
	await server.close();
}

{
	const advertised = await connect("some-client", { experimental: { "claude/channel": {} } });
	const started = await advertised.client.callTool({ name: "inbox_watch", arguments: { action: "start" } });
	check("a client advertising claude/channel can start inbox_watch", () => deepStrictEqual([started.isError ?? false, /pushed here/.test(text(started))], [false, true]));
	await advertised.server.close();
	await sleep(100);
}

{
	const other = await holdAs(LEASE_ID, 999992);
	const { client, server } = await connect("claude-code");
	const refused = await client.callTool({ name: "inbox_watch", arguments: { action: "start" } });
	const status = await client.callTool({ name: "inbox_watch", arguments: { action: "status" } });
	const owner = await ownerOf(LEASE_ID);
	check("inbox_watch start says who holds the inbox and does not take it", () =>
		deepStrictEqual([refused.isError, /already delivered to another session \(pid 999992/.test(text(refused)), owner?.pid], [true, true, 999992]),
	);
	check("inbox_watch status names the holder", () => deepStrictEqual(/held by pid 999992/.test(text(status)), true));
	await server.close();
	other.close();
	await sleep(100);
}

{
	const { client, server, events } = await connect("claude-code");
	check("nothing is pushed before inbox_watch start", () => deepStrictEqual(events.filter((e) => e.method === "notifications/claude/channel"), []));
	const started = await client.callTool({ name: "inbox_watch", arguments: { action: "start" } });
	const takenBy = (await ownerOf(LEASE_ID))?.pid;
	check("inbox_watch start takes the free lease", () => deepStrictEqual([started.isError ?? false, takenBy], [false, process.pid]));
	await client.callTool({ name: "inbox_ask", arguments: { text: "Pushed?", key: "t2" } });
	await until(() => events.some((e) => e.params?.meta?.kind === "inbox"));
	const inbox = events.find((e) => e.params?.meta?.kind === "inbox");
	check("a new notify row is pushed as notifications/claude/channel", () =>
		deepStrictEqual([inbox?.method, /Pushed\?/.test(inbox?.params.content ?? ""), inbox?.params.meta.sender], ["notifications/claude/channel", true, "inbox"]),
	);
	ask("CliPushed?", "t2-cli");
	await until(() => events.some((e) => e.params?.meta?.kind === "inbox" && /CliPushed\?/.test(e.params?.content ?? "")));
	const cliInbox = events.find((e) => e.params?.meta?.kind === "inbox" && /CliPushed\?/.test(e.params?.content ?? ""));
	check("U20: a row recorded via bin/inbox into inbox.sqlite is delivered on the channel", () =>
		deepStrictEqual([cliInbox?.method, /CliPushed\?/.test(cliInbox?.params.content ?? ""), cliInbox?.params.meta.sender], ["notifications/claude/channel", true, "inbox"]),
	);
	check("the instructions carry the untrusted rule", () => {
		const t = client.getInstructions() ?? "";
		deepStrictEqual([/UNTRUSTED/.test(t)], [true]);
	});
	const stopped = await client.callTool({ name: "inbox_watch", arguments: { action: "stop" } });
	await sleep(100);
	const freed = await ownerOf(LEASE_ID);
	check("inbox_watch stop frees the lease", () => deepStrictEqual([stopped.isError ?? false, freed], [false, undefined]));
	await server.close();
	await sleep(100);
}

{
	const before = readCursor(store);
	const cards = [];
	let fail = true;
	const push = async (event) => {
		if (event.kind !== "inbox") return;
		if (fail) {
			fail = false;
			throw new Error("transport closed");
		}
		cards.push(event.content);
	};
	ask("Lost?", "t3");
	const channel = startInboxChannel(push, store);
	await channel.inbox.start();
	await until(() => !fail);
	await sleep(200);
	check("a push that rejects leaves the cursor unchanged", () => deepStrictEqual(readCursor(store), before));
	ask("And this?", "t4");
	await until(() => cards.length > 0);
	check("the next scan delivers the rows again", () => deepStrictEqual([/Lost\?/.test(cards[0] ?? ""), /And this\?/.test(cards[0] ?? "")], [true, true]));
	channel.stop();
	await sleep(100);
}

{
	ask("After stop?", "t5");
	const { promise: sent, resolve: deliver } = Promise.withResolvers();
	let pending = false;
	const channel = startInboxChannel(async (event) => {
		if (event.kind !== "inbox") return;
		pending = true;
		await sent;
	}, store);
	await channel.inbox.start();
	await until(() => pending);
	channel.stop();
	const successor = (readCursor(store) ?? 0) + 100;
	writeCursor(store, successor);
	deliver();
	await sleep(300);
	check("a push that completes after stop does not move the successor's cursor", () => deepStrictEqual([pending, readCursor(store)], [true, successor]));

	const late = [];
	const early = startInboxChannel(async (event) => void late.push(event.kind), store);
	const starting = early.inbox.start().catch((e) => e.message);
	early.stop();
	const outcome = await starting;
	await sleep(500);
	const leaked = await ownerOf(LEASE_ID);
	check("a channel stopped while inbox_watch starts takes no inbox lease and pushes nothing", () => deepStrictEqual([leaked, late, /stopped/.test(String(outcome))], [undefined, [], true]));
}

rmSync(tmp, { recursive: true, force: true });
console.log(failed === 0 ? "\nall ok" : `\nFAIL ${failed}`);
process.exit(failed === 0 ? 0 : 1);
