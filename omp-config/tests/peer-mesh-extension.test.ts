import { afterEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { openStore } from "../peer-mesh/store.ts";
import { startHub, type RunningHub } from "../peer-mesh/hub.ts";
import { DEFAULT_MAX_HOPS, formatInbound, type ClientFrame } from "../peer-mesh/protocol.ts";

const EXTENSION = new URL("../extensions/peer-mesh.ts", import.meta.url).href;
const TOKEN = "peer-mesh-test-token-fixture";
const savedEnv = { ...process.env };
const homes: string[] = [];
const hubs: RunningHub[] = [];
const children: Array<ReturnType<typeof Bun.spawn>> = [];
let loadId = 0;

const zPart = Object.freeze({
	optional: () => zPart,
	describe: () => zPart,
});
const zod = {
	object: () => zPart,
	string: () => zPart,
	number: () => zPart,
	enum: () => zPart,
};

interface Timer {
	fn: () => unknown;
	ms: number;
	cleared: boolean;
}

function makeContext(overrides: Record<string, unknown> = {}) {
	const timers: Timer[] = [];
	const notifications: Array<[string, string]> = [];
	const statuses: Array<[string, string | undefined]> = [];
	const ctx: any = {
		hasUI: true,
		mode: "tui",
		agent: { kind: "main" },
		cwd: "/tmp/work",
		ui: {
			notify(text: string, level = "info") { notifications.push([text, level]); },
			setStatus(key: string, text: string | undefined) { statuses.push([key, text]); },
		},
		sessionManager: { getSessionId: () => "session-12345678" },
		setInterval(fn: () => unknown, ms: number) {
			const timer = { fn, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		setTimeout(fn: () => unknown, ms: number) {
			const timer = { fn, ms, cleared: false };
			timers.push(timer);
			return timer;
		},
		clearTimer(timer: Timer) { timer.cleared = true; },
		...overrides,
	};
	return {
		ctx, timers, notifications, statuses,
		advance(ms: number) {
			for (const timer of timers) if (!timer.cleared && timer.ms <= ms) timer.fn();
		},
	};
}

async function load(options: { injectError?: Error } = {}) {
	const loadOptions = options;
	const handlers = new Map<string, Array<(event: any, ctx: any) => unknown>>();
	const tools = new Map<string, any>();
	const commands = new Map<string, any>();
	const injections: Array<[string, any]> = [];
	const activeChanges: string[][] = [];
	let active = ["read", "peer_list", "peer_send", "peer_history"];
	const pi: any = {
		zod,
		on(name: string, handler: (event: any, ctx: any) => unknown) {
			const list = handlers.get(name) ?? [];
			list.push(handler);
			handlers.set(name, list);
		},
		registerTool(tool: any) { tools.set(tool.name, tool); },
		registerCommand(name: string, command: any) { commands.set(name, command); },
		getActiveTools: () => [...active],
		setActiveTools(names: string[]) { active = [...names]; activeChanges.push(names); },
		sendUserMessage(text: string, options: any) {
			if (options.injectError) throw options.injectError;
			if (loadOptions.injectError) throw loadOptions.injectError;
			injections.push([text, options]);
		},
	};
	const factory = (await import(`${EXTENSION}?test=${++loadId}`)).default;
	factory(pi);
	return {
		pi, tools, commands, injections, activeChanges,
		async emit(name: string, event: any, ctx: any) {
			await Promise.all((handlers.get(name) ?? []).map((handler) => handler(event, ctx)));
		},
		handlers,
	};
}

function configureEnv(home: string, values: Record<string, string> = {}) {
	for (const key of Object.keys(process.env)) if (key.startsWith("PEER_MESH_")) delete process.env[key];
	process.env.HOME = home;
	process.env.PEER_MESH_ENV = path.join(home, "missing.env");
	for (const [key, value] of Object.entries(values)) process.env[key] = value;
}

function newHome(): string {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "peer-mesh-extension-"));
	homes.push(home);
	return home;
}

function makeHub(home: string, maxHops = DEFAULT_MAX_HOPS): RunningHub {
	const hub = startHub({
		listen: "127.0.0.1:0",
		token: TOKEN,
		dbPath: path.join(home, "hub.db"),
		maxHops,
	});
	hubs.push(hub);
	return hub;
}

async function until(predicate: () => boolean, timeout = 3000): Promise<void> {
	const deadline = Date.now() + timeout;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("timed out waiting for condition");
		await Bun.sleep(5);
	}
}

async function execute(tool: any, params: Record<string, unknown>, ctx: any) {
	const abort = new AbortController();
	return tool.execute("call", params, abort.signal, () => {}, ctx);
}

