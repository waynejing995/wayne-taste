import { afterEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { ServerWebSocket } from "bun";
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

async function load(options: { injectError?: Error; inject?: (text: string, options: Record<string, unknown>) => void | Promise<void> } = {}) {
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
			if (loadOptions.inject) {
				const result = loadOptions.inject(text, options);
				if (result instanceof Promise) {
					return result.then((value) => {
						injections.push([text, options]);
						return value;
					});
				}
				injections.push([text, options]);
				return result;
			}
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

function makeHub(home: string, maxHops = DEFAULT_MAX_HOPS, listen = "127.0.0.1:0"): RunningHub {
	const hub = startHub({
		listen,
		token: TOKEN,
		dbPath: path.join(home, "hub.db"),
		maxHops,
	});
	hubs.push(hub);
	return hub;
}

function messageRow(dbPath: string, msgId: string): { status: string; hop: number } | null {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query<{ status: string; hop: number }, [string]>("SELECT status, hop FROM messages WHERE msg_id = ?").get(msgId);
	} finally {
		db.close();
	}
}

function countRows(dbPath: string, msgId: string): number {
	const db = new Database(dbPath, { readonly: true });
	try {
		return db.query<{ count: number }, [string]>("SELECT count(*) AS count FROM messages WHERE msg_id = ?").get(msgId)?.count ?? 0;
	} finally {
		db.close();
	}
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

	test("U25: full config in a group-readable env file warns once and connects", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const envFile = path.join(home, "peer-mesh.env");
		fs.writeFileSync(envFile, `PEER_MESH_URL=ws://127.0.0.1:${hub.port}/ws\nPEER_MESH_TOKEN=${TOKEN}\n`);
		fs.chmodSync(envFile, 0o644);
		configureEnv(home, { PEER_MESH_ENV: envFile, PEER_MESH_NAME: "env-b" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		expect(view.notifications).toEqual([["peer-mesh: environment file permissions allow group or other access", "warning"]]);
		expect((await (await fetch(`http://127.0.0.1:${hub.port}/healthz`)).json()).online).toBe(1);
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("U26: non-root sessions never register with the hub and cannot execute peer tools", async () => {
		const home = newHome();
		const hub = makeHub(home);
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "a" });
		for (const context of [
			{ hasUI: false },
			{ hasUI: true, mode: "rpc" },
			{ hasUI: true, mode: "tui", agent: { kind: "sub" } },
		]) {
			const loaded = await load();
			const view = makeContext(context);
			await loaded.emit("session_start", {}, view.ctx);
			expect(loaded.activeChanges.at(-1)).not.toContain("peer_list");
			expect(loaded.activeChanges.at(-1)).not.toContain("peer_send");
			expect(loaded.activeChanges.at(-1)).not.toContain("peer_history");
			const result = await execute(loaded.tools.get("peer_send"), { to: "x", text: "hello" }, view.ctx);
			expect(result.isError).toBe(true);
		}
		expect((await (await fetch(`http://127.0.0.1:${hub.port}/healthz`)).json()).online).toBe(0);
	});

	test("U30: delivery uses agent attribution and persists before each ack", async () => {
		const home = newHome();
		let client: ServerWebSocket | undefined;
		const ackSawId: boolean[] = [];
		const receiverFile = path.join(home, ".wayne", "peer-mesh", "client", `${os.hostname().split(".")[0]}:b.json`);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					client = ws;
					ws.send(JSON.stringify({ t: "welcome", peer: "b", max_hops: 6, lease_ms: 45000 }));
				},
				message(ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "ack") {
						ackSawId.push(fs.existsSync(receiverFile) && JSON.parse(fs.readFileSync(receiverFile, "utf8")).includes(frame.msg_id));
						ws.send(JSON.stringify({ t: "acked", msg_id: frame.msg_id, status: "delivered" }));
					}
				},
			},
		});
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "b" });
			const loaded = await load();
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => client !== undefined);
			for (const [msgId, deliverAs] of [["delivery-follow", "followUp"], ["delivery-steer", "steer"]] as const) {
				client!.send(JSON.stringify({ t: "deliver", msg_id: msgId, from: "h:a", text: msgId, hop: 0, max_hops: 6, deliver_as: deliverAs, created_at: Date.now() }));
			}
			await until(() => loaded.injections.length === 2 && ackSawId.length === 2);
			expect(loaded.injections).toEqual([
				[formatInbound({ from: "h:a", msg_id: "delivery-follow", hop: 0, max_hops: 6, text: "delivery-follow" }), { deliverAs: "followUp", attribution: "agent" }],
				[formatInbound({ from: "h:a", msg_id: "delivery-steer", hop: 0, max_hops: 6, text: "delivery-steer" }), { deliverAs: "steer", attribution: "agent" }],
			]);
			expect(ackSawId).toEqual([true, true]);
			await until(() => JSON.parse(fs.readFileSync(receiverFile, "utf8")).length === 0);
			await loaded.emit("session_shutdown", {}, view.ctx);
		} finally {
			server.stop(true);
		}
	});

	test("U29: chain sends capture hop 3 and real hub stores hop 4 until interactive reset", async () => {
		const scriptedHome = newHome();
		const realHome = newHome();
		let client: ServerWebSocket | undefined;
		const sends: Array<Extract<ClientFrame, { t: "send" }>> = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					client = ws;
					ws.send(JSON.stringify({ t: "welcome", peer: "scripted-b", max_hops: 6, lease_ms: 45000 }));
				},
				message(ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "send") {
						sends.push(frame);
						ws.send(JSON.stringify({ t: "sent", req: frame.req, msg_id: frame.msg_id, to: frame.to, status: "pushed", hop: 4 }));
					}
				},
			},
		});
		try {
			configureEnv(scriptedHome, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "b" });
			const loaded = await load();
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => client !== undefined);
			client!.send(JSON.stringify({ t: "deliver", msg_id: "unknown-parent", from: "h:a", text: "parent", hop: 3, max_hops: 6, deliver_as: "followUp", created_at: Date.now() }));
			await until(() => loaded.injections.length === 1);
			await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "captured" }, view.ctx);
			expect(sends[0]?.chain_hop).toBe(3);

			const hub = makeHub(realHome);
			const store = openStore(path.join(realHome, "hub.db"));
			store.upsertPeer({ peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }, Date.now());
			store.close();
			process.env.HOME = realHome;
			process.env.PEER_MESH_URL = `ws://127.0.0.1:${hub.port}/ws`;
			await loaded.commands.get("peers").handler("reconnect", view.ctx);
			await until(() => view.statuses.filter(([, text]) => text?.startsWith("mesh ●")).length >= 2);
			const result = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "rpc chain" }, view.ctx);
			expect(result.details).toMatchObject({ hop: 4 });
			expect(messageRow(path.join(realHome, "hub.db"), result.details.msg_id)?.hop).toBe(4);
			await loaded.emit("input", { source: "rpc" }, view.ctx);
			const rpc = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "rpc stays" }, view.ctx);
			expect(rpc.details).toMatchObject({ hop: 4 });
			await loaded.emit("input", { source: "interactive" }, view.ctx);
			const reset = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "reset" }, view.ctx);
			expect(reset.details).toMatchObject({ hop: 0 });
			await loaded.emit("session_shutdown", {}, view.ctx);
		} finally {
			server.stop(true);
		}
	});

	test("H1a: peer_send during a pending inbound deliver stores hop 4", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const store = openStore(path.join(home, "hub.db"));
		store.upsertPeer({ peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }, Date.now());
		store.close();
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "pending" });
		const deferred = Promise.withResolvers<void>();
		let attempts = 0;
		const loaded = await load({
			inject: () => {
				attempts++;
				return deferred.promise;
			},
		});
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		sender.send(JSON.stringify({ t: "send", req: "pending", msg_id: "pending-parent", to: `${os.hostname().split(".")[0]}:pending`, text: "parent", deliver_as: "followUp", chain_hop: 2 }));
		await until(() => attempts === 1);
		await Bun.sleep(20);
		const result = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "while pending" }, view.ctx);
		expect(messageRow(path.join(home, "hub.db"), result.details.msg_id)?.hop).toBe(4);
		deferred.resolve();
		await until(() => loaded.injections.length === 1);
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("H1b: interactive input during a pending deliver wins after the call settles", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const store = openStore(path.join(home, "hub.db"));
		store.upsertPeer({ peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }, Date.now());
		store.close();
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "reset-pending" });
		const deferred = Promise.withResolvers<void>();
		let attempts = 0;
		const loaded = await load({
			inject: () => {
				attempts++;
				return deferred.promise;
			},
		});
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		sender.send(JSON.stringify({ t: "send", req: "reset", msg_id: "reset-parent", to: `${os.hostname().split(".")[0]}:reset-pending`, text: "parent", deliver_as: "followUp", chain_hop: 2 }));
		await until(() => attempts === 1);
		await Bun.sleep(20);
		await loaded.emit("input", { source: "interactive" }, view.ctx);
		deferred.resolve();
		await until(() => loaded.injections.length === 1);
		const result = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "after reset" }, view.ctx);
		expect(messageRow(path.join(home, "hub.db"), result.details.msg_id)?.hop).toBe(0);
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("H1c: a rejected inbound deliver leaves a later peer_send at hop 0", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const store = openStore(path.join(home, "hub.db"));
		store.upsertPeer({ peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }, Date.now());
		store.close();
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "reject-pending" });
		const loaded = await load({ inject: () => Promise.reject(new Error("queue failed")) });
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		sender.send(JSON.stringify({ t: "send", req: "reject", msg_id: "reject-parent", to: `${os.hostname().split(".")[0]}:reject-pending`, text: "parent", deliver_as: "followUp", chain_hop: 2 }));
		await until(() => view.notifications.some(([text]) => text.includes("delivery failed")));
		const result = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "after reject" }, view.ctx);
		expect(messageRow(path.join(home, "hub.db"), result.details.msg_id)?.hop).toBe(0);
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("H1d: a rejected higher hop keeps the lower hop that resolved while it was pending", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const store = openStore(path.join(home, "hub.db"));
		store.upsertPeer({ peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }, Date.now());
		store.close();
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "overlap" });
		const pendingA = Promise.withResolvers<void>();
		let attempts = 0;
		const loaded = await load({
			inject: (text) => {
				attempts++;
				return String(text).includes("parent-a") ? pendingA.promise : undefined;
			},
		});
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		const own = `${os.hostname().split(".")[0]}:overlap`;
		sender.send(JSON.stringify({ t: "send", req: "a", msg_id: "parent-a", to: own, text: "parent-a", deliver_as: "followUp", chain_hop: 2 }));
		await until(() => attempts === 1);
		sender.send(JSON.stringify({ t: "send", req: "b", msg_id: "parent-b", to: own, text: "parent-b", deliver_as: "followUp", chain_hop: 1 }));
		await until(() => loaded.injections.length === 1);
		pendingA.reject(new Error("queue failed"));
		await until(() => view.notifications.some(([text]) => text.includes("delivery failed")));
		const result = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "after overlap" }, view.ctx);
		expect(messageRow(path.join(home, "hub.db"), result.details.msg_id)?.hop).toBe(3);
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("H1e: an interactive reset during the overlap leaves a later peer_send at hop 0", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const store = openStore(path.join(home, "hub.db"));
		store.upsertPeer({ peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }, Date.now());
		store.close();
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "overlap-reset" });
		const pendingA = Promise.withResolvers<void>();
		let attempts = 0;
		const loaded = await load({
			inject: (text) => {
				attempts++;
				return String(text).includes("parent-a") ? pendingA.promise : undefined;
			},
		});
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		const own = `${os.hostname().split(".")[0]}:overlap-reset`;
		sender.send(JSON.stringify({ t: "send", req: "a", msg_id: "parent-a", to: own, text: "parent-a", deliver_as: "followUp", chain_hop: 2 }));
		await until(() => attempts === 1);
		sender.send(JSON.stringify({ t: "send", req: "b", msg_id: "parent-b", to: own, text: "parent-b", deliver_as: "followUp", chain_hop: 1 }));
		await until(() => loaded.injections.length === 1);
		await loaded.emit("input", { source: "interactive" }, view.ctx);
		pendingA.reject(new Error("queue failed"));
		await until(() => view.notifications.some(([text]) => text.includes("delivery failed")));
		const result = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "after reset" }, view.ctx);
		expect(messageRow(path.join(home, "hub.db"), result.details.msg_id)?.hop).toBe(0);
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("H1f: a rejected equal hop keeps the resolved equal hop and the next send hits the hop cap", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const store = openStore(path.join(home, "hub.db"));
		store.upsertPeer({ peer: "h:counterpart", host: "h", name: "counterpart", session: "s", cwd: "/counterpart" }, Date.now());
		store.close();
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "equal-hop" });
		const pendingA = Promise.withResolvers<void>();
		let attempts = 0;
		const loaded = await load({
			inject: (text) => {
				attempts++;
				return String(text).includes("parent-a") ? pendingA.promise : undefined;
			},
		});
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		const sender = new WebSocket(`ws://127.0.0.1:${hub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
		const opened = Promise.withResolvers<void>();
		sender.addEventListener("open", () => opened.resolve(), { once: true });
		await opened.promise;
		sender.send(JSON.stringify({ t: "hello", v: 1, peer: "h:a", host: "h", name: "a", session: "sa", cwd: "/tmp" }));
		await Bun.sleep(10);
		const own = `${os.hostname().split(".")[0]}:equal-hop`;
		sender.send(JSON.stringify({ t: "send", req: "a", msg_id: "parent-a", to: own, text: "parent-a", deliver_as: "followUp", chain_hop: 5 }));
		await until(() => attempts === 1);
		sender.send(JSON.stringify({ t: "send", req: "b", msg_id: "parent-b", to: own, text: "parent-b", deliver_as: "followUp", chain_hop: 5 }));
		await until(() => loaded.injections.length === 1);
		pendingA.reject(new Error("queue failed"));
		await until(() => view.notifications.some(([text]) => text.includes("delivery failed")));
		const result = await execute(loaded.tools.get("peer_send"), { to: "h:counterpart", text: "after equal hop" }, view.ctx);
		expect(result.isError).toBe(true);
		expect(result.content[0].text.startsWith("hop_limit")).toBe(true);
		const db = new Database(path.join(home, "hub.db"), { readonly: true });
		try {
			expect(db.query<{ count: number }, [string, string]>("SELECT count(*) AS count FROM messages WHERE text = ? AND \"to\" = ?").get("after equal hop", "h:counterpart")?.count).toBe(0);
		} finally {
			db.close();
		}
		sender.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("U34: list/history and /peers use the real hub", async () => {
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
		const storeRows = openStore(path.join(home, "hub.db"));
		try {
			for (let i = 0; i < 225; i++) storeRows.insertMessage({ msg_id: `history-${i}`, from: "h:counterpart", to: own, text: `history ${i}`, deliver_as: "followUp", now: Date.now() - i, maxHops: DEFAULT_MAX_HOPS });
			storeRows.insertMessage({ msg_id: "other-in", from: "h:other", to: own, text: "other in", deliver_as: "followUp", now: Date.now() + 1000, maxHops: DEFAULT_MAX_HOPS });
			storeRows.insertMessage({ msg_id: "other-out", from: own, to: "h:other", text: "other out", deliver_as: "followUp", now: Date.now() + 1000, maxHops: DEFAULT_MAX_HOPS });
			storeRows.upsertPeer({ peer: "h:other", host: "h", name: "other", session: "o", cwd: "/other" }, Date.now());
		} finally {
			storeRows.close();
		}
		const history = await execute(loaded.tools.get("peer_history"), { peer: "h:counterpart" }, view.ctx);
		expect(history.details.messages).toHaveLength(20);
		for (const message of history.details.messages as Array<{ from: string; to: string }>) {
			expect([message.from, message.to]).toContain("h:counterpart");
			expect([message.from, message.to]).not.toContain("h:other");
		}
		const capped = await execute(loaded.tools.get("peer_history"), { limit: 500, peer: "h:counterpart" }, view.ctx);
		expect(capped.details.messages).toHaveLength(200);
		await loaded.commands.get("peers").handler("", view.ctx);
		const peersNotice = view.notifications.at(-1)?.[0] ?? "";
		expect(peersNotice).toContain(own);
		expect(peersNotice).toContain("connection: connected");
		expect(peersNotice).toContain("h:counterpart");
		expect(peersNotice).toContain("h:other");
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

	test("U28: timed-out pending send is removed; disconnected send is delivered once; lost sent is idempotent", async () => {
		const home = newHome();
		const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("free") });
		const port = probe.port;
		probe.stop(true);
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "timeout" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		const timedOut = execute(loaded.tools.get("peer_send"), { to: "h:target", text: "timeout" }, view.ctx);
		view.advance(15_000);
		const timeoutResult = await timedOut;
		const timedOutId = timeoutResult.content[0].text.match(/msg_id ([0-9a-f-]+)/)?.[1];
		expect(timeoutResult.isError).toBe(true);
		expect(timedOutId).toBeDefined();

		const pending = execute(loaded.tools.get("peer_send"), { to: "h:target", text: "after welcome" }, view.ctx);
		const seed = openStore(path.join(home, "hub.db"));
		seed.upsertPeer({ peer: "h:target", host: "h", name: "target", session: "offline", cwd: "/tmp" }, Date.now());
		seed.close();
		makeHub(home, DEFAULT_MAX_HOPS, `127.0.0.1:${port}`);
		await until(() => view.timers.some((timer) => !timer.cleared && timer.ms >= 800 && timer.ms < 1500));
		for (const timer of view.timers) if (!timer.cleared && timer.ms >= 800 && timer.ms < 1500) timer.fn();
		const pendingResult = await pending;
		expect(pendingResult.isError).not.toBe(true);
		await until(() => countRows(path.join(home, "hub.db"), pendingResult.details.msg_id) === 1);
		expect(countRows(path.join(home, "hub.db"), timedOutId!)).toBe(0);
		expect(countRows(path.join(home, "hub.db"), pendingResult.details.msg_id)).toBe(1);
		await loaded.emit("session_shutdown", {}, view.ctx);

		const retryHome = newHome();
		const retryHub = makeHub(retryHome);
		const retrySeed = openStore(path.join(retryHome, "hub.db"));
		retrySeed.upsertPeer({ peer: "h:target", host: "h", name: "target", session: "offline", cwd: "/tmp" }, Date.now());
		retrySeed.close();
		const sends: Array<Extract<ClientFrame, { t: "send" }>> = [];
		const upstreamByClient = new Map<ServerWebSocket, WebSocket>();
		const bufferedByClient = new Map<ServerWebSocket, string[]>();
		let suppressFirstSent = true;
		const server = Bun.serve<{ client: ServerWebSocket | null }>({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req, { data: { client: null } }) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					ws.data.client = ws;
					const upstream = new WebSocket(`ws://127.0.0.1:${retryHub.port}/ws`, { headers: { Authorization: `Bearer ${TOKEN}` } });
					upstreamByClient.set(ws, upstream);
					upstream.addEventListener("open", () => {
						for (const raw of bufferedByClient.get(ws) ?? []) upstream.send(raw);
						bufferedByClient.delete(ws);
					});
					upstream.addEventListener("message", (event) => {
						const frame = JSON.parse(String(event.data));
						if (frame.t === "sent" && suppressFirstSent) {
							suppressFirstSent = false;
							ws.close(1012, "lost sent");
							return;
						}
						ws.send(String(event.data));
					});
				},
				message(ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "send") sends.push(frame);
					const upstream = upstreamByClient.get(ws);
					if (upstream?.readyState === WebSocket.OPEN) upstream.send(String(raw));
					else bufferedByClient.set(ws, [...(bufferedByClient.get(ws) ?? []), String(raw)]);
				},
				close(ws) { upstreamByClient.get(ws)?.close(); upstreamByClient.delete(ws); },
			},
		});
		try {
			configureEnv(retryHome, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "resend" });
			const retry = await load();
			const retryView = makeContext();
			await retry.emit("session_start", {}, retryView.ctx);
			await until(() => retryView.statuses.some(([, text]) => text?.startsWith("mesh ●")));
			const resend = execute(retry.tools.get("peer_send"), { to: "h:target", text: "retry" }, retryView.ctx);
			await until(() => sends.length === 1 && !suppressFirstSent);
			await until(() => retryView.timers.some((timer) => !timer.cleared && timer.ms >= 800 && timer.ms < 1500));
			for (const timer of retryView.timers) if (!timer.cleared && timer.ms >= 800 && timer.ms < 1500) timer.fn();
			const resendResult = await resend;
			expect(resendResult.isError).not.toBe(true);
			expect(sends).toHaveLength(2);
			expect(sends[1].msg_id).toBe(sends[0].msg_id);
			expect(countRows(path.join(retryHome, "hub.db"), sends[0].msg_id)).toBe(1);
			await retry.emit("session_shutdown", {}, retryView.ctx);
		} finally {
			server.stop(true);
		}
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

	test("U39: reconnect preserves an id held only in memory after a receiver write failure", async () => {
		const home = newHome();
		let client: ServerWebSocket | undefined;
		let connections = 0;
		const acks: ClientFrame[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					client = ws;
					connections++;
					ws.send(JSON.stringify({ t: "welcome", peer: "write-fail", max_hops: 6, lease_ms: 45000 }));
				},
				message(_ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "ack") acks.push(frame);
				},
			},
		});
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "writefail" });
			const loaded = await load();
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => connections === 1);
			const receiverFile = path.join(home, ".wayne", "peer-mesh", "client", `${os.hostname().split(".")[0]}:writefail.json`);
			fs.mkdirSync(path.dirname(receiverFile), { recursive: true });
			fs.writeFileSync(receiverFile, "[]");
			fs.mkdirSync(`${receiverFile}.tmp`);
			const deliver = { t: "deliver", msg_id: "write-fail-memory-only", from: "h:a", text: "once", hop: 0, max_hops: 6, deliver_as: "followUp", created_at: Date.now() };
			client!.send(JSON.stringify(deliver));
			await until(() => loaded.injections.length === 1 && acks.length === 1);
			await loaded.commands.get("peers").handler("reconnect", view.ctx);
			await until(() => connections === 2);
			client!.send(JSON.stringify(deliver));
			await until(() => acks.length === 2);
			expect(loaded.injections).toHaveLength(1);
			await loaded.emit("session_shutdown", {}, view.ctx);
		} finally {
			server.stop(true);
		}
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
		const online = (await (await fetch(`http://127.0.0.1:${hub.port}/healthz`)).json()).online;
		expect(online).toBe(1);
		expect(view.timers.filter((timer) => !timer.cleared && timer.ms >= 800 && timer.ms < 1500)).toHaveLength(0);
		other.close();
		await loaded.emit("session_shutdown", {}, view.ctx);
	});

	test("U31: same-instance redelivery injects once", async () => {
		const home = newHome();
		let client: ServerWebSocket | undefined;
		const acks: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					client = ws;
					ws.send(JSON.stringify({ t: "welcome", peer: "scripted-b", max_hops: 6, lease_ms: 45000 }));
				},
				message(_ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "ack") acks.push(frame.msg_id);
				},
			},
		});
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "redelivery" });
			const loaded = await load();
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => client !== undefined);
			const deliver = { t: "deliver", msg_id: "same-instance", from: "h:a", text: "once", hop: 0, max_hops: 6, deliver_as: "followUp", created_at: Date.now() };
			client!.send(JSON.stringify(deliver));
			client!.send(JSON.stringify(deliver));
			await until(() => acks.length === 2);
			expect(acks).toEqual(["same-instance", "same-instance"]);
			expect(loaded.injections).toHaveLength(1);
			await loaded.emit("session_shutdown", {}, view.ctx);
		} finally {
			server.stop(true);
		}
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
		const receiverFile = path.join(home, ".wayne", "peer-mesh", "client", `${os.hostname().split(".")[0]}:b.json`);
		expect(!fs.existsSync(receiverFile) || !JSON.parse(fs.readFileSync(receiverFile, "utf8")).includes("delivery-fail")).toBe(true);
		expect(messageRow(path.join(home, "hub.db"), "delivery-fail")?.status).toBe("queued");
		expect(view.notifications.filter(([text]) => text.includes("delivery failed"))).toHaveLength(1);
		await failing.emit("session_shutdown", {}, view.ctx);
		sender.close();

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
		await until(() => messageRow(dbPath, "restart-id")?.status === "delivered");
		expect(messageRow(dbPath, "restart-id")?.status).toBe("delivered");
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
		expect(view.statuses.some(([key, text]) => key === "peer-mesh" && text?.startsWith("mesh: "))).toBe(true);
		await loaded.emit("session_shutdown", {}, view.ctx);
		server.stop(true);
	});

	test("R1-1: deliver sent in same tick as session_shutdown is ignored", async () => {
		const home = newHome();
		let client: ServerWebSocket | undefined;
		const acks: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					client = ws;
					ws.send(JSON.stringify({ t: "welcome", peer: "shutdown-race", max_hops: 6, lease_ms: 45000 }));
				},
				message(_ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "ack") acks.push(frame.msg_id);
				},
			},
		});
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "shutdown-race" });
			const loaded = await load();
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => client !== undefined && view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
			client!.send(JSON.stringify({ t: "deliver", msg_id: "shutdown-race-id", from: "h:a", text: "race", hop: 0, max_hops: 6, deliver_as: "followUp", created_at: Date.now() }));
			await loaded.emit("session_shutdown", {}, view.ctx);
			await Bun.sleep(50);
			const receiverFile = path.join(home, ".wayne", "peer-mesh", "client", `${os.hostname().split(".")[0]}:shutdown-race.json`);
			expect(loaded.injections).toHaveLength(0);
			expect(!fs.existsSync(receiverFile) || !JSON.parse(fs.readFileSync(receiverFile, "utf8")).includes("shutdown-race-id")).toBe(true);
			expect(acks).not.toContain("shutdown-race-id");
		} finally {
			server.stop(true);
		}
	});

	test("R1-1b: buffered message/error events dispatched on client socket after session_shutdown are ignored", async () => {
		const home = newHome();
		const OriginalWebSocket = globalThis.WebSocket;
		const sockets: WebSocket[] = [];
		const acks: string[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					ws.send(JSON.stringify({ t: "welcome", peer: "buffered-shutdown", max_hops: 6, lease_ms: 45000 }));
				},
				message(_ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "ack") acks.push(frame.msg_id);
				},
			},
		});
		globalThis.WebSocket = new Proxy(OriginalWebSocket, {
			construct(target, args, newTarget) {
				const ws = Reflect.construct(target, args, newTarget) as WebSocket;
				sockets.push(ws);
				return ws;
			},
		});
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "buffered-shutdown" });
			const loaded = await load();
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => sockets.length === 1 && view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
			await loaded.emit("session_shutdown", {}, view.ctx);
			const statusCountAtShutdown = view.statuses.length;
			sockets[0].dispatchEvent(new MessageEvent("message", {
				data: JSON.stringify({ t: "deliver", msg_id: "buffered-after-shutdown", from: "h:a", text: "late", hop: 0, max_hops: 6, deliver_as: "followUp", created_at: Date.now() }),
			}));
			sockets[0].dispatchEvent(new Event("error"));
			await Bun.sleep(20);
			const receiverFile = path.join(home, ".wayne", "peer-mesh", "client", `${os.hostname().split(".")[0]}:buffered-shutdown.json`);
			expect(loaded.injections).toHaveLength(0);
			expect(!fs.existsSync(receiverFile) || !JSON.parse(fs.readFileSync(receiverFile, "utf8")).includes("buffered-after-shutdown")).toBe(true);
			expect(acks).not.toContain("buffered-after-shutdown");
			expect(view.statuses.slice(statusCountAtShutdown)).toHaveLength(0);
		} finally {
			globalThis.WebSocket = OriginalWebSocket;
			server.stop(true);
		}
	});

	test("R1-2a: async sendUserMessage rejection does not ack, persist, or leak unhandled rejection", async () => {
		const home = newHome();
		let client: ServerWebSocket | undefined;
		const acks: string[] = [];
		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
		process.on("unhandledRejection", onUnhandled);
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					client = ws;
					ws.send(JSON.stringify({ t: "welcome", peer: "async-fail", max_hops: 6, lease_ms: 45000 }));
				},
				message(_ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "ack") acks.push(frame.msg_id);
				},
			},
		});
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "async-fail" });
			const loaded = await load({ inject: () => Promise.reject(new Error("queue failed")) });
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => client !== undefined && view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
			client!.send(JSON.stringify({ t: "deliver", msg_id: "async-fail-id", from: "h:a", text: "fail", hop: 0, max_hops: 6, deliver_as: "followUp", created_at: Date.now() }));
			await until(() => view.notifications.some(([text]) => text === "peer-mesh: delivery failed: queue failed"));
			await Bun.sleep(20);
			const receiverFile = path.join(home, ".wayne", "peer-mesh", "client", `${os.hostname().split(".")[0]}:async-fail.json`);
			expect(acks).not.toContain("async-fail-id");
			expect(!fs.existsSync(receiverFile) || !JSON.parse(fs.readFileSync(receiverFile, "utf8")).includes("async-fail-id")).toBe(true);
			expect(unhandled).toHaveLength(0);
			await loaded.emit("session_shutdown", {}, view.ctx);
		} finally {
			process.off("unhandledRejection", onUnhandled);
			server.stop(true);
		}
	});

	test("R1-2b: duplicate deliver while async sendUserMessage is pending injects and acks once", async () => {
		const home = newHome();
		let client: ServerWebSocket | undefined;
		const acks: string[] = [];
		const deferred = Promise.withResolvers<void>();
		let attempts = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					client = ws;
					ws.send(JSON.stringify({ t: "welcome", peer: "async-dup", max_hops: 6, lease_ms: 45000 }));
				},
				message(_ws, raw) {
					const frame = JSON.parse(String(raw)) as ClientFrame;
					if (frame.t === "ack") acks.push(frame.msg_id);
				},
			},
		});
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "async-dup" });
			const loaded = await load({
				inject: () => {
					attempts++;
					return deferred.promise;
				},
			});
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => client !== undefined && view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
			const frame = JSON.stringify({ t: "deliver", msg_id: "async-dup-id", from: "h:a", text: "dup", hop: 0, max_hops: 6, deliver_as: "followUp", created_at: Date.now() });
			client!.send(frame);
			client!.send(frame);
			await until(() => attempts === 1);
			await Bun.sleep(20);
			expect(attempts).toBe(1);
			expect(acks).toHaveLength(0);
			deferred.resolve();
			await until(() => acks.length === 1);
			await Bun.sleep(20);
			expect(loaded.injections).toHaveLength(1);
			expect(acks).toEqual(["async-dup-id"]);
			await loaded.emit("session_shutdown", {}, view.ctx);
		} finally {
			server.stop(true);
		}
	});

	test("R1-8a: probeAuth aborts hanging fetch after timeout and schedules reconnect", async () => {
		const home = newHome();
		const originalFetch = globalThis.fetch;
		let authProbeCount = 0;
		let client: ServerWebSocket | undefined;
		let connections = 0;
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					client = ws;
					connections++;
					ws.send(JSON.stringify({ t: "welcome", peer: "probe-timeout", max_hops: 6, lease_ms: 45000 }));
				},
				message() {},
			},
		});
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/v1/auth")) {
				authProbeCount++;
				const { promise, reject } = Promise.withResolvers<Response>();
				const signal = init?.signal;
				if (signal?.aborted) reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
				else signal?.addEventListener("abort", () => reject(signal.reason ?? new DOMException("Aborted", "AbortError")), { once: true });
				return promise;
			}
			return originalFetch(input, init);
		}) as typeof fetch;
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "probe-timeout" });
			const loaded = await load();
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => connections === 1 && view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
			client!.close(1006, "drop");
			await until(() => authProbeCount === 1);
			view.advance(10_000);
			await until(() => view.timers.some((t) => !t.cleared && t.ms >= 800 && t.ms < 1500));
			expect(view.statuses.at(-1)?.[1]).toBe("mesh ↻");
			for (const t of view.timers) if (!t.cleared && t.ms >= 800 && t.ms < 1500) t.fn();
			await until(() => connections === 2);
			await loaded.emit("session_shutdown", {}, view.ctx);
		} finally {
			globalThis.fetch = originalFetch;
			server.stop(true);
		}
	});

	test("R1-8b: stale probeAuth 401 after /peers reconnect does not affect new socket", async () => {
		const home = newHome();
		const originalFetch = globalThis.fetch;
		const deferredAuth = Promise.withResolvers<Response>();
		let authProbeCount = 0;
		const clients: ServerWebSocket[] = [];
		const server = Bun.serve({
			hostname: "127.0.0.1",
			port: 0,
			fetch(req, srv) { return srv.upgrade(req) ? undefined : new Response("no", { status: 400 }); },
			websocket: {
				open(ws) {
					clients.push(ws);
					ws.send(JSON.stringify({ t: "welcome", peer: "probe-stale", max_hops: 6, lease_ms: 45000 }));
				},
				message() {},
			},
		});
		globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
			if (String(input).includes("/v1/auth")) {
				authProbeCount++;
				return deferredAuth.promise;
			}
			return originalFetch(input, init);
		}) as typeof fetch;
		try {
			configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${server.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "probe-stale" });
			const loaded = await load();
			const view = makeContext();
			await loaded.emit("session_start", {}, view.ctx);
			await until(() => clients.length === 1 && view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
			clients[0].close(1006, "drop");
			await until(() => authProbeCount === 1);
			await loaded.commands.get("peers").handler("reconnect", view.ctx);
			await until(() => clients.length === 2 && view.statuses.filter(([, text]) => text?.startsWith("mesh ●")).length >= 2);
			deferredAuth.resolve(new Response(null, { status: 401 }));
			await Bun.sleep(20);
			expect(view.statuses.some(([, text]) => text === "mesh: auth failed")).toBe(false);
			expect(view.notifications.some(([text]) => text.includes("peer-mesh: auth failed"))).toBe(false);
			expect(clients[1].readyState).toBe(1);
			await loaded.emit("session_shutdown", {}, view.ctx);
		} finally {
			globalThis.fetch = originalFetch;
			server.stop(true);
		}
	});

	test("R1-10a: a child holding the address lock blocks an in-process instance", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const own = `${os.hostname().split(".")[0]}:locked`;
		const child = Bun.spawn(["bun", "run", path.join(import.meta.dir, "peer-mesh-lock-child.ts")], {
			env: {
				...process.env,
				HOME: home,
				PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`,
				PEER_MESH_TOKEN: TOKEN,
				PEER_MESH_NAME: "locked",
				PEER_MESH_ENV: path.join(home, "missing.env"),
				HOLD_MS: "30000",
			},
			stdout: "pipe",
			stderr: "pipe",
		});
		children.push(child);
		const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
		const decoder = new TextDecoder();
		let buffered = "";
		while (!buffered.includes("\n")) {
			const chunk = await reader.read();
			if (chunk.done) break;
			buffered += decoder.decode(chunk.value);
		}
		reader.releaseLock();
		const line = buffered.split("\n")[0] ?? "";
		expect(line).toBe("LOCKED");
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "locked" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await Bun.sleep(30);
		expect((await (await fetch(`http://127.0.0.1:${hub.port}/healthz`)).json()).online).toBe(1);
		expect(view.statuses.some(([, text]) => text === `mesh: address in use by pid ${child.pid}`)).toBe(true);
		expect(view.notifications.some(([text]) => text === `peer-mesh: address ${own} in use by pid ${child.pid}`)).toBe(true);
		await loaded.emit("session_shutdown", {}, view.ctx);
		child.kill("SIGKILL");
		await child.exited;
	});

	test("H2: a live flock holder keeps the address even when the file content is empty or names a dead pid", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const own = `${os.hostname().split(".")[0]}:held`;
		const lockFile = path.join(home, ".wayne", "peer-mesh", "client", `${own}.lock`);
		const childPath = path.join(import.meta.dir, "peer-mesh-lock-child.ts");
		const childEnv = {
			...process.env,
			HOME: home,
			PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`,
			PEER_MESH_TOKEN: TOKEN,
			PEER_MESH_NAME: "held",
			PEER_MESH_ENV: path.join(home, "missing.env"),
		};
		async function firstLine(child: ReturnType<typeof Bun.spawn>): Promise<string> {
			const reader = (child.stdout as ReadableStream<Uint8Array>).getReader();
			const decoder = new TextDecoder();
			let buffered = "";
			while (!buffered.includes("\n")) {
				const chunk = await reader.read();
				if (chunk.done) break;
				buffered += decoder.decode(chunk.value);
			}
			reader.releaseLock();
			return buffered.split("\n")[0] ?? "";
		}
		const holder = Bun.spawn(["bun", "run", childPath], { env: { ...childEnv, HOLD_MS: "30000" }, stdout: "pipe", stderr: "pipe" });
		children.push(holder);
		expect(await firstLine(holder)).toBe("LOCKED");
		fs.writeFileSync(lockFile, "");
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "held" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await Bun.sleep(30);
		expect((await (await fetch(`http://127.0.0.1:${hub.port}/healthz`)).json()).online).toBe(1);
		expect(view.statuses.some(([, text]) => text === "mesh: address in use by another process")).toBe(true);
		await loaded.emit("session_shutdown", {}, view.ctx);
		const dead = Bun.spawn(["true"]);
		await dead.exited;
		fs.writeFileSync(lockFile, String(dead.pid));
		const second = Bun.spawn(["bun", "run", childPath], { env: { ...childEnv, HOLD_MS: "0" }, stdout: "pipe", stderr: "pipe" });
		children.push(second);
		expect((await firstLine(second)).startsWith("BUSY")).toBe(true);
		expect(await second.exited).toBe(0);
		holder.kill("SIGKILL");
		await holder.exited;
		const released = Bun.spawn(["bun", "run", childPath], { env: { ...childEnv, HOLD_MS: "0" }, stdout: "pipe", stderr: "pipe" });
		children.push(released);
		expect(await firstLine(released)).toBe("LOCKED");
		expect(await released.exited).toBe(0);
	});

	test("R1-10b/c: dead pid lock is reclaimed and session_shutdown releases it without unlinking", async () => {
		const home = newHome();
		const hub = makeHub(home);
		const deadChild = Bun.spawn(["true"]);
		await deadChild.exited;
		const own = `${os.hostname().split(".")[0]}:reclaim`;
		const lockFile = path.join(home, ".wayne", "peer-mesh", "client", `${own}.lock`);
		fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
		fs.writeFileSync(lockFile, String(deadChild.pid));
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "reclaim" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		expect((await (await fetch(`http://127.0.0.1:${hub.port}/healthz`)).json()).online).toBe(1);
		expect(fs.readFileSync(lockFile, "utf8")).toBe(String(process.pid));
		await loaded.emit("session_shutdown", {}, view.ctx);
		expect(fs.existsSync(lockFile)).toBe(true);

		const next = await load();
		const nextView = makeContext();
		await next.emit("session_start", {}, nextView.ctx);
		await until(() => nextView.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		expect((await (await fetch(`http://127.0.0.1:${hub.port}/healthz`)).json()).online).toBe(1);
		expect(fs.existsSync(lockFile)).toBe(true);
		await next.emit("session_shutdown", {}, nextView.ctx);
	});

	test("R1-11: same-host peer_send refuses target and tool descriptions mandate local peer talk", async () => {
		const home = newHome();
		const hub = makeHub(home);
		configureEnv(home, { PEER_MESH_URL: `ws://127.0.0.1:${hub.port}/ws`, PEER_MESH_TOKEN: TOKEN, PEER_MESH_NAME: "selfhost" });
		const loaded = await load();
		const view = makeContext();
		await loaded.emit("session_start", {}, view.ctx);
		await until(() => view.statuses.some(([, text]) => text?.startsWith("mesh ●")));
		expect(loaded.tools.get("peer_send").description).toBe("Send a message to an omp session on another machine through the peer mesh. Sessions on this machine must use omp local peer talk instead: list them with agent://peers?all and message agent://<pid>. peer_send refuses targets on this machine.");
		expect(loaded.tools.get("peer_list").description).toBe("List peer-mesh addresses of omp sessions on other machines. For sessions on this machine use agent://peers?all.");
		const ownHost = os.hostname().split(".")[0].replace(/[^A-Za-z0-9._-]/gu, "-") || "x";
		const withName = await execute(loaded.tools.get("peer_send"), { to: `${ownHost}:x`, text: "hi" }, view.ctx);
		expect(withName.isError).toBe(true);
		expect(withName.content[0].text.startsWith("same_host:")).toBe(true);
		const hostOnly = await execute(loaded.tools.get("peer_send"), { to: ownHost, text: "hi" }, view.ctx);
		expect(hostOnly.isError).toBe(true);
		expect(hostOnly.content[0].text.startsWith("same_host:")).toBe(true);
		const hist = await execute(loaded.tools.get("peer_history"), {}, view.ctx);
		expect(hist.details.messages).toHaveLength(0);
		await loaded.emit("session_shutdown", {}, view.ctx);
	});
});
