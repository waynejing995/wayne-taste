/**
 * wayne-bot as an MCP server (stdio): the 12 inbox_* tools plus inbox_watch for Claude Code's channel.
 *
 *   bun mcp/server.ts
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { Type } from "typebox";
import { Value } from "typebox/value";
import { defaultBotSlug, findBot } from "../bots/registry.ts";
import type { ToolContent, ToolContext, ToolDef, ToolResult } from "../core/tool.ts";
import { openStore, type InboxStore } from "../inbox/cli/store.ts";
import { CHANNEL_INSTRUCTIONS, type ChannelEvent, type InboxChannel, type Push, startInboxChannel } from "./channel.ts";
import { makeInboxTools } from "./inbox.ts";

const NAME = "wayne-bot";
const VERSION = "1.0.0";

const context: ToolContext = {
	cwd: process.cwd(),
	hasUI: false,
	isIdle: () => true,
	ui: { notify: (message, type = "info") => console.error(`[${NAME}] ${type}: ${message}`) },
	sessionManager: { getSessionId: () => `mcp-${process.pid}` },
};

function canTakePushes(server: Server): boolean {
	const caps = server.getClientCapabilities() as { experimental?: Record<string, unknown> } | undefined;
	return caps?.experimental?.["claude/channel"] !== undefined || server.getClientVersion()?.name === "claude-code";
}

function mcpContent(content: ToolContent[]): { type: "text"; text: string }[] {
	return content.flatMap((part) => (part.type === "text" ? [{ type: "text" as const, text: part.text }] : []));
}

export function createServer(store: InboxStore = openStore(findBot(defaultBotSlug()).inbox)): Server {
	const tools: ToolDef[] = [...makeInboxTools(() => undefined)];
	let channel: InboxChannel | undefined;

	const noPush = () => `${server.getClientVersion()?.name ?? "this client"} cannot receive pushed events (it neither advertises claude/channel nor is Claude Code)`;
	const text = (t: string): ToolResult => ({ content: [{ type: "text", text: t }], details: {} });
	const LIVE_ONLY =
		" Over MCP this works only in an interactive Claude Code session started with " +
		"--dangerously-load-development-channels server:wayne-bot: anywhere else (claude -p, a session without the flag, " +
		"or an org policy that disables channels) Claude Code drops the cards silently, so start a watch only when the user asks in such a session.";

	tools.push({
		name: "inbox_watch",
		label: "Inbox Watch",
		description:
			"Push the user's inbox cards into this session: start takes the inbox lease when " +
			"no other session holds it (otherwise it says who does, and takes nothing), stop releases it, status says " +
			`who delivers the inbox. Start only when the user asks.${LIVE_ONLY}`,
		parameters: Type.Object({ action: Type.Union([Type.Literal("start"), Type.Literal("stop"), Type.Literal("status")], { description: "What to do" }) }),
		async execute(_id, params) {
			const action = (params as { action: "start" | "stop" | "status" }).action;
			if (action === "start") {
				if (!channel) throw new Error(`inbox_watch start is refused: ${noPush()}.`);
				return text(await channel.inbox.start());
			}
			if (action === "stop") return text(channel ? channel.inbox.stop() : "This session does not watch the inbox.");
			return text(channel ? await channel.inbox.status() : `This session does not watch the inbox: ${noPush()}.`);
		},
	});

	const server = new Server({ name: NAME, version: VERSION }, { capabilities: { tools: {}, experimental: { "claude/channel": {} } }, instructions: CHANNEL_INSTRUCTIONS });

	server.setRequestHandler(ListToolsRequestSchema, async () => ({
		tools: tools.map((t) => ({ name: t.name, title: t.label, description: t.description, inputSchema: t.parameters as { type: "object" } })),
	}));

	server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
		const tool = tools.find((t) => t.name === request.params.name);
		if (!tool) return { isError: true, content: [{ type: "text", text: `unknown tool: ${request.params.name}` }] };
		const args = request.params.arguments ?? {};
		if (!Value.Check(tool.parameters, args)) {
			const why = [...Value.Errors(tool.parameters, args)].map((e) => `${e.instancePath || "/"} ${e.message}`).join("; ");
			return { isError: true, content: [{ type: "text", text: `invalid arguments for ${tool.name}: ${why}` }] };
		}
		try {
			const result: ToolResult = await tool.execute(String(extra.requestId), args, extra.signal, undefined, context);
			return { content: mcpContent(result.content) };
		} catch (e) {
			return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] };
		}
	});

	server.oninitialized = () => {
		if (!canTakePushes(server)) {
			console.error(`[${NAME}] ${noPush()}: tools only, no channel`);
			return;
		}
		const pushEvent: Push = (event: ChannelEvent) =>
			server.notification({ method: "notifications/claude/channel", params: { content: event.content, meta: { kind: event.kind, ...event.meta } } });
		const started = startInboxChannel(pushEvent, store);
		channel = started;
		server.onclose = () => started.stop();
	};
	return server;
}

if (import.meta.main) {
	console.log = console.error;
	const server = createServer();
	await server.connect(new StdioServerTransport());
	process.stdin.on("close", () => void server.close().finally(() => process.exit(0)));
}
