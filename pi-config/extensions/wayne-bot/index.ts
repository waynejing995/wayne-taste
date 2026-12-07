/**
 * wayne-bot for omp: per-bot heartbeat, agent tools, slash command `/bot`, kill guard, and dispatch prompt.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claim, describeOwner } from "pi-ext-m365/lease";
import { registerBotCommand } from "./bots/command.ts";
import { Heartbeat } from "./bots/heartbeat.ts";
import { createHost } from "./bots/host.ts";
import { BotConfigError, defaultBotSlug, findBot, leaseIds, listBots, type BotProfile } from "./bots/registry.ts";
import { setStatusPart } from "./core/status-row.ts";
import { KILL_VERB, killGuard, type AgentEntry } from "./inbox/cli/agents.ts";
import { AGENT_LIST, readList } from "./inbox/cli/lists.ts";
import { isSetUp } from "./inbox/cli/setup.ts";
import { openStore, type InboxStore } from "./inbox/cli/store.ts";
import { dispatchPrompt } from "./inbox/dispatch-prompt.ts";
import legacyDelivery from "./inbox/index.ts";
import { makeInboxTools } from "./mcp/inbox.ts";

let processHeartbeat: Heartbeat | undefined;

function tryDefaultStore(): InboxStore | undefined {
	try {
		return openStore(findBot(defaultBotSlug()).inbox);
	} catch {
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
					cwd: ctx?.cwd ?? process.cwd(),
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
				setStatusPart(
					ctx.ui,
					"bot",
					line === undefined
						? undefined
						: line.includes("⚠") || line.includes(" gap ")
							? ctx.ui.theme.fg("warning", line)
							: ctx.ui.theme.fg("dim", line),
				);
			},
		});
	}
	return processHeartbeat;
}

export default function (pi: ExtensionAPI) {
	const heartbeat = getHeartbeat();

	for (const tool of makeInboxTools(() => undefined)) {
		pi.registerTool(tool as Parameters<ExtensionAPI["registerTool"]>[0]);
	}

	dispatchPrompt(pi, () => {
		const store = tryDefaultStore();
		return store ? isSetUp(store) : false;
	});

	pi.on("tool_call", (event) => {
		const command = event.input.command;
		if (event.toolName !== "bash" || typeof command !== "string" || !KILL_VERB.test(command)) return undefined;
		const store = tryDefaultStore();
		if (!store || !isSetUp(store)) return undefined;
		const reason = killGuard(command, readList(store, AGENT_LIST) as unknown as AgentEntry[]);
		return reason ? { block: true, reason } : undefined;
	});

	registerBotCommand(pi, heartbeat);

	pi.on("session_start", (_event, ctx) => {
		if (ctx.agent?.kind === "main" && ctx.hasUI) heartbeat.arm(ctx);
	});

	pi.on("session_switch", (_event, ctx) => {
		if (ctx.agent?.kind === "main" && ctx.hasUI) heartbeat.rebind(ctx);
	});

	pi.on("session_shutdown", (_event, ctx) => {
		const c = ctx as ExtensionContext | undefined;
		if (!c?.agent || (c.agent.kind === "main" && c.hasUI !== false)) heartbeat.stop();
	});

	// Keep default-bot card delivery active until I7 replaces it with HomeBinding.
	legacyDelivery(pi, tryDefaultStore);
}
