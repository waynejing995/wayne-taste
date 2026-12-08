/**
 * U25, U26, U40, U43: HomeBinding. The home lease follows the session's working directory (real abstract
 * sockets, `unshare -rn`), only the home bot's rows become cards, `inbox_*` tools route to the home bot (real
 * bin/inbox children), the standalone MCP server writes into the default bot, and a session that moved between
 * bot folders before the next tick never touches the bot it left.
 *
 *   node tests/home.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti, PI } from "./host.mjs";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));
const SELF = fileURLToPath(import.meta.url);

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

// A child that holds another session's home lease until it is killed.
if (process.argv[2] === "--hold") {
	const { claim } = await jiti.import("pi-ext-m365/lease");
	const res = await claim({
		chatId: process.argv[3],
		label: "other session",
		pid: process.pid,
		sessionId: process.argv[4],
		cwd: "/tmp",
		since: new Date().toISOString(),
	});
	if ("owner" in res) process.exit(2);
	process.stdout.write("READY\n");
	setInterval(() => {}, 60_000);
	await new Promise(() => {});
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-home-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
process.env.WAYNE_BOT_PEERS_DIR = join(tmp, "peers");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_INBOX_DIR;
mkdirSync(process.env.HOME, { recursive: true });
globalThis.fetch = async (url) => {
	throw new Error(`a test reached the network: ${url}`);
};

const { homeSlugFor, syncHome, homeBot, homeOwner, homeError, tick: homeTick, configureHome, deliverTurn, releaseHome } = await jiti.import("../bots/home.ts");
const { createBot, findBot, leaseIds } = await jiti.import("../bots/registry.ts");
const { Heartbeat } = await jiti.import("../bots/heartbeat.ts");
const { registerBotCommand } = await jiti.import("../bots/command.ts");
const { createHost } = await jiti.import("../bots/host.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { writeJobs, readJobs } = await jiti.import("../inbox/cli/jobs.ts");
const { readCursor, LAUNCHER } = await jiti.import("../inbox/delivery.ts");
const { recordDirect, readTsv } = await jiti.import("../inbox/cli/ledger.ts");
const { claim, listOwners } = await jiti.import("pi-ext-m365/lease");

// The routing seam: makeInboxTools' botFor is what puts `--bot <slug>` at the head of the child argv, so its
// return value is recorded here, while the real bin/inbox child proves where the row actually landed.
const routes = [];
const { makeInboxTools } = await jiti.import("../mcp/inbox.ts");
const tools = new Map(
	makeInboxTools(async (ctx) => {
		await syncHome(ctx);
		const slug = homeBot()?.slug;
		routes.push(slug);
		return slug;
	}).map((t) => [t.name, t]),
);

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

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (pred, ms = 6000) => {
	const deadline = Date.now() + ms;
	while (!(await pred())) {
		if (Date.now() > deadline) throw new Error(`timed out after ${ms} ms`);
		await sleep(25);
	}
};

const root = process.env.WAYNE_BOTS_DIR;
let appendCalls = 0;

function makeCtx({ kind = "main", cwd, id = "c1" } = {}) {
	let sessionId = id;
	const ctx = {
		agent: { kind },
		cwd,
		sessionManager: { getSessionId: () => sessionId, getCwd: () => ctx.cwd },
		isIdle: () => true,
		setSession: (s) => (sessionId = s),
		appendEntry: () => {
			appendCalls++;
		},
		ui: { notify: () => {} },
	};
	return ctx;
}

const cards = [];
const statusLines = [];
configureHome({
	send: (message, options) => cards.push({ message, options }),
	status: (line) => statusLines.push(line),
});

const ownerOf = async (chatId) => (await listOwners()).find((o) => o.chatId === chatId);

/** `/bot` against the real command with the real home seam; returns the status card's content. */
function botCommand() {
	const hb = new Heartbeat({
		bots: () => [],
		claim: async () => ({ close: () => {} }),
		host: (b) => ({ bot: b, tick: () => {}, close: () => {} }),
		now: () => ({ wall: Date.now(), mono: performance.now() }),
		status: () => {},
	});
	const commands = new Map();
	const out = [];
	registerBotCommand(
		{ registerCommand: (name, def) => commands.set(name, def), sendMessage: (m) => out.push(m) },
		hb,
		{ homeBot, homeOwner, homeError, syncHome },
	);
	return async (args, ctx) => {
		await commands.get("bot").handler(args, ctx);
		return out.at(-1).content;
	};
}

