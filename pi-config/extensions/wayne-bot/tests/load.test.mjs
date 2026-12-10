/**
 * U23: Package load isolation and shared `comms` status row.
 *
 * Loading m365 registers only teams_* and outlook_* tools and commands outlook, teams.
 * Loading wayne-bot registers the 17 inbox_* and 5 board_* tools once each and command bot only (no inbox).
 * Both write their parts onto the shared `globalThis[Symbol.for("wayne.pi-ext.status-row")]` Map.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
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

	await check("U23/U10: wayne-bot registers all 17 inbox_* and 5 board_* tools once each and command bot only (no inbox)", () => {
		deepStrictEqual([...wHost.tools].sort(), [
			"board_comment",
			"board_create",
			"board_list",
			"board_show",
			"board_update",
			"inbox_agent_add",
			"inbox_agent_close",
			"inbox_agent_ls",
			"inbox_ask",
			"inbox_done",
			"inbox_fact",
			"inbox_fact_drop",
			"inbox_facts",
			"inbox_hint_add",
			"inbox_hint_done",
			"inbox_ls",
			"inbox_pr_unwatch",
			"inbox_pr_watch",
			"inbox_search",
			"inbox_set",
			"inbox_then",
			"inbox_then_done",
		]);
		deepStrictEqual(wHost.commands, ["bot"]);
		strictEqual(netCalls.length, 0);
		strictEqual(mHost.getExecCalls(), 0);
		strictEqual(wHost.getExecCalls(), 0);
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
		ok(parts.has("bot"), `missing bot part: ${[...parts.keys()]}`);
		const comms = statuses.get("comms") ?? "";
		ok(comms.includes("Teams:") && comms.includes("Outlook:") && comms.includes("bot "), comms);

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
