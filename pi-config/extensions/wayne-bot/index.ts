/**
 * wayne-bot for omp: per-bot heartbeat, home binding, agent tools, slash command `/bot`, kill guard, and dispatch prompt.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claim, describeOwner } from "pi-ext-m365/lease";
import { registerBotCommand } from "./bots/command.ts";
import { Heartbeat } from "./bots/heartbeat.ts";
import {
	configureHome,
	homeBot,
	homeCtx,
	homeError,
	homeOwner,
	liveCwd,
	onAgentEnd,
	releaseHome,
	setCompacting,
	syncHome,
	tick as homeTick,
} from "./bots/home.ts";
import { createHost } from "./bots/host.ts";
import { BotConfigError, defaultBotSlug, findBot, leaseIds, listBots, type BotProfile } from "./bots/registry.ts";
import { setStatusPart } from "./core/status-row.ts";
import type { ToolContext } from "./core/tool.ts";
import { KILL_VERB, killGuard, readAgents } from "./inbox/cli/agents.ts";
import { isSetUp } from "./inbox/cli/setup.ts";
import { storeForBot, type InboxStore } from "./inbox/cli/store.ts";
import { contextInject } from "./inbox/context-inject.ts";
import { dispatchPrompt } from "./inbox/dispatch-prompt.ts";
import { registerChannelBoardListener } from "./board/auto-listener.ts";
import { makeBoardTools } from "./mcp/board.ts";
import { makeInboxTools } from "./mcp/inbox.ts";

let processHeartbeat: Heartbeat | undefined;
let defaultBotError: string | undefined;

function tryDefaultStore(): InboxStore | undefined {
	try {
		const store = storeForBot(findBot(defaultBotSlug()));
		defaultBotError = undefined;
		return store;
	} catch (e) {
		defaultBotError = e instanceof Error ? e.message : String(e);
		return undefined;
	}
}

function getHeartbeat(): Heartbeat {
	if (!processHeartbeat) {
		processHeartbeat = new Heartbeat({
			bots: listBots,
			claim: async (id) => {
				const ctx = processHeartbeat?.currentCtx();
				const bot = listBots().find((b): b is BotProfile => !(b instanceof BotConfigError) && leaseIds(b).heartbeat === id);
				const res = await claim({
					chatId: id,
					label: `wayne-bot heartbeat ${bot?.slug ?? "unknown"}`,
					pid: process.pid,
					sessionId: ctx?.sessionManager?.getSessionId?.() ?? "",
					cwd: ctx ? liveCwd(ctx) : process.cwd(),
					since: new Date().toISOString(),
				});
				return "owner" in res ? { owner: describeOwner(res.owner) } : res.lease;
			},
			host: (bot) =>
				createHost(bot, {
					getCtx: () => processHeartbeat?.currentCtx(),
					onUpdate: () => processHeartbeat?.refreshStatus(),
				}),
			now: () => ({ wall: Date.now(), mono: performance.now() }),
			status: (line) => {
				const ctx = processHeartbeat?.currentCtx();
				if (!ctx?.hasUI) return;
				if (line === undefined) {
					setStatusPart(ctx.ui, "bot", undefined);
					return;
				}
				tryDefaultStore();
				const full = defaultBotError
					? line.includes("⚠")
						? `${line}; ${defaultBotError}`
						: `${line} ⚠ ${defaultBotError}`
					: line;
				setStatusPart(
					ctx.ui,
					"bot",
					full.includes("⚠") || full.includes(" gap ")
						? ctx.ui.theme.fg("warning", full)
						: ctx.ui.theme.fg("dim", full),
				);
			},
			homeTick: (at) => {
				homeTick(at, processHeartbeat?.currentCtx());
			},
		});
	}
	return processHeartbeat;
}

export default function (pi: ExtensionAPI) {
	registerChannelBoardListener();
	const heartbeat = getHeartbeat();

	const bindMainHome = (fallbackCtx?: ExtensionContext) => {
		configureHome({
			send: (message, options) => pi.sendMessage(message, options),
			status: (line) => {
				const ctx = homeCtx() ?? processHeartbeat?.currentCtx() ?? fallbackCtx;
				if (!ctx?.hasUI) return;
				setStatusPart(
					ctx.ui,
					"inbox",
					line === undefined
						? undefined
						: line.includes("⚠")
							? ctx.ui.theme.fg("error", line)
							: ctx.ui.theme.fg("dim", line),
				);
			},
		});
	};

	const botFor = async (ctx: ToolContext) => {
		await syncHome(ctx as unknown as ExtensionContext);
		return homeBot()?.slug;
	};
	for (const tool of [...makeInboxTools(botFor), ...makeBoardTools(botFor)]) {
		pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
	}

	dispatchPrompt(pi, () => {
		const store = tryDefaultStore();
		return store ? isSetUp(store) : false;
	});
	contextInject(pi, () => homeBot());

	pi.on("tool_call", (event) => {
		const command = event.input.command;
		if (event.toolName !== "bash" || typeof command !== "string" || !KILL_VERB.test(command)) return undefined;
		const store = tryDefaultStore();
		if (!store || !isSetUp(store)) return undefined;
		const reason = killGuard(command, readAgents(store));
		return reason ? { block: true, reason } : undefined;
	});

	registerBotCommand(pi, heartbeat, { homeBot, homeOwner, homeError, syncHome });

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		if (ctx.hasUI !== false) bindMainHome(ctx);
		if (ctx.hasUI) heartbeat.arm(ctx);
		setCompacting(false);
		await syncHome(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => {
		if (ctx.agent && ctx.agent.kind !== "main") return;
		if (ctx.hasUI !== false) {
			bindMainHome(ctx);
			heartbeat.rebind(ctx);
		}
		setCompacting(false);
		await syncHome(ctx);
	});

	pi.on("agent_end", (event, ctx) => {
		if (ctx.agent && ctx.agent.kind !== "main") return;
		onAgentEnd(event, ctx);
	});

	pi.on("session_before_compact", (_event, ctx) => {
		if (ctx.agent && ctx.agent.kind !== "main") return;
		setCompacting(true);
	});

	pi.on("session_compact", (_event, ctx) => {
		if (ctx.agent && ctx.agent.kind !== "main") return;
		setCompacting(false);
		onAgentEnd(undefined, ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const c = ctx as ExtensionContext | undefined;
		if (!c?.agent || (c.agent.kind === "main" && c.hasUI !== false)) {
			heartbeat.stop();
			releaseHome();
		}
	});
}
