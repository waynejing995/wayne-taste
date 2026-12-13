/**
 * wayne-bot for omp: home binding, slash command `/bot`, kill guard, and dispatch prompt. The schedule and
 * the board run in wayne-botd; this plugin only holds the main session's home lease and delivers to it. The
 * ledger and board run as `wb` through Bash; no tool is registered.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { registerBotCommand } from "./bots/command.ts";
import {
	configureHome,
	homeBot,
	homeCtx,
	homeError,
	homeOwner,
	onAgentEnd,
	refresh,
	refreshDaemonMark,
	releaseHome,
	setCompacting,
	syncHome,
} from "./bots/home.ts";
import { defaultBotSlug, findBot } from "./bots/registry.ts";
import { setStatusPart } from "./core/status-row.ts";
import { KILL_VERB, killGuard, readAgents } from "./inbox/cli/agents.ts";
import { isSetUp } from "./inbox/cli/setup.ts";
import { storeForBot, type InboxStore } from "./inbox/cli/store.ts";
import { contextInject } from "./inbox/context-inject.ts";
import { dispatchPrompt } from "./inbox/dispatch-prompt.ts";
import { registerChannelBoardListener } from "./bots/channel-board.ts";

/** The default bot's store, or undefined while its profile is broken: dispatch and the kill guard stay off, and `/bot` names the error. */
function tryDefaultStore(): InboxStore | undefined {
	try {
		return storeForBot(findBot(defaultBotSlug()));
	} catch {
		return undefined;
	}
}

export default function (pi: ExtensionAPI) {
	registerChannelBoardListener();

	const bindMainHome = (fallbackCtx?: ExtensionContext) => {
		configureHome({
			send: (message, options) => pi.sendMessage(message, options),
			status: (line) => {
				const ctx = homeCtx() ?? fallbackCtx;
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

	dispatchPrompt(pi, () => {
		const store = tryDefaultStore();
		return store ? isSetUp(store) : false;
	});

	pi.on("before_agent_start", async (_event, ctx) => {
		if (ctx.agent?.kind === "main" && ctx.hasUI !== false) await syncHome(ctx);
		return undefined;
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

	registerBotCommand(pi, { homeBot, homeOwner, homeError, syncHome, refresh, refreshDaemonMark });

	pi.on("session_start", async (_event, ctx) => {
		if (ctx.agent?.kind !== "main") return;
		if (ctx.hasUI !== false) bindMainHome(ctx);
		setCompacting(false);
		await syncHome(ctx);
	});

	pi.on("session_switch", async (_event, ctx) => {
		if (ctx.agent && ctx.agent.kind !== "main") return;
		if (ctx.hasUI !== false) bindMainHome(ctx);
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
			releaseHome();
		}
	});
}
