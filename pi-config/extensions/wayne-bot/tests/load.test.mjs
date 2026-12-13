/**
 * U23: Package load isolation and shared `comms` status row.
 *
 * Loading m365 registers only teams_* and outlook_* tools and commands outlook, teams.
 * Loading wayne-bot registers no tool (ledger and board run as `wb` through Bash) and command bot only (no inbox).
 * Both write their parts onto the shared `globalThis[Symbol.for("wayne.pi-ext.status-row")]` Map.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti, PI } from "./host.mjs";

const WAYNE_BOT = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
const M365 = realpathSync(resolve(WAYNE_BOT, "..", "m365"));

const netCalls = [];
globalThis.fetch = async (url) => {
	netCalls.push(String(url));
	throw new Error(`a test reached the network: ${url}`);
};

const tmp = mkdtempSync(join(tmpdir(), "wb-load-"));
const origBots = process.env.WAYNE_BOTS_DIR;
const origInbox = process.env.WAYNE_INBOX_DIR;
const origHome = process.env.HOME;
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
process.env.WAYNE_INBOX_DIR = join(tmp, "inbox");
mkdirSync(process.env.HOME, { recursive: true });

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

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

function makeHostApi() {
	const tools = [];
	const commands = [];
	const handlers = new Map();
	let execCalls = 0;
	const api = {
		registerTool: (t) => tools.push(t.name),
		registerCommand: (name) => commands.push(name),
		registerShortcut: () => {},
		on: (ev, fn) => {
			const list = handlers.get(ev) ?? [];
			list.push(fn);
			handlers.set(ev, list);
		},
		exec: async () => {
			execCalls++;
			return { stdout: "", stderr: "", code: 0, killed: false };
		},
		sendMessage: () => {},
		sendUserMessage: () => {},
	};
	return { api, tools, commands, handlers, getExecCalls: () => execCalls };
}

const { settleBoardAuto } = await jiti.import(join(WAYNE_BOT, "bots", "board-auto-child.ts"));
const { createBot, leaseIds } = await jiti.import(join(WAYNE_BOT, "bots", "registry.ts"));
const { listOwners } = await jiti.import("pi-ext-m365/lease");

/** A main interactive ctx in `cwd` that records every `setInterval` the plugin arms. */
function mainCtx(cwd, sessionId) {
	const intervals = [];
	const ctx = {
		agent: { kind: "main" },
		hasUI: true,
		cwd,
		sessionManager: { getSessionId: () => sessionId, getCwd: () => cwd },
		isIdle: () => true,
		ui: { setStatus: () => {}, notify: () => {}, theme: { fg: (_c, s) => s } },
		setInterval(fn, ms) {
			intervals.push({ fn, ms });
			return intervals.length;
		},
		clearTimer() {},
	};
	return { ctx, intervals };
}

async function loadWithSessionStart(ctx) {
	const host = makeHostApi();
	const ext = await jiti.import(join(WAYNE_BOT, "index.ts"), { default: true });
	await ext(host.api);
	for (const fn of host.handlers.get("session_start") ?? []) await fn({}, ctx);
	return host;
}

