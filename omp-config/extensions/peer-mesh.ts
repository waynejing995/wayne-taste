import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { dlopen } from "bun:ffi";
import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import {
	HEARTBEAT_MS,
	HISTORY_DEFAULT_LIMIT,
	HISTORY_MAX_LIMIT,
	LEASE_MS,
	MAX_TEXT_BYTES,
	SEND_TIMEOUT_MS,
	formatInbound,
	nextBackoff,
	parseEnvFile,
	parseHubFrame,
	peerAddress,
	resolveConfig,
	type ClientFrame,
	PROTOCOL_VERSION,
	type HubFrame,
} from "../peer-mesh/protocol.ts";

const PEER_TOOLS = ["peer_list", "peer_send", "peer_history"];
const AUTH_PROBE_TIMEOUT_MS = 10_000;
type RootContext = {
	hasUI: boolean;
	mode: string;
	agent?: { kind?: string };
	cwd: string;
	ui: { notify(message: string, level?: string): void; setStatus(key: string, text?: string): void };
	sessionManager: { getSessionId(): string };
	setInterval(fn: () => unknown, ms: number): unknown;
	setTimeout(fn: () => unknown, ms: number): unknown;
	clearTimer(timer: unknown): void;
};
type ToolResult = { content: Array<{ type: "text"; text: string }>; details?: unknown; isError?: boolean };
type PendingKind = "send" | "list" | "history";
type Pending = {
	kind: PendingKind;
	frame: Extract<ClientFrame, { req: string }>;
	resolve(result: ToolResult): void;
	timer: unknown;
	target?: string;
	abort?: AbortSignal;
};

type MeshPi = ExtensionAPI & {
	on: (name: string, handler: (event: unknown, ctx: RootContext) => unknown) => void;
	zod: {
		object(shape: Record<string, unknown>): unknown;
		string(): unknown;
		number(): unknown;
		enum(values: string[]): unknown;
	};
	getActiveTools(): string[];
	setActiveTools(names: string[]): unknown;
	sendUserMessage(text: string, options: { deliverAs: "followUp" | "steer"; attribution: "agent" }): void | Promise<void>;
};

const LOCK_EX_NB = 6;
let flockFn: ((fd: number, operation: number) => number) | undefined;

function flock(fd: number, operation: number): number {
	flockFn ??= dlopen(process.platform === "darwin" ? "libc.dylib" : "libc.so.6", {
		flock: { args: ["i32", "i32"], returns: "i32" },
	}).symbols.flock;
	return flockFn(fd, operation);
}

function homeDirectory(): string {
	return process.env.HOME || os.homedir();
}

function configTextPath(): string {
	return process.env.PEER_MESH_ENV || path.join(homeDirectory(), ".wayne", "secrets", "peer-mesh.env");
}