afterEach(async () => {
	while (children.length) {
		const child = children.pop()!;
		try { child.kill("SIGKILL"); await child.exited; } catch {}
	}
	while (hubs.length) await hubs.pop()!.stop();
	for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
	for (const key of Object.keys(process.env)) if (!(key in savedEnv)) delete process.env[key];
	Object.assign(process.env, savedEnv);
});

describe("I4 extension", () => {
	test("U24: absent config registers nothing", async () => {
		configureEnv(newHome());
		const loaded = await load();
		expect(loaded.tools.size).toBe(0);
		expect(loaded.commands.size).toBe(0);
		expect(loaded.handlers.size).toBe(0);
	});

	test("U25: partial config registers only one root warning", async () => {
		const home = newHome();
		configureEnv(home, { PEER_MESH_URL: "ws://127.0.0.1:1/ws" });
		const loaded = await load();
		const view = makeContext();
		expect([...loaded.handlers.keys()]).toEqual(["session_start"]);
		await loaded.emit("session_start", {}, view.ctx);
		await loaded.emit("session_start", {}, view.ctx);
		expect(view.notifications).toEqual([["peer-mesh: PEER_MESH_TOKEN is not set; mesh disabled", "warning"]]);
	});

	test("U26: non-root sessions remove peer tools and cannot execute them", async () => {
		const home = newHome();
		configureEnv(home, { PEER_MESH_URL: "ws://127.0.0.1:1/ws", PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "a" });
		const loaded = await load();
		const view = makeContext({ mode: "rpc" });
		await loaded.emit("session_start", {}, view.ctx);
		expect(loaded.activeChanges.at(-1)).toEqual(["read"]);
		const result = await execute(loaded.tools.get("peer_send"), { to: "x", text: "hello" }, view.ctx);
		expect(result.isError).toBe(true);
	});

	test("U30: delivery injects synchronously, attributes agent, persists before ack, and removes after acked", async () => {
		const home = newHome();
		const hub = makeHub(home);
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "b" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(20);
		sender.send(JSON.stringify({ t: "send", req: "r1", msg_id: "delivery-1", to: `${os.hostname().split(".")[0]}:b`, text: "hello", deliver_as: "steer" }));
		await until(() => loaded.injections.length === 1);
		const expected = formatInbound({ from: "h:a", msg_id: "delivery-1", hop: 0, max_hops: DEFAULT_MAX_HOPS, text: "hello" });
		expect(loaded.injections[0]).toEqual([expected, { deliverAs: "steer", attribution: "agent" }]);
		const receiverFile = path.join(home, ".wayne", "peer-mesh", "client", `${os.hostname().split(".")[0]}:b.json`);
		await until(() => fs.existsSync(receiverFile));
		await until(() => JSON.parse(fs.readFileSync(receiverFile, "utf8")).length === 0);
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("U29/U34: chain follows injected parent and list/history use the real hub", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const store = openStore(path.join(home, "hub.db"));
		store.upsertPeer({ peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }, Date.now());
		store.close();
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "b" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));

		const own = `${os.hostname().split(".")[0]}:b`;
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }));
		await Bun.sleep(10);
		sender.send(JSON.stringify({ t: "send", req: "in", msg_id: "chain-parent", to: own, text: "parent", deliver_as: "followUp" }));
		await until(() => loaded.injections.length === 1);
		const rpcSend = execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "rpc chain" }, view.ctx);
		const rpcResult = await rpcSend;
		expect(rpcResult.details).toMatchObject({ hop: 1, status: "pushed" });
		await loaded.emit("input", { source: "rpc" }, view.ctx);
		const rpcAgain = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "rpc chain stays" }, view.ctx);
		expect(rpcAgain.details).toMatchObject({ hop: 1 });
		await loaded.emit("input", { source: "interactive" }, view.ctx);
		const reset = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "reset" }, view.ctx);
		expect(reset.details).toMatchObject({ hop: 0 });

		const list = await execute(loaded.tools.get("peer_list"), {}, view.ctx);
		expect(list.content[0].text).toContain("(this session)");
		const history = await execute(loaded.tools.get("peer_history"), { limit: 500, peer: "h:counterpart" }, view.ctx);
		expect(history.content[0].text).toContain("h:counterpart");
		await loaded.commands.get("peers").handler("", view.ctx);
		expect(view.notifications.at(-1)?.[0]).toContain(own);
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

		test("U27: wrong token stops reconnect and /peers reconnect uses corrected token", async () => {
		const home = newHome();
		const hub = makeHub(home);
		configureEnv(home, {
			PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`,
			PEER_MESH_TOKEN: "x".repeat(TOKEN.length),
			PEER_MESH_NAME: "auth",
		});
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text === "mesh: auth failed"));
		const timersBefore = view.timers.filter((timer) => !timer.cleared).length;
		view.advance(60_000);
		expect(view.timers.filter((timer) => !timer.cleared)).toHaveLength(timersBefore);
		expect(view.notifications.filter(([text]) => text.includes("auth failed"))).toHaveLength(1);

		process.env.PEER_MESH_TOKEN = TOKEN;
		await loaded.commands.get("peers").handler("reconnect", view.ctx);
		await until(() => view.statuses.some(([, text]) => text === "mesh ● 2" || text === "mesh ● 1"));
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("U28: disconnected timeout is removed; lost sent reply resends the same id", async () => {
		const home = newHome();
		configureEnv(home, { PEER_MESH_URL: "ws://127.0.0.1:1/ws", PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "timeout" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		const timeout = execute(loaded.tools.get("peer_send"), { to: "missing", text: "timeout" }, view.ctx);
		view.advance(15_000);
		const result = await timeout;
		expect(result.isError).toBe(true);
		expect(result.content[0].text).toMatch(/no answer from the hub within 15 s for msg_id [0-9a-f-]+/);
		await loaded.emit("session_shutdown", {}, view.ctx);

		const sends: ClientFrame[] = [];
		let connections = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					connections++;
					ws.send(JSON.stringify({ t: "welcome", peer: "scripted", max_hops: 6, lease_ms: 45000 }));
				},
				message(ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "send") {
						sends.push(frame);
						if (sends.length === 1) ws.close(1012, "lost sent");
						else ws.send(JSON.stringify({ t: "sent", req: frame.req, msg_id: frame.msg_id, to: frame.to, status: "duplicate", hop: 0 }));
					}
				},
			},
		});
		configureEnv(newHome(), { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "resend" });
		const retry = await load();
		const retryView = makeContext();
		await retry.emit("session_start", {}, retryView.ctx);
		await until(() => retryView.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sent = execute(retry.tools.get("peer_send"), { to: "other", text: "retry" }, retryView.ctx);
		await until(() => sends.length === 1);
		await until(() => retryView.timers.some((timer) => !timer.cleared && timer.ms >= 800 && timer.ms < 1500));
		for (const timer of retryView.timers) {
			if (!timer.cleared && timer.ms >= 800 && timer.ms < 1500) timer.fn();
		}
		await until(() => sends.length === 2);
		const sentResult = await sent;
		expect(sentResult.isError).not.toBe(true);
		expect(sends.map((frame) => frame.t === "send" && frame.msg_id)).toEqual([sends[0]?.t === "send" ? sends[0].msg_id : "", sends[0]?.t === "send" ? sends[0].msg_id : ""]);
		expect(connections).toBeGreaterThanOrEqual(2);
		await retry.emit("session_shutdown", {}, retryView.ctx);
		server.stop(true);
	});

	test("U39: receiver file failure still injects and acks once", async () => {
		const home = newHome();
		const hub = makeHub(home);
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "writefail" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const clientDir = path.join(home, ".wayne", "peer-mesh", "client");
		fs.mkdirSync(clientDir, { recursive: true });
		fs.rmSync(clientDir, { recursive: true });
		fs.writeFileSync(clientDir, "blocked");

		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		const sendFrame = { t: "send", req: "wf", msg_id: "write-fail-id", to: `${os.hostname().split(".")[0]}:writefail`, text: "once", deliver_as: "followUp" };
		sender.send(JSON.stringify(sendFrame));
		await until(() => loaded.injections.length === 1 && view.notifications.some(([text]) => text.includes("receiver write failed")));
		await Bun.sleep(20);
		expect(loaded.injections).toHaveLength(1);
		expect((await (await fetch(`http://127.0.0.1:${hub.port}/healthz`)).json()).queued).toBe(0);
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("U40: another hello supersedes this address and stops reconnect", async () => {
		const home = newHome();
		const hub = makeHub(home);
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "same" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const address = `${os.hostname().split(".")[0]}:same`;
		const other = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		other.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		other.send(JSON.stringify({ t: "hello", v: 1, peer: address, host: address.split(":")[0], name: "same", session: "other", cwd: "/tmp" }));
		await until(() => view.statuses.some(([, text]) => text === "mesh: replaced by another session"));
		view.advance(60_000);
		expect(view.notifications.filter(([text]) => text.includes("replaced by another session"))).toHaveLength(1);
		other.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("U31/U32: delivery error keeps queued row and durable instance deduplicates", async () => {
		const home = newHome();
		const hub = makeHub(home);
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "b" });
		const failing = await load({ injectError: new Error("inject failed") });
		const view = makeContext();
		await failing.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		sender.send(JSON.stringify({ t: "send", req: "r-fail", msg_id: "delivery-fail", to: `${os.hostname().split(".")[0]}:b`, text: "fail", deliver_as: "followUp" }));
		await until(() => view.notifications.some(([text]) => text.includes("inject failed")));
		await failing.emit("session_shutdown", {}, view.ctx);
		sender.close();

		const receiverFile = path.join(home, ".wayne", "peer-mesh", "client", `${os.hostname().split(".")[0]}:b.json`);
		fs.mkdirSync(path.dirname(receiverFile), { recursive: true, mode: 0o700 });
		fs.writeFileSync(receiverFile, JSON.stringify(["delivery-fail"]));
		const next = await load();
		const nextView = makeContext();
		await next.emit("session_start", {}, nextView.ctx);
		await until(() => nextView.statuses.some(([, text]) => text === "mesh ● 1"));
		await Bun.sleep(10);
		expect(next.injections).toHaveLength(0);
		await until(() => !fs.existsSync(receiverFile) || JSON.parse(fs.readFileSync(receiverFile, "utf8")).length === 0);
		await next.emit("session_shutdown", {}, nextView.ctx);
	});

	test("U41: queued message survives a real hub child restart", async () => {
		const home = newHome();
		const dbPath = path.join(home, "restart.db");
		const hubEntry = path.resolve(import.meta.dir, "../peer-mesh/hub.ts");
		async function spawnHub(): Promise<{ child: ReturnType<typeof Bun.spawn>; port: number }> {
			const child = Bun.spawn(["bun", "run", hubEntry], {
				env: { ...process.env, PEER_MESH_TOKEN: TOKEN, PEER_MESH_LISTEN: "127.0.0.1:0", PEER_MESH_DB: dbPath },
				stdout: "ignore",
				stderr: "pipe",
			});
			children.push(child);
			const reader = (child.stderr as ReadableStream<Uint8Array>).getReader();
			const decoder = new TextDecoder();
			let text = "";
			while (true) {
				const chunk = await reader.read();
				if (chunk.done) throw new Error(`hub stopped before listening: ${text}`);
				text += decoder.decode(chunk.value);
				for (const line of text.split("\n")) {
					try {
						const event = JSON.parse(line) as { event?: string; port?: number };
						if (event.event === "listening" && event.port) {
							reader.releaseLock();
							return { child, port: event.port };
						}
					} catch {}
				}
			}
		}

		const first = await spawnHub();
		const sender = new WebSocket(`ws://127.0.0.1:${first.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${first.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "offline-b" });
		const registration = await load();
		const regView = makeContext();
		await registration.emit("session_start", {}, regView.ctx);
		await until(() => regView.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		await registration.emit("session_shutdown", {}, regView.ctx);
		await Bun.sleep(10);
		sender.send(JSON.stringify({ t: "send", req: "restart", msg_id: "restart-id", to: `${os.hostname().split(".")[0]}:offline-b`, text: "survive", deliver_as: "followUp" }));
		await Bun.sleep(20);
		first.child.kill("SIGTERM");
		expect(await first.child.exited).toBe(0);
		sender.close();

		const second = await spawnHub();
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${second.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "offline-b" });
		const receiver = await load();
		const receiverView = makeContext();
		await receiver.emit("session_start", {}, receiverView.ctx);
		await until(() => receiver.injections.length === 1);
		expect(receiver.injections[0][0]).toContain("restart-id");
		await receiver.emit("session_shutdown", {}, receiverView.ctx);
		second.child.kill("SIGTERM");
		expect(await second.child.exited).toBe(0);
	});

	test("U33: malformed hub frame is surfaced without throwing", async () => {
		const home = newHome();
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) {
				if (new URL(req.url).pathname === "/v1/auth") return new Response(null, { status: 204 });
				return srv.upgrade(req) ? undefined : new Response("no", { status: 400 });
			},
			websocket: {
				open(ws) { ws.send(JSON.stringify({ t: "welcome", peer: "p", max_hops: 6, lease_ms: 45000 })); ws.send("{"); },
				message() {},
			},
		});
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "b" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.notifications.some(([text]) => text.includes("bad frame")));
		await loaded.emit("session_shutdown", {}, view.ctx);
		server.stop(true);
	});
});