try {
	const m365Ext = await jiti.import(join(M365, "index.ts"), { default: true });
	const wbExt = await jiti.import(join(WAYNE_BOT, "index.ts"), { default: true });

	const mHost = makeHostApi();
	const wHost = makeHostApi();
	await m365Ext(mHost.api);
	await wbExt(wHost.api);

	await check("U23: m365 registers only teams_* and outlook_* tools and commands outlook, teams", () => {
		const teams = mHost.tools.filter((t) => t.startsWith("teams_"));
		const outlook = mHost.tools.filter((t) => t.startsWith("outlook_"));
		const inbox = mHost.tools.filter((t) => t.startsWith("inbox_"));
		ok(teams.length > 0 && outlook.length === 10);
		strictEqual(inbox.length, 0);
		strictEqual(mHost.tools.length, teams.length + outlook.length);
		strictEqual(new Set(mHost.tools).size, mHost.tools.length);
		deepStrictEqual([...mHost.commands].sort(), ["outlook", "teams"]);
	});

	await check("U21: wayne-bot registers no tool, handlers before_agent_start (>= 2), tool_call 1, session_start, and command bot only", () => {
		deepStrictEqual(wHost.tools, []);
		ok(!existsSync(join(WAYNE_BOT, "mcp", "inbox.ts")) && !existsSync(join(WAYNE_BOT, "mcp", "board.ts")), "mcp/inbox.ts and mcp/board.ts are gone");
		ok((wHost.handlers.get("before_agent_start") ?? []).length >= 2, "before_agent_start handlers");
		strictEqual((wHost.handlers.get("tool_call") ?? []).length, 1);
		ok((wHost.handlers.get("session_start") ?? []).length >= 1, "session_start handler");
		deepStrictEqual(wHost.commands, ["bot"]);
		strictEqual(netCalls.length, 0);
		strictEqual(mHost.getExecCalls(), 0);
		strictEqual(wHost.getExecCalls(), 0);
	});

	await check("U1: loading the plugin in a bot home arms no timer, leases the home and no schedule", async () => {
		const bot = createBot("u1home", { name: "U1 Home" }, process.env.WAYNE_BOTS_DIR);
		const { ctx, intervals } = mainCtx(bot.home, "u1-sess");
		const host = await loadWithSessionStart(ctx);
		try {
			strictEqual(intervals.length, 0, "no ctx.setInterval call from the plugin");
			const owners = await listOwners();
			ok(!owners.some((o) => o.chatId.startsWith("wayne-inbox-schedule:") && o.pid === process.pid), "no schedule lease is owned by this pid");
			const home = owners.find((o) => o.chatId === leaseIds(bot).home);
			ok(home && home.pid === process.pid, `the home lease ${leaseIds(bot).home} is owned by this pid: ${JSON.stringify(home)}`);
		} finally {
			for (const fn of host.handlers.get("session_shutdown") ?? []) await fn({}, ctx);
		}
	});

	await check("U2: loading the plugin outside every bot home holds no lease, arms no timer and registers no inbox or bot status part", async () => {
		const { ctx, intervals } = mainCtx(tmp, "u2-sess");
		const host = await loadWithSessionStart(ctx);
		try {
			strictEqual(intervals.length, 0, "no timer outside a bot home");
			const owners = await listOwners();
			ok(!owners.some((o) => o.pid === process.pid), `no lease is owned by this pid: ${JSON.stringify(owners)}`);
			const parts = globalThis[Symbol.for("wayne.pi-ext.status-row")];
			ok(!parts?.has("bot"), "no bot status part");
			ok(!parts?.has("inbox") || parts.get("inbox") === undefined, "no inbox status part outside a home");
		} finally {
			for (const fn of host.handlers.get("session_shutdown") ?? []) await fn({}, ctx);
		}
	});

	await check("U23: both packages share globalThis comms status row with separate parts", async () => {
		const statuses = new Map();
		const timers = new Map();
		let nextTimer = 1;
		const ctx = {
			agent: { kind: "main" },
			hasUI: true,
			cwd: tmp,
			sessionManager: { getSessionId: () => "load-sess", getCwd: () => tmp },
			ui: {
				setStatus: (k, v) => statuses.set(k, v),
				notify: () => {},
				theme: { fg: (_c, s) => s },
			},
			setInterval(fn) {
				const id = nextTimer++;
				timers.set(id, fn);
				return id;
			},
			clearTimer(id) {
				timers.delete(id);
			},
		};
		for (const fn of mHost.handlers.get("session_start") ?? []) await fn({}, ctx);
		for (const fn of wHost.handlers.get("session_start") ?? []) await fn({}, ctx);

		const parts = globalThis[Symbol.for("wayne.pi-ext.status-row")];
		ok(parts instanceof Map, "shared status-row Map must exist");
		ok(parts.has("teams"), `missing teams part: ${[...parts.keys()]}`);
		ok(parts.has("outlook"), `missing outlook part: ${[...parts.keys()]}`);
		ok(!parts.has("bot"), "the plugin owns no bot status part");
		const comms = statuses.get("comms") ?? "";
		ok(comms.includes("Teams:") && comms.includes("Outlook:"), comms);

		for (const fn of mHost.handlers.get("session_shutdown") ?? []) await fn({}, ctx);
		for (const fn of wHost.handlers.get("session_shutdown") ?? []) await fn({}, ctx);
	});
} finally {
	if (origBots === undefined) delete process.env.WAYNE_BOTS_DIR;
	else process.env.WAYNE_BOTS_DIR = origBots;
	if (origInbox === undefined) delete process.env.WAYNE_INBOX_DIR;
	else process.env.WAYNE_INBOX_DIR = origInbox;
	if (origHome === undefined) delete process.env.HOME;
	else process.env.HOME = origHome;
	await settleBoardAuto();
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
