/**
 * Per-bot wake doorbell: a Linux abstract Unix socket bound by the bot's active
 * HomeBinding and rung by `bin/board` after committing a wake row.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as net from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { botsRoot } from "../bots/registry.ts";

export type BellState = "delivered" | "busy" | "compacting" | "idle-empty";

export interface BellReply {
	state: BellState;
	delivered: number[];
}

export type RingOutcome =
	| { kind: "answered"; reply: BellReply }
	| { kind: "offline" }
	| { kind: "no-answer"; reason: string };

const BELL_STATES: Record<BellState, true> = {
	delivered: true,
	busy: true,
	compacting: true,
	"idle-empty": true,
};
const DEFAULT_TIMEOUT_MS = 1000;
// A ring is one short line ("ring\n"); anything longer is abuse, not a request.
const MAX_REQUEST_BYTES = 64;
const CONNECTION_TIMEOUT_MS = 2000;

function requireLinux(): void {
	if (os.platform() !== "linux") {
		throw new Error(`Board doorbell needs Linux abstract sockets; this is ${os.platform()}`);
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

export function bellName(slug: string, root = botsRoot()): string {
	const uid = process.getuid?.() ?? 0;
	const hash = createHash("sha1").update(`${resolveRoot(root)}:${slug}`).digest("hex");
	return `\0wayne-board-wake:${uid}:${hash}`;
}

export function listenBell(slug: string, onRing: () => BellReply, root = botsRoot()): Promise<net.Server> {
	requireLinux();
	const name = bellName(slug, root);
	const { promise, resolve, reject } = Promise.withResolvers<net.Server>();
	const server = net.createServer((c) => {
		let buf = Buffer.alloc(0);
		let handled = false;
		c.on("error", () => c.destroy());
		const timer = setTimeout(() => c.destroy(), CONNECTION_TIMEOUT_MS);
		c.on("data", (chunk: Buffer) => {
			if (handled) return;
			buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
			const nl = buf.indexOf(0x0a);
			if ((nl === -1 && buf.length > MAX_REQUEST_BYTES) || nl > MAX_REQUEST_BYTES) {
				handled = true;
				c.destroy();
				return;
			}
			if (nl === -1) return;
			handled = true;
			clearTimeout(timer);
			// The request line ("ring\n") is fixed and never decoded; only its byte length is checked.
			let reply: BellReply;
			try {
				reply = onRing();
			} catch (err) {
				const msg = err instanceof Error ? err.stack ?? err.message : String(err);
				process.stderr.write(`board doorbell error (${slug}): ${msg}\n`);
				reply = { state: "busy", delivered: [] };
			}
			c.end(`${JSON.stringify(reply)}\n`);
		});
		c.on("end", () => {
			if (!handled) c.destroy();
		});
		c.on("close", () => clearTimeout(timer));
	});
	server.once("error", (e: NodeJS.ErrnoException) => {
		if (e.code === "EADDRINUSE") {
			reject(new Error(`board doorbell for '${slug}' is already in use`));
		} else {
			reject(e);
		}
	});
	server.listen(name, () => {
		server.unref();
		resolve(server);
	});
	return promise;
}

function parseReply(raw: string): BellReply | string {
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
	const { state, delivered } = parsed as { state?: unknown; delivered?: unknown };
	if (typeof state !== "string" || !Object.hasOwn(BELL_STATES, state)) {
		return `invalid state ${JSON.stringify(state)}`;
	}
	if (!Array.isArray(delivered) || !delivered.every((n) => typeof n === "number" && Number.isInteger(n))) {
		return "delivered must be an array of integers";
	}
	return { state: state as BellState, delivered };
}

export function ringBell(slug: string, root = botsRoot(), timeoutMs = DEFAULT_TIMEOUT_MS): Promise<RingOutcome> {
	requireLinux();
	const name = bellName(slug, root);
	const { promise, resolve, reject } = Promise.withResolvers<RingOutcome>();
	let settled = false;
	let body = "";
	const sock = net.connect(name, () => {
		sock.write("ring\n");
	});
	const timer = setTimeout(() => {
		if (settled) return;
		settled = true;
		sock.destroy();
		resolve({ kind: "no-answer", reason: `timed out after ${timeoutMs} ms` });
	}, timeoutMs);
	const finish = (outcome: RingOutcome) => {
		if (settled) return;
		settled = true;
		clearTimeout(timer);
		resolve(outcome);
	};
	sock.setEncoding("utf8");
	sock.on("data", (chunk: string) => {
		body += chunk;
	});
	sock.on("end", () => {
		const parsed = parseReply(body);
		if (typeof parsed === "string") {
			finish({ kind: "no-answer", reason: `bad reply: ${parsed}` });
		} else {
			finish({ kind: "answered", reply: parsed });
		}
	});
	sock.on("error", (e: NodeJS.ErrnoException) => {
		if (settled) return;
		if (e.code === "ECONNREFUSED" || e.code === "ENOENT") {
			finish({ kind: "offline" });
		} else if (e.code === "ECONNRESET" || e.code === "EPIPE") {
			finish({ kind: "no-answer", reason: e.message });
		} else {
			settled = true;
			clearTimeout(timer);
			reject(e);
		}
	});
	return promise;
}
