/**
 * Per-root daemon control socket: a Linux abstract Unix socket bound by `wb daemon run`
 * (serving as its single-instance claim) and queried by `wb` CLI / status callers.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";

export type ControlRequest = { cmd: "status" } | { cmd: "tick"; slug?: string };

export interface BotStatus {
	slug: string;
	state: "hosted" | "standby" | "claiming";
	since?: string;
	owner?: string;
	error?: string;
	agents?: string;
}

export interface DaemonStatus {
	pid: number;
	startedAt: string;
	root: string;
	build: string;
	lastTick?: string;
	gap?: { kind: string; seconds: number; at: string };
	bots: BotStatus[];
	configErrors: string[];
}

export type ControlReply =
	| ({ ok: true } & (DaemonStatus | { ticked: string[]; standby: string[] }))
	| { ok: false; error: string };

export class ControlBusy extends Error {
	constructor(message = "wayne-botd is already running") {
		super(message);
		this.name = "ControlBusy";
	}
}

const DEFAULT_TIMEOUT_MS = 1000;
const MAX_REQUEST_BYTES = 1024;
const CONNECTION_TIMEOUT_MS = 2000;

function requireLinux(): void {
	if (os.platform() !== "linux") {
		throw new Error(`Daemon control socket needs Linux abstract sockets; this is ${os.platform()}`);
	}
}

function resolveRoot(root: string): string {
	try {
		return fs.realpathSync(root);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return path.resolve(root);
		throw e;
	}
}

export function controlName(root: string): string {
	requireLinux();
	const uid = process.getuid?.() ?? 0;
	const hash = createHash("sha1").update(resolveRoot(root)).digest("hex");
	return `\0wayne-botd:${uid}:${hash}`;
}

function parseRequest(raw: string): ControlRequest | string {
	const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return "request must be a JSON object";
	}
	const { cmd, slug } = parsed as { cmd?: unknown; slug?: unknown };
	if (cmd === "status") return { cmd: "status" };
	if (cmd === "tick") {
		if (slug !== undefined && typeof slug !== "string") {
			return "tick.slug must be a string";
		}
		return slug === undefined ? { cmd: "tick" } : { cmd: "tick", slug };
	}
	return `unknown command: ${JSON.stringify(cmd)}`;
}

export function listenControl(
	root: string,
	handle: (req: ControlRequest) => ControlReply,
): Promise<net.Server> {
	requireLinux();
	const name = controlName(root);
	const { promise, resolve, reject } = Promise.withResolvers<net.Server>();
	const server = net.createServer((c) => {
		let buf = Buffer.alloc(0);
		let handled = false;
		c.on("error", () => c.destroy());
		const timer = setTimeout(() => {
			if (!handled) {
				handled = true;
				c.destroy();
			}
		}, CONNECTION_TIMEOUT_MS);
		c.on("data", (chunk: Buffer) => {
			if (handled) return;
			buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
			const nl = buf.indexOf(0x0a);
			if ((nl === -1 && buf.length > MAX_REQUEST_BYTES) || nl > MAX_REQUEST_BYTES) {
				handled = true;
				clearTimeout(timer);
				c.destroy();
				return;
			}
			if (nl === -1) return;
			handled = true;
			clearTimeout(timer);
			const req = parseRequest(buf.subarray(0, nl).toString("utf8"));
			let reply: ControlReply;
			if (typeof req === "string") {
				reply = { ok: false, error: req };
			} else {
				try {
					reply = handle(req);
				} catch (err) {
					reply = { ok: false, error: err instanceof Error ? err.message : String(err) };
				}
			}
			c.end(`${JSON.stringify(reply)}\n`);
		});
		c.on("end", () => {
			if (!handled) {
				handled = true;
				clearTimeout(timer);
				c.destroy();
			}
		});
		c.on("close", () => clearTimeout(timer));
	});
	const onError = (e: NodeJS.ErrnoException) => {
		if (e.code === "EADDRINUSE") {
			reject(new ControlBusy(`wayne-botd is already listening for ${resolveRoot(root)}`));
		} else {
			reject(e);
		}
	};
	server.once("error", onError);
	server.listen(name, () => {
		server.off("error", onError);
		resolve(server);
	});
	return promise;
}

function parseReply(raw: string): ControlReply | string {
	const line = raw.replace(/\r?\n$/, "");
	if (!line || line.includes("\n")) return "expected one JSON line";
	let parsed: unknown;
	try {
		parsed = JSON.parse(line);
	} catch (e) {
		return e instanceof Error ? e.message : String(e);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		return "reply must be a JSON object";
	}
	const obj = parsed as { ok?: unknown; error?: unknown };
	if (typeof obj.ok !== "boolean") {
		return "reply.ok must be a boolean";
	}
	if (!obj.ok && typeof obj.error !== "string") {
		return "error reply must include string error";
	}
	return parsed as ControlReply;
}

export function callDaemon(
	root: string,
	req: ControlRequest,
	timeoutMs = DEFAULT_TIMEOUT_MS,
): Promise<ControlReply | { offline: true }> {
	requireLinux();
	const name = controlName(root);
	const { promise, resolve, reject } = Promise.withResolvers<ControlReply | { offline: true }>();
	let settled = false;
	const chunks: Buffer[] = [];
	let totalLen = 0;

	const sock = net.connect(name, () => {
		sock.write(`${JSON.stringify(req)}\n`);
	});

	const finishResolve = (value: ControlReply | { offline: true }) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		sock.destroy();
		resolve(value);
	};

	const finishReject = (err: Error) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		sock.destroy();
		reject(err);
	};

	const timer = setTimeout(() => {
		finishReject(new Error(`wayne-botd did not answer within ${timeoutMs} ms`));
	}, timeoutMs);

	sock.on("data", (chunk: Buffer) => {
		if (settled) return;
		chunks.push(chunk);
		totalLen += chunk.length;
		if (chunk.indexOf(0x0a) === -1) return;
		const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalLen);
		const nl = buf.indexOf(0x0a);
		const parsed = parseReply(buf.subarray(0, nl).toString("utf8"));
		if (typeof parsed === "string") {
			finishReject(new Error(`bad reply from wayne-botd: ${parsed}`));
		} else {
			finishResolve(parsed);
		}
	});

	sock.on("end", () => {
		if (settled) return;
		const buf = chunks.length === 0 ? Buffer.alloc(0) : chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, totalLen);
		const parsed = parseReply(buf.toString("utf8"));
		if (typeof parsed === "string") {
			finishReject(new Error(`bad reply from wayne-botd: ${parsed}`));
		} else {
			finishResolve(parsed);
		}
	});

	sock.on("error", (e: NodeJS.ErrnoException) => {
		if (settled) return;
		if (e.code === "ECONNREFUSED" || e.code === "ENOENT") {
			finishResolve({ offline: true });
		} else {
			finishReject(e);
		}
	});

	return promise;
}