function isRoot(ctx: RootContext): boolean {
	return ctx.hasUI === true && ctx.mode === "tui" && ctx.agent?.kind === "main";
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function readEnvFile(): { file: Record<string, string>; unsafeMode: boolean } {
	const envPath = configTextPath();
	try {
		const stat = fs.statSync(envPath);
		if (!stat.isFile()) throw new Error("not a file");
		return { file: parseEnvFile(fs.readFileSync(envPath, "utf8")), unsafeMode: (stat.mode & 0o077) !== 0 };
	} catch (error) {
		if (fs.existsSync(envPath)) console.error(`peer-mesh: cannot read ${envPath}: ${errorText(error)}`);
		return { file: {}, unsafeMode: false };
	}
}

export default function peerMesh(inputPi: ExtensionAPI): void {
	const pi = inputPi as MeshPi;
	const { file, unsafeMode } = readEnvFile();
	const resolved = resolveConfig(process.env, file);
	if (resolved.kind === "off") return;

	let ctx: RootContext | undefined;
	let started = false;
	let stopped = false;
	let receiverReady = false;
	let address: string | undefined;
	let receiverFile: string | undefined;
	let lockFd: number | undefined;
	let config = resolved.kind === "on" ? resolved.config : undefined;
	const receiverIds = new Set<string>();
	const injecting = new Set<string>();
	const pending = new Map<string, Pending>();
	const notifiedErrors = new Set<string>();
	let current: WebSocket | undefined;
	let welcomed = false;
	let connectGeneration = 0;
	let reconnectTimer: unknown;
	let heartbeatTimer: unknown;
	let reconnectDelay = 0;
	let lastFrameAt = 0;
	let localReconnect = false;
	let partialWarned = false;
	let modeWarned = false;
	let chainParent: { msg_id: string; hop: number } | undefined;
	let settledParent: { msg_id: string; hop: number } | undefined;
	const pendingParents = new Map<string, number>();
	let peerCount = 0;

	function notify(message: string, level = "error"): void {
		if (!ctx) return;
		if (level === "error") {
			if (notifiedErrors.has(message)) return;
			notifiedErrors.add(message);
		}
		ctx.ui.notify(message, level);
	}

	function status(text: string | undefined): void {
		ctx?.ui.setStatus("peer-mesh", text);
	}

	function refreshChainParent(): void {
		let next = settledParent;
		for (const [msgId, hop] of pendingParents) {
			if (!next || hop > next.hop) next = { msg_id: msgId, hop };
		}
		chainParent = next;
	}

	function surface(error: unknown): void {
		const message = errorText(error);
		status(`mesh: ${message}`);
		notify(`peer-mesh: ${message}`);
	}

	function safe<Args extends unknown[], Result>(fn: (...args: Args) => Result): (...args: Args) => Result {
		return (...args: Args) => {
			try {
				const result = fn(...args);
				if (result instanceof Promise) return result.catch((error) => surface(error)) as Result;
				return result;
			} catch (error) {
				surface(error);
				return undefined as Result;
			}
		};
	}

	function persistReceiverIds(): void {
		if (!receiverFile) return;
		fs.mkdirSync(path.dirname(receiverFile), { recursive: true, mode: 0o700 });
		fs.chmodSync(path.dirname(receiverFile), 0o700);
		const temp = `${receiverFile}.tmp`;
		fs.writeFileSync(temp, JSON.stringify([...receiverIds]));
		fs.renameSync(temp, receiverFile);
	}

	function acquireAddressLock(lockPath: string): boolean {
		if (lockFd !== undefined) return true;
		fs.mkdirSync(path.dirname(lockPath), { recursive: true, mode: 0o700 });
		fs.chmodSync(path.dirname(lockPath), 0o700);
		const fd = fs.openSync(lockPath, fs.constants.O_RDWR | fs.constants.O_CREAT, 0o600);
		if (flock(fd, LOCK_EX_NB) !== 0) {
			const text = fs.readFileSync(lockPath, "utf8");
			fs.closeSync(fd);
			const holder = /^\d+$/.test(text.trim()) ? `pid ${text.trim()}` : "another process";
			status(`mesh: address in use by ${holder}`);
			notify(`peer-mesh: address ${address} in use by ${holder}`);
			return false;
		}
		fs.ftruncateSync(fd, 0);
		fs.writeSync(fd, String(process.pid), 0);
		lockFd = fd;
		return true;
	}

	function loadReceiverIds(): boolean {
		if (!address) return false;
		const clientDir = path.join(homeDirectory(), ".wayne", "peer-mesh", "client");
		receiverFile = path.join(clientDir, `${address}.json`);
		const lockPath = path.join(clientDir, `${address}.lock`);
		try {
			if (!acquireAddressLock(lockPath)) return false;
			if (fs.existsSync(receiverFile)) {
				const parsed: unknown = JSON.parse(fs.readFileSync(receiverFile, "utf8"));
				if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) throw new Error("receiver set is not a JSON string array");
				receiverIds.clear();
				for (const id of parsed) receiverIds.add(id);
			} else {
				receiverIds.clear();
			}
			notifiedErrors.delete("peer-mesh: receiver file unreadable");
			receiverReady = true;
			return true;
		} catch {
			receiverReady = false;
			status("mesh: receiver file unreadable");
			notify("peer-mesh: receiver file unreadable");
			return false;
		}
	}

	function send(frame: ClientFrame): boolean {
		if (!current || current.readyState !== WebSocket.OPEN || !welcomed) return false;
		try {
			current.send(JSON.stringify(frame));
			return true;
		} catch (error) {
			surface(error);
			return false;
		}
	}

	function clearHeartbeat(): void {
		if (heartbeatTimer !== undefined && ctx) ctx.clearTimer(heartbeatTimer);
		heartbeatTimer = undefined;
	}

	function scheduleReconnect(): void {
		if (stopped || current || reconnectTimer !== undefined || !ctx) return;
		reconnectDelay = nextBackoff(reconnectDelay, Math.random);
		status("mesh ↻");
		reconnectTimer = ctx.setTimeout(safe(() => {
			reconnectTimer = undefined;
			connect();
		}), reconnectDelay);
	}

	async function probeAuth(): Promise<void> {
		if (!config || !ctx) return;
		const generation = connectGeneration;
		const probeCtx = ctx;
		const url = new URL(config.url);
		url.protocol = url.protocol === "wss:" ? "https:" : "http:";
		url.pathname = "/v1/auth";
		url.search = "";
		url.hash = "";
		const abort = new AbortController();
		const timer = probeCtx.setTimeout(() => abort.abort(), AUTH_PROBE_TIMEOUT_MS);
		try {
			const response = await fetch(url, {
				headers: { Authorization: `Bearer ${config.token}` },
				signal: abort.signal,
			});
			if (generation !== connectGeneration || current) return;
			if (response.status === 401) {
				stopped = true;
				status("mesh: auth failed");
				notify("peer-mesh: auth failed");
				return;
			}
			scheduleReconnect();
		} catch {
			if (generation !== connectGeneration || current) return;
			scheduleReconnect();
		} finally {
			probeCtx.clearTimer(timer);
		}
	}

	async function deliver(frame: Extract<HubFrame, { t: "deliver" }>): Promise<void> {
		if (receiverIds.has(frame.msg_id)) {
			send({ t: "ack", msg_id: frame.msg_id });
			return;
		}
		if (injecting.has(frame.msg_id)) return;
		injecting.add(frame.msg_id);
		pendingParents.set(frame.msg_id, frame.hop);
		refreshChainParent();
		try {
			await pi.sendUserMessage(formatInbound(frame), { deliverAs: frame.deliver_as, attribution: "agent" });
		} catch (error) {
			pendingParents.delete(frame.msg_id);
			refreshChainParent();
			notify(`peer-mesh: delivery failed: ${errorText(error)}`);
			return;
		} finally {
			injecting.delete(frame.msg_id);
		}
		if (pendingParents.delete(frame.msg_id) && (!settledParent || frame.hop > settledParent.hop)) settledParent = { msg_id: frame.msg_id, hop: frame.hop };
		refreshChainParent();
		receiverIds.add(frame.msg_id);
		try {
			persistReceiverIds();
		} catch (error) {
			notify(`peer-mesh: receiver write failed: ${errorText(error)}`);
		}
		send({ t: "ack", msg_id: frame.msg_id });
	}

	function completePending(req: string, frame: HubFrame): void {
		const entry = pending.get(req);
		if (!entry) return;
		pending.delete(req);
		if (ctx) ctx.clearTimer(entry.timer);
		if (frame.t === "error") {
			const candidates = frame.candidates?.length ? ` (${frame.candidates.join(", ")})` : "";
			entry.resolve({ content: [{ type: "text", text: `${frame.code}: ${frame.message}${candidates}` }], isError: true });
			return;
		}
		if (frame.t === "sent" && entry.kind === "send") {
			entry.resolve({
				content: [{ type: "text", text: `sent ${frame.msg_id} to ${frame.to}: ${frame.status}, hop ${frame.hop}` }],
				details: { msg_id: frame.msg_id, to: frame.to, status: frame.status, hop: frame.hop },
			});
			return;
		}
		if (frame.t === "peers" && entry.kind === "list") {
			const lines = frame.peers.map((peer) => `${peer.peer}${peer.peer === address ? " (this session)" : ""} · ${peer.online ? "online" : "offline"} · ${new Date(peer.last_seen).toISOString()} · ${peer.cwd}`);
			entry.resolve({ content: [{ type: "text", text: lines.join("\n") }], details: { peers: frame.peers } });
			return;
		}
		if (frame.t === "history" && entry.kind === "history") {
			const lines = frame.messages.map((message) => `${new Date(message.created_at).toISOString()} · ${message.from} → ${message.to} · ${message.status} · hop ${message.hop} · ${message.text.slice(0, 200)}`);
			entry.resolve({ content: [{ type: "text", text: lines.join("\n") }], details: { messages: frame.messages } });
		}
	}

	function handleFrame(raw: unknown): void | Promise<void> {
		lastFrameAt = Date.now();
		const parsed = parseHubFrame(typeof raw === "string" ? raw : String(raw));
		if ("error" in parsed) {
			status(`mesh: ${parsed.message}`);
			notify(`peer-mesh: bad frame: ${parsed.message}`);
			return;
		}
		switch (parsed.t) {
			case "welcome":
				notifiedErrors.clear();
				welcomed = true;
				reconnectDelay = 0;
				if (reconnectTimer !== undefined && ctx) ctx.clearTimer(reconnectTimer);
				reconnectTimer = undefined;
				status("mesh ● 1");
				for (const id of receiverIds) send({ t: "ack", msg_id: id });
				for (const entry of pending.values()) send(entry.frame);
				send({ t: "list", req: "__peer_mesh_status__" });
				clearHeartbeat();
				heartbeatTimer = ctx?.setInterval(safe(() => {
					if (!current || current.readyState !== WebSocket.OPEN) return;
					if (Date.now() - lastFrameAt > LEASE_MS) {
						current.close(4000, "lease expired");
						return;
					}
					send({ t: "hb" });
				}), HEARTBEAT_MS);
				break;
			case "deliver":
				return deliver(parsed);
			case "acked":
				if (receiverIds.delete(parsed.msg_id)) {
					try {
						persistReceiverIds();
					} catch (error) {
						notify(`peer-mesh: receiver write failed: ${errorText(error)}`);
					}
				}
				break;
			case "sent":
			case "peers":
			case "history":
				if (parsed.t === "peers") {
					peerCount = parsed.peers.filter((peer) => peer.online).length;
					status(`mesh ● ${peerCount}`);
				}
				completePending(parsed.req, parsed);
				break;
			case "error":
				if (parsed.req) completePending(parsed.req, parsed);
				else {
					status(`mesh: ${parsed.code}`);
					notify(`peer-mesh: ${parsed.code}: ${parsed.message}`);
				}
				break;
			case "notice":
				notify(`peer-mesh: ${parsed.message}`, parsed.kind === "expired" ? "warning" : "error");
				break;
			case "hb_ok":
				break;
		}
	}

	function connect(): void {
		if (stopped || !ctx || !config || !address || !receiverReady || current || reconnectTimer !== undefined) return;
		connectGeneration++;
		const socket = new WebSocket(config.url, { headers: { Authorization: `Bearer ${config.token}` } });
		current = socket;
		welcomed = false;
		status("mesh ↻");
		socket.addEventListener("open", safe(() => {
			if (current !== socket || stopped) return;
			lastFrameAt = Date.now();
			const name = address!.split(":").slice(1).join(":");
			const host = address!.slice(0, -(name.length + 1));
			socket.send(JSON.stringify({
				t: "hello",
				v: PROTOCOL_VERSION,
				peer: address,
				host,
				name,
				session: ctx!.sessionManager.getSessionId(),
				cwd: ctx!.cwd,
			} satisfies ClientFrame));
		}));
		socket.addEventListener("message", safe((event: MessageEvent) => {
			if (current !== socket || stopped) return;
			return handleFrame(event.data);
		}));
		socket.addEventListener("error", safe((event: Event) => {
			if (current !== socket || stopped) return;
			const detail = "message" in event ? String(event.message) : "websocket error";
			status(`mesh: ${detail}`);
		}));
		socket.addEventListener("close", safe(async (event: CloseEvent) => {
			if (current !== socket) return;
			current = undefined;
			welcomed = false;
			clearHeartbeat();
			if (event.code === 4409) {
				stopped = true;
				status("mesh: replaced by another session");
				notify("peer-mesh: replaced by another session");
				return;
			}
			if (stopped && !localReconnect) return;
			if (localReconnect) {
				localReconnect = false;
				connect();
				return;
			}
			await probeAuth();
		}));
	}

	function rootError(): ToolResult {
		return { content: [{ type: "text", text: "peer-mesh runs only in the root interactive session" }], isError: true };
	}

	function queueRequest(kind: PendingKind, frame: Extract<ClientFrame, { req: string }>, target: string | undefined, abort?: AbortSignal): Promise<ToolResult> {
		return new Promise((resolve) => {
			if (!ctx) return resolve(rootError());
			const timer = ctx.setTimeout(safe(() => {
				const entry = pending.get(frame.req);
				if (!entry) return;
				pending.delete(frame.req);
				const msgId = entry.kind === "send" && entry.frame.t === "send" ? entry.frame.msg_id : frame.req;
				resolve({
					content: [{ type: "text", text: `no answer from the hub within 15 s for msg_id ${msgId}; check peer_history` }],
					isError: true,
				});
			}), SEND_TIMEOUT_MS);
			pending.set(frame.req, { kind, frame, resolve, timer, target, abort });
			if (abort) abort.addEventListener("abort", safe(() => {
				const entry = pending.get(frame.req);
				if (!entry) return;
				pending.delete(frame.req);
				ctx?.clearTimer(entry.timer);
				resolve({ content: [{ type: "text", text: "peer-mesh request cancelled" }], isError: true });
			}), { once: true });
			if (welcomed && current?.readyState === WebSocket.OPEN) send(frame);
		});
	}

	function registerPeerTools(): void {
		const z = pi.zod;
		pi.registerTool({
			name: "peer_list",
			label: "Peer List",
			description: "List peer-mesh addresses of omp sessions on other machines. For sessions on this machine use agent://peers?all.",
			parameters: z.object({}),
			execute: safe(async (_id: string, _params: Record<string, never>, _signal: AbortSignal, _update: unknown, toolCtx: RootContext) => {
				return isRoot(toolCtx) ? queueRequest("list", { t: "list", req: crypto.randomUUID() }, undefined, _signal) : rootError();
			}),
		});
		pi.registerTool({
			name: "peer_send",
			label: "Peer Send",
			description: "Send a message to an omp session on another machine through the peer mesh. Sessions on this machine must use omp local peer talk instead: list them with agent://peers?all and message agent://<pid>. peer_send refuses targets on this machine.",
			parameters: z.object({
				to: (z.string() as { describe(text: string): unknown }).describe("Peer address"),
				text: (z.string() as { describe(text: string): unknown }).describe("Message text"),
				deliver_as: (z.enum(["followUp", "steer"]) as { optional(): unknown }).optional(),
				reply_to: (z.string() as { optional(): unknown }).optional(),
			}),
			execute: safe(async (_id: string, params: { to: string; text: string; deliver_as?: "followUp" | "steer"; reply_to?: string }, signal: AbortSignal, _update: unknown, toolCtx: RootContext) => {
				if (!isRoot(toolCtx)) return rootError();
				if (address) {
					const ownHost = address.split(":")[0];
					if (params.to === ownHost || params.to.startsWith(`${ownHost}:`)) {
						return {
							content: [{ type: "text", text: `same_host: ${params.to} is on this machine; use omp local peer talk (agent://peers?all, agent://<pid>), not peer-mesh` }],
							isError: true,
						};
					}
				}
				if (Buffer.byteLength(params.text, "utf8") > MAX_TEXT_BYTES) return { content: [{ type: "text", text: "too_large: message text exceeds 32768 bytes" }], isError: true };
				const frame: Extract<ClientFrame, { t: "send" }> = {
					t: "send",
					req: crypto.randomUUID(),
					msg_id: crypto.randomUUID(),
					to: params.to,
					text: params.text,
					deliver_as: params.deliver_as ?? "followUp",
					...(params.reply_to ? { reply_to: params.reply_to } : {}),
					...(chainParent ? { chain: chainParent.msg_id, chain_hop: chainParent.hop } : {}),
				};
				return queueRequest("send", frame, frame.to, signal);
			}),
		});
		pi.registerTool({
			name: "peer_history",
			label: "Peer History",
			description: "Show peer mesh message history",
			parameters: z.object({
				peer: (z.string() as { optional(): unknown }).optional(),
				limit: (z.number() as { optional(): unknown }).optional(),
			}),
			execute: safe(async (_id: string, params: { peer?: string; limit?: number }, signal: AbortSignal, _update: unknown, toolCtx: RootContext) => {
				if (!isRoot(toolCtx)) return rootError();
				const raw = params.limit ?? HISTORY_DEFAULT_LIMIT;
				const limit = Number.isFinite(raw)
					? Math.max(1, Math.min(HISTORY_MAX_LIMIT, Math.floor(raw)))
					: HISTORY_DEFAULT_LIMIT;
				return queueRequest("history", { t: "history", req: crypto.randomUUID(), limit, ...(params.peer ? { peer: params.peer } : {}) }, params.peer, signal);
			}),
		});
	}

	if (resolved.kind === "partial") {
		pi.on("session_start", safe((_event, eventCtx: RootContext) => {
			if (!isRoot(eventCtx) || partialWarned) return;
			partialWarned = true;
			eventCtx.ui.notify(`peer-mesh: ${resolved.missing} is not set; mesh disabled`, "warning");
		}));
		return;
	}

	registerPeerTools();
	pi.registerCommand("peers", {
		description: "Show peer mesh status",
		handler: safe(async (args: string, commandCtx: RootContext) => {
			if (args.trim() === "reconnect") {
				const next = resolveConfig(process.env, readEnvFile().file);
				if (next.kind === "on") config = next.config;
				stopped = false;
				reconnectDelay = 0;
				if (reconnectTimer !== undefined) commandCtx.clearTimer(reconnectTimer);
				reconnectTimer = undefined;
				if (!receiverReady && !loadReceiverIds()) return;
				if (current) {
					localReconnect = true;
					current.close(4000, "reconnect requested");
				} else connect();
				return;
			}
			const result = await queueRequest("list", { t: "list", req: crypto.randomUUID() }, undefined);
			commandCtx.ui.notify(`peer-mesh: ${address ?? "not started"}\nconnection: ${welcomed ? `connected (${peerCount} online)` : "not connected"}\n${result.content[0]?.text ?? ""}`, result.isError ? "error" : "info");
		}),
	});

	pi.on("session_start", safe((_event, eventCtx: RootContext) => {
		if (!isRoot(eventCtx)) return pi.setActiveTools(pi.getActiveTools().filter((name) => !PEER_TOOLS.includes(name)));
		ctx = eventCtx;
		if (started) return;
		started = true;
		if (unsafeMode && !modeWarned) {
			modeWarned = true;
			eventCtx.ui.notify("peer-mesh: environment file permissions allow group or other access", "warning");
		}
		const sessionId = eventCtx.sessionManager.getSessionId();
		address = peerAddress({ host: config?.host, hostname: os.hostname(), name: config?.name, env: process.env, sessionId });
		if (!loadReceiverIds()) return;
		connect();
	}));
	pi.on("session_switch", safe((_event, eventCtx: RootContext) => {
		if (isRoot(eventCtx)) ctx = eventCtx;
	}));
	pi.on("input", safe((event: unknown) => {
		if (event && typeof event === "object" && "source" in event && event.source === "interactive") {
			settledParent = undefined;
			pendingParents.clear();
			chainParent = undefined;
		}
	}));
	pi.on("session_shutdown", safe((_event, eventCtx: RootContext) => {
		stopped = true;
		if (reconnectTimer !== undefined) eventCtx.clearTimer(reconnectTimer);
		reconnectTimer = undefined;
		clearHeartbeat();
		for (const entry of pending.values()) eventCtx.clearTimer(entry.timer);
		pending.clear();
		current?.close(1000, "omp shutdown");
		current = undefined;
		if (lockFd !== undefined) {
			fs.closeSync(lockFd);
			lockFd = undefined;
		}
	}));
}