try {
	await check("U25: homeSlugFor maps a folder, a subfolder and a symlinked path to its slug, and nothing else to one", () => {
		mkdirSync(join(root, "two", "sub"), { recursive: true });
		mkdirSync(join(root, "Bad Slug"), { recursive: true });
		const link = join(tmp, "link-two");
		symlinkSync(join(root, "two"), link);
		strictEqual(homeSlugFor(join(root, "two"), root), "two");
		strictEqual(homeSlugFor(join(root, "two", "sub"), root), "two");
		strictEqual(homeSlugFor(link, root), "two", "a symlinked path resolves through realpath");
		strictEqual(homeSlugFor(root, root), undefined, "the bots root itself is no bot's folder");
		strictEqual(homeSlugFor("/tmp", root), undefined);
		strictEqual(homeSlugFor(tmp, root), undefined);
		strictEqual(homeSlugFor(join(root, "Bad Slug"), root), undefined, "a folder whose name is not a slug");
	});

	await check("U25: syncHome binds, moves, re-claims and reports holders — no appendEntry, no stored entry", async () => {
		const two = createBot("two", { name: "Two" });
		const wayne = createBot("wayne");
		const twoHome = leaseIds(two).home;
		const wayneHome = leaseIds(wayne).home;
		const bot = botCommand();
		const ctx = makeCtx({ cwd: join(root, "two"), id: "s1" });

		// start with cwd in two's folder: two's home lease is bound
		deepStrictEqual(await syncHome(ctx), { bound: two });
		strictEqual(homeBot()?.slug, "two");
		let owner = await ownerOf(twoHome);
		ok(owner, `two's home lease ${twoHome} is not held`);
		strictEqual(owner.pid, process.pid);
		strictEqual(owner.sessionId, "s1");
		strictEqual(owner.label, "wayne-bot home two");
		ok(statusLines.some((l) => l === `◉inbox two`), JSON.stringify(statusLines));
		ok((await bot("", ctx)).includes(`Home bot: two (${two.inbox})`), "/bot names the home bot");

		// same folder, same session: a no-op
		deepStrictEqual(await syncHome(ctx), { bound: two });

		// move to wayne's folder: two's lease released, wayne's bound on the next call
		ctx.cwd = join(root, "wayne");
		deepStrictEqual(await syncHome(ctx), { bound: wayne });
		strictEqual(homeBot()?.slug, "wayne");
		strictEqual(await ownerOf(twoHome), undefined, "two's lease was released");
		owner = await ownerOf(wayneHome);
		ok(owner && owner.sessionId === "s1", "wayne's lease is held");

		// move out: released within one call
		ctx.cwd = tmp;
		deepStrictEqual(await syncHome(ctx), { none: true });
		strictEqual(homeBot(), undefined);
		strictEqual(await ownerOf(wayneHome), undefined, "wayne's lease was released");

		// same folder, new session id (a /resume): re-claimed under the new owner at once
		ctx.cwd = join(root, "two");
		ctx.setSession("s2");
		deepStrictEqual(await syncHome(ctx), { bound: two });
		owner = await ownerOf(twoHome);
		strictEqual(owner?.sessionId, "s2", "re-claimed with the new session id as owner");
		strictEqual(owner?.pid, process.pid);

		// another process holds the lease: owner named, unbound; bound again once it exits
		ctx.cwd = tmp;
		await syncHome(ctx);
		const holder = spawn(process.execPath, [SELF, "--hold", twoHome, "child-s1"], { stdio: ["ignore", "pipe", "inherit"] });
		try {
			let out = "";
			holder.stdout.setEncoding("utf8");
			holder.stdout.on("data", (d) => (out += d));
			await until(async () => out.includes("READY") || holder.exitCode !== null, 10000);
			strictEqual(holder.exitCode, null, `the holder child did not take the lease:\n${out}`);
			const ctx2 = makeCtx({ cwd: join(root, "two"), id: "s3" });
			const held = await syncHome(ctx2);
			ok("owner" in held && held.owner.includes(`pid ${holder.pid}`) && held.owner.includes("child-s1"), JSON.stringify(held));
			strictEqual(homeBot(), undefined, "unbound while another process holds the lease");
			ok((await bot("", ctx2)).includes(`Home bot: none (held by pid ${holder.pid}, session child-s1`), "/bot names the holding owner");
			ok(homeOwner()?.includes(`pid ${holder.pid}`), "homeOwner names the holder");
		} finally {
			holder.kill();
			await new Promise((r) => (holder.exitCode !== null || holder.signalCode !== null ? r() : holder.once("exit", r)));
		}
		const ctx2 = makeCtx({ cwd: join(root, "two"), id: "s3" });
		deepStrictEqual(await syncHome(ctx2), { bound: two }, "bound on a later call after the holder exits");

		// a sub ctx or headless (hasUI: false) ctx changes nothing
		const sub = makeCtx({ kind: "sub", cwd: join(root, "wayne"), id: "s4" });
		deepStrictEqual(await syncHome(sub), { none: true });
		strictEqual(homeBot()?.slug, "two");
		const headless = { ...makeCtx({ cwd: join(root, "wayne"), id: "s4h" }), hasUI: false };
		deepStrictEqual(await syncHome(headless), { none: true });
		strictEqual(homeBot()?.slug, "two");

		// a broken profile in the folder the session sits in: named error, unbound, cleared on leaving
		mkdirSync(join(root, "broken"), { recursive: true });
		writeFileSync(join(root, "broken", "bot.yaml"), "id: 1\nname: {\n");
		const ctx3 = makeCtx({ cwd: join(root, "broken"), id: "s5" });
		deepStrictEqual(await syncHome(ctx3), { none: true });
		ok(homeError()?.includes("broken/bot.yaml"), homeError());
		ok((await bot("", ctx3)).includes("broken/bot.yaml"), "/bot shows the broken profile");
		ok(statusLines.some((l) => l?.includes("⚠") && l.includes("broken/bot.yaml")), JSON.stringify(statusLines));
		ctx3.cwd = tmp;
		deepStrictEqual(await syncHome(ctx3), { none: true });
		strictEqual(homeError(), undefined);
		ok((await bot("", ctx3)).includes("Home bot: none"), "/bot shows none");

		// the binding wrote no session entry anywhere
		strictEqual(appendCalls, 0, "syncHome never calls appendEntry");
		await syncHome(makeCtx({ cwd: tmp, id: "s6" }));
	});

	await check("U26: with no home bound, the host tailer rows a watched agent into its own bot's ledger; cards go only to that bot's home", async () => {
		strictEqual(homeBot(), undefined, "no home session bound");
		const aa = createBot("aa");
		const bb = createBot("bb");
		const storeA = openStore(aa.inbox);

		// aa's own rules.yaml watches r1; the event file is the host-wide one under $HOME (K3)
		appendFileSync(join(aa.inbox, "rules.yaml"), '\nagent_watch:\n  - name: r1\n    host: local\n    mux: tern\n    pane: "1"\n');
		const events = join(process.env.HOME, ".wayne", "inbox", "agent-events.jsonl");
		mkdirSync(dirname(events), { recursive: true });
		writeFileSync(events, "");

		const host = createHost(aa, { getCtx: () => undefined });
		host.tick(new Date());
		appendFileSync(events, `${JSON.stringify({ v: 1, ts: new Date().toISOString(), name: "r1", pid: 4242, session: "sess-a", seq: 1, type: "idle", text: "wrapped up" })}\n`);
		host.tick(new Date());
		await until(() => existsSync(storeA.file("ledger.tsv")) && readTsv(storeA.file("ledger.tsv")).some((r) => r.tag === "agent-no-result"));
		const row = readTsv(storeA.file("ledger.tsv")).find((r) => r.tag === "agent-no-result");
		strictEqual(row.action, "do");
		strictEqual(row.key, "agents:r1:sess-a:idle:1");
		strictEqual(cards.length, 0, "no home bound: the row became no card");
		host.close();

		// a session homed to bb receives none of aa's rows
		cards.length = 0;
		const ctxB = makeCtx({ cwd: join(root, "bb"), id: "h1" });
		deepStrictEqual(await syncHome(ctxB), { bound: bb });
		homeTick(new Date());
		await sleep(100);
		strictEqual(cards.length, 0, "a session homed to bb gets none of aa's rows");

		// homed to aa: the row is the card, and it starts a turn (a do row)
		ctxB.cwd = join(root, "aa");
		deepStrictEqual(await syncHome(ctxB), { bound: aa });
		strictEqual(cards.length, 1, "the bind flush sends aa's row");
		ok(cards[0].message.content.includes(`#${row.id} [do] agent-no-result`), cards[0].message.content);
		strictEqual(cards[0].options.triggerTurn, true);
		strictEqual(readCursor(storeA), Number(row.id), "the cursor moved past the row");
		homeTick(new Date());
		await sleep(100);
		strictEqual(cards.length, 1, "no duplicate card");

		ctxB.cwd = tmp;
		await syncHome(ctxB);
	});

	await check("U40: inbox tools route to the home bot; outside every bot folder, the default bot", async () => {
		const two = findBot("two");
		const ctx = makeCtx({ cwd: join(root, "two"), id: "t40" });
		deepStrictEqual(await syncHome(ctx), { bound: two });

		const ask = tools.get("inbox_ask");
		await ask.execute("t", { text: "Route to the home bot", key: "u40home" }, undefined, undefined, ctx);
		strictEqual(routes.at(-1), "two", "the child argv gets --bot two");
		const storeTwo = openStore(two.inbox);
		ok(readTsv(storeTwo.file("ledger.tsv")).some((r) => r.key === "ask-wayne:u40home"), "the row landed in two's ledger");

		// out of every bot folder: no --bot flag, the default bot
		ctx.cwd = join(tmp, "plain");
		await syncHome(ctx);
		strictEqual(homeBot(), undefined);
		await ask.execute("t", { text: "Route to the default bot", key: "u40default" }, undefined, undefined, ctx);
		strictEqual(routes.at(-1), undefined, "outside every bot folder the argv has no --bot flag");
		const storeWayne = openStore(findBot("wayne").inbox);
		ok(readTsv(storeWayne.file("ledger.tsv")).some((r) => r.key === "ask-wayne:u40default"), "the row landed in the default bot's ledger");
	});

	await check("U40: the standalone MCP server writes into the default bot ($WAYNE_BOT, else wayne)", async () => {
		const storeTwo = openStore(findBot("two").inbox);
		const storeWayne = openStore(findBot("wayne").inbox);

		const withTwo = await mcpServerCall({ WAYNE_BOT: "two" }, "inbox_ask", { text: "MCP default bot", key: "u40mcp1" });
		ok(!withTwo.error, JSON.stringify(withTwo));
		ok(readTsv(storeTwo.file("ledger.tsv")).some((r) => r.key === "ask-wayne:u40mcp1"), "$WAYNE_BOT=two: the row landed in two's ledger");

		const noBot = { ...process.env };
		delete noBot.WAYNE_BOT;
		const withDefault = await mcpServerCall(noBot, "inbox_ask", { text: "MCP default bot", key: "u40mcp2" });
		ok(!withDefault.error, JSON.stringify(withDefault));
		ok(readTsv(storeWayne.file("ledger.tsv")).some((r) => r.key === "ask-wayne:u40mcp2"), "no $WAYNE_BOT: the row landed in wayne's ledger");
	});

	await check("U43: a session that moved A→B before the next tick uses B only — A's watcher, rows and cursor untouched", async () => {
		const botA = createBot("ma");
		const botB = createBot("mb");
		const storeA = openStore(botA.inbox);
		const storeB = openStore(botB.inbox);
		const ctx = makeCtx({ cwd: join(root, "ma"), id: "m43" });
		deepStrictEqual(await syncHome(ctx), { bound: botA });
		ctx.cwd = join(root, "mb");
		strictEqual(homeBot()?.slug, "ma", "no sync has run since the move");

		// (1) a row into A's ledger fires A's dir watcher: no card for it, A released, B bound
		cards.length = 0;
		recordDirect(storeA, "test", "notify", "n1", "A row while leaving", "test");
		await until(() => homeBot()?.slug === "mb");
		await sleep(150);
		strictEqual(cards.length, 0, "A's row never became a card in the session that now works in B");
		const reclaimed = await claim({ chatId: leaseIds(botA).home, label: "probe", pid: process.pid, sessionId: "probe", cwd: "/tmp", since: new Date().toISOString() });
		ok("lease" in reclaimed, "A's home lease was released");
		if ("lease" in reclaimed) reclaimed.lease.close();

		// (2) a row into B's ledger becomes its card
		recordDirect(storeB, "test", "notify", "n2", "B row after the move", "test");
		await until(() => cards.length === 1);
		ok(cards[0].message.content.includes("B row after the move"), cards[0].message.content);
		strictEqual(cards[0].options.triggerTurn, false);
		strictEqual(readCursor(storeB), 1);

		// (3) an inbox tool call goes to B; A's cursor and ledger stay as the test left them
		await tools.get("inbox_ask").execute("t", { text: "B via tool", key: "u43" }, undefined, undefined, ctx);
		strictEqual(routes.at(-1), "mb", "the child argv gets --bot mb");
		ok(readTsv(storeB.file("ledger.tsv")).some((r) => r.key === "ask-wayne:u43"), "the row landed in B's ledger");
		strictEqual(readTsv(storeA.file("ledger.tsv")).length, 1, "A's ledger holds only the test's own row");
		strictEqual(readCursor(storeA), null, "A's cursor was never touched");

		// (4) direct tool call right after moving back to A with zero ticks or watcher events routes immediately to A
		ctx.cwd = join(root, "ma");
		await tools.get("inbox_ask").execute("t", { text: "A direct after move", key: "u43direct" }, undefined, undefined, ctx);
		strictEqual(routes.at(-1), "ma", "direct tool call after move routes to ma before any tick");
		ok(readTsv(storeA.file("ledger.tsv")).some((r) => r.key === "ask-wayne:u43direct"), "row landed in ma ledger");

		ctx.cwd = tmp;
		await syncHome(ctx);
	});

	await check("U26/K4: busy and compacting sessions defer card flush until idle and session_compact", async () => {
		const { setCompacting, onAgentEnd } = await jiti.import("../bots/home.ts");
		const cc = createBot("cc");
		const storeC = openStore(cc.inbox);
		let idle = false;
		const ctx = {
			...makeCtx({ cwd: join(root, "cc"), id: "c4" }),
			isIdle: () => idle,
		};
		cards.length = 0;
		deepStrictEqual(await syncHome(ctx), { bound: cc });
		recordDirect(storeC, "test", "notify", "c1", "Deferred row", "test");
		homeTick(new Date());
		await sleep(80);
		strictEqual(cards.length, 0, "busy session holds cards");

		idle = true;
		setCompacting(true);
		onAgentEnd(ctx);
		await sleep(80);
		strictEqual(cards.length, 0, "compacting session holds cards");

		setCompacting(false);
		onAgentEnd(ctx);
		await until(() => cards.length === 1);
		ok(cards[0].message.content.includes("Deferred row"), cards[0].message.content);

		ctx.cwd = tmp;
		await syncHome(ctx);
	});

	await check("I7: a card delivered to a non-default bot's home names that bot, so its `inbox done <id>` edits that bot's ledger", async () => {
		const two = createBot("i7two");
		const storeT = openStore(two.inbox);
		const ctx = makeCtx({ cwd: join(root, "i7two"), id: "i7" });
		cards.length = 0;
		deepStrictEqual(await syncHome(ctx), { bound: two });
		recordDirect(storeT, "test", "notify", "i7-1", "Row for two", "test");
		await until(() => cards.length === 1);
		const content = cards[0].message.content;
		ok(content.endsWith(`\`inbox\` is ${LAUNCHER} --bot i7two.`), `the launcher a card names carries --bot: ${content.slice(-200)}`);

		ctx.cwd = tmp;
		await syncHome(ctx);
	});

	await check("I6 audit: missing default profile disables dispatch/killGuard and surfaces BotNotFound in /bot and status", async () => {
		const missingDir = join(tmp, "missing-bots");
		mkdirSync(missingDir, { recursive: true });
		const prevBots = process.env.WAYNE_BOTS_DIR;
		process.env.WAYNE_BOTS_DIR = missingDir;
		try {
			const ext = await jiti.import("../index.ts", { default: true });
			const handlers = new Map();
			const commands = new Map();
			const sent = [];
			ext({
				registerTool: () => {},
				registerCommand: (n, d) => commands.set(n, d),
				on: (ev, fn) => {
					const list = handlers.get(ev) ?? [];
					list.push(fn);
					handlers.set(ev, list);
				},
				sendMessage: (m) => sent.push(m),
			});
			const statuses = new Map();
			const extCtx = {
				agent: { kind: "main" },
				hasUI: true,
				cwd: tmp,
				sessionManager: { getSessionId: () => "audit-s1", getCwd: () => tmp },
				isIdle: () => true,
				ui: { setStatus: (k, v) => statuses.set(k, v), notify: () => {}, theme: { fg: (_c, s) => s } },
				setInterval: () => 1,
				clearTimer: () => {},
			};
			for (const fn of handlers.get("session_start") ?? []) await fn({}, extCtx);

			// Dispatch reminder disabled (sends nothing) and kill guard disabled (returns undefined)
			for (const fn of handlers.get("before_agent_start") ?? []) {
				const res = await fn({}, extCtx);
				strictEqual(res, undefined, "dispatchPrompt disabled when default profile missing");
			}
			for (const fn of handlers.get("tool_call") ?? []) {
				const res = await fn({ toolName: "bash", input: { command: "kill -9 1234" } }, extCtx);
				strictEqual(res, undefined, "killGuard disabled when default profile missing");
			}

			// Status part surfaces BotNotFound
			const comms = statuses.get("comms") ?? "";
			ok(comms.includes("no bot 'wayne'"), `status missing BotNotFound: ${comms}`);

			// /bot surfaces BotNotFound
			await commands.get("bot").handler("", extCtx);
			ok(sent.at(-1).content.includes("no bot 'wayne'"), `/bot missing BotNotFound: ${sent.at(-1).content}`);

			for (const fn of handlers.get("session_shutdown") ?? []) await fn({}, extCtx);
		} finally {
			process.env.WAYNE_BOTS_DIR = prevBots;
			configureHome({
				send: (message, options) => cards.push({ message, options }),
				status: (line) => statusLines.push(line),
			});
		}
	});

	await check("regression: main factory -> sub factory -> main ledger notify sends card only to main pi", async () => {
		const reg = createBot("reg");
		const storeReg = openStore(reg.inbox);
		const ext = await jiti.import("../index.ts", { default: true });

		const makeHost = () => {
			const handlers = new Map();
			const sent = [];
			return {
				handlers,
				sent,
				api: {
					registerTool: () => {},
					registerCommand: () => {},
					on: (ev, fn) => {
						const list = handlers.get(ev) ?? [];
						list.push(fn);
						handlers.set(ev, list);
					},
					sendMessage: (m, opts) => sent.push({ m, opts }),
				},
			};
		};

		const mainHost = makeHost();
		const subHost = makeHost();
		const mainCtx = {
			agent: { kind: "main" },
			hasUI: true,
			cwd: join(root, "reg"),
			sessionManager: { getSessionId: () => "reg-main", getCwd: () => join(root, "reg") },
			isIdle: () => true,
			ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c, s) => s } },
			setInterval: () => 1,
			clearTimer: () => {},
		};
		const subCtx = {
			agent: { kind: "sub" },
			hasUI: false,
			cwd: join(root, "reg"),
			sessionManager: { getSessionId: () => "reg-sub", getCwd: () => join(root, "reg") },
			isIdle: () => true,
			ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c, s) => s } },
			setInterval: () => 2,
			clearTimer: () => {},
		};

		try {
			// main factory -> main session_start -> sub factory -> sub session_start (and also fresh sub factory after main factory)
			ext(mainHost.api);
			for (const fn of mainHost.handlers.get("session_start") ?? []) await fn({}, mainCtx);
			ext(subHost.api);
			for (const fn of subHost.handlers.get("session_start") ?? []) await fn({}, subCtx);

			strictEqual(homeBot()?.slug, "reg");
			recordDirect(storeReg, "test", "notify", "sub-reg-1", "Main only card", "test");
			homeTick(new Date());
			await until(() => mainHost.sent.length === 1);
			ok(mainHost.sent[0].m.customType === "inbox" && mainHost.sent[0].m.content.includes("Main only card"), JSON.stringify(mainHost.sent));
			strictEqual(subHost.sent.length, 0, "subagent pi.sendMessage must never receive main cards");

			// sub shutdown must not release main home; main shutdown does
			for (const fn of subHost.handlers.get("session_shutdown") ?? []) await fn({}, subCtx);
			strictEqual(homeBot()?.slug, "reg");
			for (const fn of mainHost.handlers.get("session_shutdown") ?? []) await fn({}, mainCtx);
			strictEqual(homeBot(), undefined);
		} finally {
			configureHome({
				send: (message, options) => cards.push({ message, options }),
				status: (line) => statusLines.push(line),
			});
		}
	});

	await check("E16 regression: /move into bot folder binds home and delivers cards on one tick even with stale ctx.cwd", async () => {
		const bot = createBot("e16bot");
		const store = openStore(bot.inbox);
		let liveDir = tmp;
		const cachedCtx = {
			agent: { kind: "main" },
			hasUI: true,
			cwd: tmp, // stays stale after /move, as in omp
			sessionManager: { getSessionId: () => "e16-sess", getCwd: () => liveDir },
			isIdle: () => true,
			ui: { notify: () => {} },
		};
		deepStrictEqual(await syncHome(cachedCtx), { none: true });
		strictEqual(homeBot(), undefined);

		// Simulate /move into bot folder: sessionManager.getCwd() updates, cachedCtx.cwd stays stale
		liveDir = join(root, "e16bot");
		recordDirect(store, "test", "notify", "e16-r1", "After move in", "test");
		cards.length = 0;

		await homeTick(new Date(), cachedCtx);
		strictEqual(homeBot()?.slug, "e16bot", "one tick must bind the new home bot via live cwd");
		const owner = await ownerOf(leaseIds(bot).home);
		ok(owner && owner.sessionId === "e16-sess", "home lease must be claimed");
		strictEqual(owner.cwd, join(root, "e16bot"), "home lease cwd must reflect live cwd");
		strictEqual(cards.length, 1, "pending row must be delivered on the tick after /move");
		ok(cards[0].message.content.includes("After move in"), cards[0].message.content);

		liveDir = tmp;
		await syncHome(cachedCtx);
	});

	await check("E17 regression: /move out of bot folder releases home on one tick and blocks old cards and turns", async () => {
		const bot = createBot("e17bot");
		const store = openStore(bot.inbox);
		let liveDir = join(root, "e17bot");
		const cachedCtx = {
			agent: { kind: "main" },
			hasUI: true,
			cwd: join(root, "e17bot"), // stays stale after /move, as in omp
			sessionManager: { getSessionId: () => "e17-sess", getCwd: () => liveDir },
			isIdle: () => true,
			ui: { notify: () => {} },
		};
		deepStrictEqual(await syncHome(cachedCtx), { bound: bot });
		strictEqual(homeBot()?.slug, "e17bot");

		// Simulate /move out: sessionManager.getCwd() updates to tmp, cachedCtx.cwd stays stale
		liveDir = tmp;
		recordDirect(store, "test", "notify", "e17-r1", "After move out", "test");
		cards.length = 0;

		await homeTick(new Date(), cachedCtx);
		strictEqual(homeBot(), undefined, "one tick must release the old home bot");
		strictEqual(await ownerOf(leaseIds(bot).home), undefined, "old home lease must be released");
		strictEqual(cards.length, 0, "moved-out session must receive no card from the old bot");
		strictEqual(readCursor(store), null, "old bot cursor must stay untouched");

		// Direct deliverTurn on a moved-out cached ctx must also refuse and not mark the fire running
		liveDir = join(root, "e17bot");
		deepStrictEqual(await syncHome(cachedCtx), { bound: bot });
		writeJobs(store, [
			{
				name: "wake",
				enabled: true,
				every: 60,
				fires: 0,
				next_fire: "2026-11-10 12:00",
				action: { kind: "turn", text: "say done" },
				turn_fire: { fire: "2026-11-10 12:00", state: "waiting", attempts: 0, since: "2026-11-10 12:00" },
			},
		]);
		liveDir = tmp;
		const [waitingJob] = readJobs(store);
		strictEqual(deliverTurn(bot, waitingJob, "2026-11-10 12:00", cachedCtx), "no-home");
		strictEqual(readJobs(store)[0].turn_fire?.state, "waiting", "waiting turn fire must not be marked running after move out");

		await syncHome(cachedCtx);
	});

	await check("colleagues: binding a home refreshes the Colleague Bots roster in SOUL.md of bots under root", async () => {
		const colA = createBot("cola", { name: "ColA", role: "lead" });
		const colB = createBot("colb", { name: "ColB" });
		writeFileSync(join(colA.home, "SOUL.md"), "# ColA\n\n## Colleague Bots\n\n<!-- wayne-bot:colleagues:begin -->\nstale\n<!-- wayne-bot:colleagues:end -->\n");
		writeFileSync(join(colB.home, "SOUL.md"), "# ColB\n");

		const ctx = makeCtx({ cwd: join(root, "cola"), id: "col-s1" });
		deepStrictEqual(await syncHome(ctx), { bound: colA });
		const soulA = readFileSync(join(colA.home, "SOUL.md"), "utf8");
		const soulB = readFileSync(join(colB.home, "SOUL.md"), "utf8");
		ok(soulA.includes("| cola (you) | ColA | lead | enabled |"), soulA);
		ok(soulA.includes("| colb | ColB | — | enabled |"), soulA);
		ok(soulB.includes("| cola | ColA | lead | enabled |"), soulB);
		ok(soulB.includes("| colb (you) | ColB | — | enabled |"), soulB);

		ctx.cwd = tmp;
		await syncHome(ctx);
	});

	await check("U26: a fresh bind writes the session's peer file; a new session id rewrites it", async () => {
		const a = createBot("pa");
		const ctx = makeCtx({ cwd: join(root, "pa"), id: "u26-s1" });
		const peers = process.env.WAYNE_BOT_PEERS_DIR;
		deepStrictEqual(await syncHome(ctx), { bound: a });
		const file = join(peers, "pa.json");
		ok(existsSync(file), "the bind wrote pa.json");
		const rec = JSON.parse(readFileSync(file, "utf8"));
		strictEqual(rec.slug, "pa");
		strictEqual(rec.name, a.name);
		strictEqual(rec.pid, process.pid);
		strictEqual(rec.peer, `agent://${process.pid}`);
		strictEqual(rec.cwd, join(root, "pa"), "the record's cwd is the live cwd");
		strictEqual(rec.sessionId, "u26-s1");
		ok(typeof rec.updated_at === "string" && rec.updated_at.length > 0, "updated_at is a timestamp");

		// same folder, new session id (a /resume): the re-claim rewrites the record
		ctx.setSession("u26-s2");
		deepStrictEqual(await syncHome(ctx), { bound: a });
		const rec2 = JSON.parse(readFileSync(file, "utf8"));
		strictEqual(rec2.sessionId, "u26-s2", "the re-claim rewrote the session id");
		strictEqual(rec2.pid, process.pid);

		ctx.cwd = tmp;
		await syncHome(ctx);
		strictEqual(existsSync(file), false, "leaving the folder removed pa.json");
	});

	await check("U27: /move between bot folders moves the peer file", async () => {
		const a = createBot("pva");
		const b = createBot("pvb");
		const peers = process.env.WAYNE_BOT_PEERS_DIR;
		const ctx = makeCtx({ cwd: join(root, "pva"), id: "u27-s1" });
		deepStrictEqual(await syncHome(ctx), { bound: a });
		ok(existsSync(join(peers, "pva.json")));
		ctx.cwd = join(root, "pvb");
		deepStrictEqual(await syncHome(ctx), { bound: b });
		strictEqual(existsSync(join(peers, "pva.json")), false, "a.json is gone after the move");
		const rec = JSON.parse(readFileSync(join(peers, "pvb.json"), "utf8"));
		strictEqual(rec.slug, "pvb");
		strictEqual(rec.pid, process.pid);
		ctx.cwd = tmp;
		await syncHome(ctx);
		strictEqual(existsSync(join(peers, "pvb.json")), false, "b.json is gone after leaving");
	});

	await check("U28: release keeps another pid's file byte-equal, a lease loser writes no file, an unwritable dir only reports", async () => {
		const peers = process.env.WAYNE_BOT_PEERS_DIR;

		// another pid's record survives releaseHome byte-equal
		const b = createBot("pgb");
		const ctx = makeCtx({ cwd: join(root, "pgb"), id: "u28-a" });
		deepStrictEqual(await syncHome(ctx), { bound: b });
		const file = join(peers, "pgb.json");
		ok(existsSync(file), "the bind wrote pgb.json");
		const other = JSON.parse(readFileSync(file, "utf8"));
		other.pid = 999999;
		other.peer = "agent://999999";
		writeFileSync(file, `${JSON.stringify(other)}\n`);
		const before = readFileSync(file);
		releaseHome();
		ok(readFileSync(file).equals(before), "releaseHome never removes another pid's file");
		strictEqual(homeBot(), undefined);

		// a lease held by another process: owner named, no peer file written
		const c = createBot("phc");
		const holder = spawn(process.execPath, [SELF, "--hold", leaseIds(c).home, "child-u28"], { stdio: ["ignore", "pipe", "inherit"] });
		try {
			let out = "";
			holder.stdout.setEncoding("utf8");
			holder.stdout.on("data", (d) => (out += d));
			await until(async () => out.includes("READY") || holder.exitCode !== null, 10000);
			strictEqual(holder.exitCode, null, `the holder child did not take the lease:\n${out}`);
			const ctxC = makeCtx({ cwd: join(root, "phc"), id: "u28-b" });
			const held = await syncHome(ctxC);
			ok("owner" in held, JSON.stringify(held));
			strictEqual(existsSync(join(peers, "phc.json")), false, "a lease loser writes no peer file");
		} finally {
			holder.kill();
			await new Promise((r) => (holder.exitCode !== null || holder.signalCode !== null ? r() : holder.once("exit", r)));
		}

		// an unwritable peers dir: the error shows on the status line, the binding holds
		const blocker = join(tmp, "u28-blocker");
		writeFileSync(blocker, "x");
		const prevPeers = process.env.WAYNE_BOT_PEERS_DIR;
		process.env.WAYNE_BOT_PEERS_DIR = join(blocker, "peers");
		try {
			const d = createBot("pgd");
			const ctxD = makeCtx({ cwd: join(root, "pgd"), id: "u28-c" });
			deepStrictEqual(await syncHome(ctxD), { bound: d });
			ok(homeError()?.includes("ENOTDIR"), homeError());
			strictEqual(homeBot()?.slug, "pgd", "the binding holds despite the peer write failure");
			ctxD.cwd = tmp;
			await syncHome(ctxD);
			strictEqual(homeBot(), undefined);
		} finally {
			process.env.WAYNE_BOT_PEERS_DIR = prevPeers;
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);

/** One call through the real standalone MCP server over stdio (bun, as it is deployed). */
async function mcpServerCall(env, name, params) {
	const child = spawn("bun", [join(PKG, "mcp", "server.ts")], { env: { ...process.env, ...env } });
	const lines = [];
	let buf = "";
	child.stdout.setEncoding("utf8");
	child.stdout.on("data", (chunk) => {
		buf += chunk;
		let nl;
		while ((nl = buf.indexOf("\n")) !== -1) {
			lines.push(buf.slice(0, nl));
			buf = buf.slice(nl + 1);
		}
	});
	child.on("exit", (code) => {
		if (!child.killed && code !== null && code !== 0) console.error(`[mcp server] exited ${code}`);
	});
	const answer = (id) =>
		new Promise((resolve, reject) => {
			const deadline = Date.now() + 60_000;
			const poll = () => {
				for (const line of lines) {
					if (!line.trim()) continue;
					let msg;
					try {
						msg = JSON.parse(line);
					} catch {
						continue;
					}
					if (msg.id === id) return resolve(msg);
				}
				if (Date.now() > deadline) return reject(new Error(`the mcp server never answered id ${id}; got ${lines.join("|||")}`));
				setTimeout(poll, 50);
			};
			poll();
		});
	const write = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);
	try {
		write({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "home-test", version: "0.0.1" } } });
		const init = await answer(1);
		strictEqual(init.result?.serverInfo?.name, "wayne-bot", JSON.stringify(init));
		write({ jsonrpc: "2.0", method: "notifications/initialized" });
		write({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name, arguments: params } });
		return await answer(2);
	} finally {
		child.kill();
	}
}
