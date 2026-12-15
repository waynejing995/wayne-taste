/**
 * Authenticated loopback-only HTTP bridge for remote board sessions.
 *
 * Validates Host/Origin loopback constraints, authenticates per-host bearer tokens via
 * `remote/tokens.ts`, parses typed verb payloads, derives `host:label` authorship, and
 * delegates board operations to `wb board` as an async child process.
 */
import { execFile } from "node:child_process";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { extractMentions } from "../state/board.ts";
import { SLUG } from "../bots/registry.ts";
import { hostForToken } from "./tokens.ts";

export const DEFAULT_PORT = 18741;
export const MAX_BODY_BYTES = 65536;

const HOST_HEADER_RE = /^(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?$/i;
const BEARER_RE = /^Bearer (\S+)$/;
const LABEL_RE = /^[A-Za-z0-9._-]{1,64}$/;
const PANE_RE = /^[A-Za-z0-9_.:/@%-]{1,128}$/;
const SESSION_RE = /^[A-Za-z0-9_.:/@-]{1,128}$/;
const CREATED_RE = /^created #(\d+)$/m;
const ALLOWED_ORIGIN_HOSTS: Record<string, true> = { "127.0.0.1": true, "[::1]": true, localhost: true };
const ALLOWED_MUX: Record<string, true> = { tern: true, tmux: true, herdr: true };
const POST_VERBS: Record<string, true> = { whoami: true, list: true, show: true, create: true, update: true, comment: true, ask: true };

const BOARD_BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin", "wb");

export interface BoardRun {
	code: number | null;
	signal: string | null;
	stdout: string;
	stderr: string;
}

export type BoardRunner = (argv: string[], opts: { readOnly: boolean }) => Promise<BoardRun>;

export function spawnBoard(argv: string[], opts: { readOnly: boolean }): Promise<BoardRun> {
	const env = { ...process.env };
	delete env.WAYNE_BOT;
	const { promise, resolve } = Promise.withResolvers<BoardRun>();
	execFile(
		BOARD_BIN,
		argv,
		{
			maxBuffer: 16 << 20,
			encoding: "utf8",
			env,
			...(opts.readOnly ? { timeout: 60_000 } : {}),
		},
		(err, stdout, stderr) => {
			if (!err) {
				resolve({ code: 0, signal: null, stdout, stderr });
				return;
			}
			const ex = err as NodeJS.ErrnoException & { code?: number | string; signal?: string | null };
			const signal = ex.signal ?? null;
			if (typeof ex.code === "number") {
				resolve({ code: ex.code, signal, stdout, stderr });
				return;
			}
			if (signal !== null) {
				resolve({ code: null, signal, stdout, stderr });
				return;
			}
			resolve({ code: null, signal: null, stdout: stdout ?? "", stderr: stderr || err.message });
		},
	);
	return promise;
}

export interface AskMeta {
	mux?: "tern" | "tmux" | "herdr";
	pane?: string;
	session?: string;
}

export type BridgeRequest =
	| { verb: "whoami"; from?: string }
	| { verb: "list"; from?: string; status?: string; owner?: string; kind?: string; all?: boolean }
	| { verb: "show"; from?: string; id: number }
	| {
			verb: "create";
			from?: string;
			title: string;
			owner?: string;
			watchers?: string[];
			links?: string[];
			summary?: string;
			status?: string;
			kind?: string;
			agentName?: string;
			prRef?: string;
			wakeAt?: string;
			wakeCron?: string;
			wakeNote?: string;
		}
	| {
			verb: "update";
			from?: string;
			id: number;
			title?: string;
			status?: string;
			owner?: string;
			watchers?: string[];
			links?: string[];
			summary?: string;
			kind?: string;
			agentName?: string;
			prRef?: string;
			wakeAt?: string;
			wakeCron?: string;
			wakeNote?: string;
			wakeClear?: boolean;
		}
	| { verb: "comment"; from?: string; id: number; body: string }
	| {
			verb: "ask";
			from?: string;
			question: string;
			card?: number;
			title?: string;
			to?: string;
			links?: string[];
			meta?: AskMeta;
	  };

export class BridgeRefusal extends Error {
	readonly status: 400 | 403;

	constructor(status: 400 | 403, message: string) {
		super(message);
		this.status = status;
	}
}

function asPlainObject(val: unknown, what: string): Record<string, unknown> {
	if (typeof val !== "object" || val === null || Array.isArray(val)) {
		throw new BridgeRefusal(400, `${what} must be an object`);
	}
	return val as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: Record<string, true>, prefix = ""): void {
	for (const k of Object.keys(obj)) {
		if (!Object.hasOwn(allowed, k)) {
			throw new BridgeRefusal(400, `unknown field ${prefix}${k}`);
		}
	}
}

function requirePositiveInt(val: unknown, field: string): number {
	if (typeof val !== "number" || !Number.isSafeInteger(val) || val <= 0) {
		throw new BridgeRefusal(400, `${field} must be a positive integer`);
	}
	return val;
}

function requireNonEmptyString(val: unknown, field: string): string {
	if (typeof val !== "string" || val.trim().length === 0) {
		throw new BridgeRefusal(400, `${field} must be a non-empty string`);
	}
	return val;
}

function optionalString(val: unknown, field: string, allowEmpty = false): string | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "string") throw new BridgeRefusal(400, `${field} must be a string`);
	if (!allowEmpty && val.length === 0) throw new BridgeRefusal(400, `${field} must be non-empty`);
	return val;
}

function optionalStringArray(val: unknown, field: string): string[] | undefined {
	if (val === undefined) return undefined;
	if (!Array.isArray(val) || !val.every((x) => typeof x === "string")) {
		throw new BridgeRefusal(400, `${field} must be an array of strings`);
	}
	return val;
}

function optionalBoolean(val: unknown, field: string): boolean | undefined {
	if (val === undefined) return undefined;
	if (typeof val !== "boolean") throw new BridgeRefusal(400, `${field} must be a boolean`);
	return val;
}

function parseMeta(val: unknown): AskMeta | undefined {
	if (val === undefined) return undefined;
	const obj = asPlainObject(val, "meta");
	assertAllowedKeys(obj, { mux: true, pane: true, session: true }, "meta.");
	const out: AskMeta = {};
	if (obj.mux !== undefined) {
		if (typeof obj.mux !== "string" || !Object.hasOwn(ALLOWED_MUX, obj.mux)) {
			throw new BridgeRefusal(400, "invalid meta.mux");
		}
		out.mux = obj.mux as AskMeta["mux"];
	}
	if (obj.pane !== undefined) {
		if (typeof obj.pane !== "string" || !PANE_RE.test(obj.pane)) {
			throw new BridgeRefusal(400, "invalid meta.pane");
		}
		out.pane = obj.pane;
	}
	if (obj.session !== undefined) {
		if (typeof obj.session !== "string" || !SESSION_RE.test(obj.session)) {
			throw new BridgeRefusal(400, "invalid meta.session");
		}
		out.session = obj.session;
	}
	return out;
}

export function parseRequest(verb: string, body: unknown): BridgeRequest {
	const obj = asPlainObject(body, "body");
	const from = optionalString(obj.from, "from", true);

	switch (verb) {
		case "whoami": {
			assertAllowedKeys(obj, { from: true });
			return from !== undefined ? { verb: "whoami", from } : { verb: "whoami" };
		}
		case "list": {
			assertAllowedKeys(obj, { from: true, status: true, owner: true, kind: true, all: true });
			const status = optionalString(obj.status, "status");
			const owner = optionalString(obj.owner, "owner");
			const kind = optionalString(obj.kind, "kind");
			const all = optionalBoolean(obj.all, "all");
			return {
				verb: "list",
				...(from !== undefined ? { from } : {}),
				...(status !== undefined ? { status } : {}),
				...(owner !== undefined ? { owner } : {}),
				...(kind !== undefined ? { kind } : {}),
				...(all !== undefined ? { all } : {}),
			};
		}
		case "show": {
			assertAllowedKeys(obj, { from: true, id: true });
			const id = requirePositiveInt(obj.id, "id");
			return { verb: "show", ...(from !== undefined ? { from } : {}), id };
		}
		case "create": {
			assertAllowedKeys(obj, { from: true, title: true, owner: true, watchers: true, links: true, summary: true, status: true, kind: true, agentName: true, prRef: true, wakeAt: true, wakeCron: true, wakeNote: true });
			const title = requireNonEmptyString(obj.title, "title");
			const owner = optionalString(obj.owner, "owner");
			const watchers = optionalStringArray(obj.watchers, "watchers");
			const links = optionalStringArray(obj.links, "links");
			const summary = optionalString(obj.summary, "summary", true);
			const status = optionalString(obj.status, "status");
			const kind = optionalString(obj.kind, "kind");
			const agentName = optionalString(obj.agentName, "agentName");
			const prRef = optionalString(obj.prRef, "prRef");
			const wakeAt = optionalString(obj.wakeAt, "wakeAt");
			const wakeCron = optionalString(obj.wakeCron, "wakeCron");
			const wakeNote = optionalString(obj.wakeNote, "wakeNote", true);
			return {
				verb: "create",
				...(from !== undefined ? { from } : {}),
				title,
				...(owner !== undefined ? { owner } : {}),
				...(watchers !== undefined ? { watchers } : {}),
				...(links !== undefined ? { links } : {}),
				...(summary !== undefined ? { summary } : {}),
				...(status !== undefined ? { status } : {}),
				...(kind !== undefined ? { kind } : {}),
				...(agentName !== undefined ? { agentName } : {}),
				...(prRef !== undefined ? { prRef } : {}),
				...(wakeAt !== undefined ? { wakeAt } : {}),
				...(wakeCron !== undefined ? { wakeCron } : {}),
				...(wakeNote !== undefined ? { wakeNote } : {}),
			};
		}
		case "update": {
			assertAllowedKeys(obj, { from: true, id: true, title: true, status: true, owner: true, watchers: true, links: true, summary: true, kind: true, agentName: true, prRef: true, wakeAt: true, wakeCron: true, wakeNote: true, wakeClear: true });
			const id = requirePositiveInt(obj.id, "id");
			const title = obj.title === undefined ? undefined : requireNonEmptyString(obj.title, "title");
			const status = optionalString(obj.status, "status");
			const owner = optionalString(obj.owner, "owner", true);
			const watchers = optionalStringArray(obj.watchers, "watchers");
			const links = optionalStringArray(obj.links, "links");
			const summary = optionalString(obj.summary, "summary", true);
			const kind = optionalString(obj.kind, "kind", false);
			const agentName = optionalString(obj.agentName, "agentName", true);
			const prRef = optionalString(obj.prRef, "prRef", true);
			const wakeAt = optionalString(obj.wakeAt, "wakeAt");
			const wakeCron = optionalString(obj.wakeCron, "wakeCron");
			const wakeNote = optionalString(obj.wakeNote, "wakeNote", true);
			const wakeClear = optionalBoolean(obj.wakeClear, "wakeClear");
			return {
				verb: "update",
				...(from !== undefined ? { from } : {}),
				id,
				...(title !== undefined ? { title } : {}),
				...(status !== undefined ? { status } : {}),
				...(owner !== undefined ? { owner } : {}),
				...(watchers !== undefined ? { watchers } : {}),
				...(links !== undefined ? { links } : {}),
				...(summary !== undefined ? { summary } : {}),
				...(kind !== undefined ? { kind } : {}),
				...(agentName !== undefined ? { agentName } : {}),
				...(prRef !== undefined ? { prRef } : {}),
				...(wakeAt !== undefined ? { wakeAt } : {}),
				...(wakeCron !== undefined ? { wakeCron } : {}),
				...(wakeNote !== undefined ? { wakeNote } : {}),
				...(wakeClear !== undefined ? { wakeClear } : {}),
			};
		}
		case "comment": {
			assertAllowedKeys(obj, { from: true, id: true, body: true });
			const id = requirePositiveInt(obj.id, "id");
			const commentBody = requireNonEmptyString(obj.body, "body");
			return { verb: "comment", ...(from !== undefined ? { from } : {}), id, body: commentBody };
		}
		case "ask": {
			assertAllowedKeys(obj, { from: true, question: true, card: true, title: true, to: true, links: true, meta: true });
			const question = requireNonEmptyString(obj.question, "question");
			const hasCard = obj.card !== undefined;
			const hasTitle = obj.title !== undefined;
			if (hasCard === hasTitle) {
				throw new BridgeRefusal(400, hasCard ? "ask accepts card or title, not both" : "ask requires card or title");
			}
			const card = hasCard ? requirePositiveInt(obj.card, "card") : undefined;
			const title = hasTitle ? requireNonEmptyString(obj.title, "title") : undefined;
			let to: string | undefined;
			if (obj.to !== undefined) {
				if (typeof obj.to !== "string" || !SLUG.test(obj.to)) {
					throw new BridgeRefusal(400, "to must be a valid bot slug");
				}
				to = obj.to;
			}
			if (card !== undefined && obj.links !== undefined) {
				throw new BridgeRefusal(400, "links apply only with title");
			}
			const links = optionalStringArray(obj.links, "links");
			const meta = parseMeta(obj.meta);
			return {
				verb: "ask",
				...(from !== undefined ? { from } : {}),
				question,
				...(card !== undefined ? { card } : {}),
				...(title !== undefined ? { title } : {}),
				...(to !== undefined ? { to } : {}),
				...(links !== undefined ? { links } : {}),
				...(meta !== undefined ? { meta } : {}),
			};
		}
		default:
			throw new BridgeRefusal(400, `unknown verb ${verb}`);
	}
}

export function authorFor(host: string, from: string | undefined): string {
	if (from === undefined) return `${host}:cli`;
	const colon = from.indexOf(":");
	let label: string;
	if (colon < 0) {
		label = from;
	} else {
		const fromHost = from.slice(0, colon);
		if (fromHost !== host) {
			throw new BridgeRefusal(403, "from host does not match token");
		}
		label = from.slice(colon + 1);
	}
	if (!LABEL_RE.test(label)) {
		throw new BridgeRefusal(400, "invalid from label");
	}
	return `${host}:${label}`;
}

export function replyToLine(host: string, meta: AskMeta | undefined): string {
	const parts = [`host=${host}`];
	if (meta?.mux !== undefined) parts.push(`mux=${meta.mux}`);
	if (meta?.pane !== undefined) parts.push(`pane=${meta.pane}`);
	if (meta?.session !== undefined) parts.push(`session=${meta.session}`);
	return `[reply-to ${parts.join(" ")}]`;
}

export function boardArgv(req: Exclude<BridgeRequest, { verb: "whoami" | "ask" }>, author: string): string[] {
	switch (req.verb) {
		case "list": {
			const argv = ["board", "ls"];
			if (req.status !== undefined) argv.push("--status", req.status);
			if (req.owner !== undefined) argv.push("--owner", req.owner);
			if (req.kind !== undefined) argv.push("--kind", req.kind);
			if (req.all === true) argv.push("--all");
			return argv;
		}
		case "show":
			return ["board", "show", "--", String(req.id)];
		case "create": {
			const argv = ["board", "create"];
			if (req.owner !== undefined) argv.push("--owner", req.owner);
			if (req.watchers !== undefined) argv.push("--watchers", req.watchers.join(","));
			if (req.links !== undefined) {
				for (const l of req.links) argv.push("--link", l);
			}
			if (req.summary !== undefined) argv.push("--summary", req.summary);
			if (req.status !== undefined) argv.push("--status", req.status);
			if (req.kind !== undefined) argv.push("--kind", req.kind);
			if (req.agentName !== undefined) argv.push("--agent", req.agentName);
			if (req.prRef !== undefined) argv.push("--pr", req.prRef);
			if (req.wakeAt !== undefined) argv.push("--wake-at", req.wakeAt);
			if (req.wakeCron !== undefined) argv.push("--wake-cron", req.wakeCron);
			if (req.wakeNote !== undefined) argv.push("--wake-note", req.wakeNote);
			argv.push("--author", author, "--", req.title);
			return argv;
		}
		case "update": {
			const argv = ["board", "update"];
			if (req.title !== undefined) argv.push("--title", req.title);
			if (req.status !== undefined) argv.push("--status", req.status);
			if (req.owner !== undefined) argv.push("--owner", req.owner);
			if (req.watchers !== undefined) argv.push("--watchers", req.watchers.join(","));
			if (req.links !== undefined) {
				for (const l of req.links) argv.push("--link", l);
			}
			if (req.summary !== undefined) argv.push("--summary", req.summary);
			if (req.kind !== undefined) argv.push("--kind", req.kind);
			if (req.agentName !== undefined) argv.push("--agent", req.agentName);
			if (req.prRef !== undefined) argv.push("--pr", req.prRef);
			if (req.wakeAt !== undefined) argv.push("--wake-at", req.wakeAt);
			if (req.wakeCron !== undefined) argv.push("--wake-cron", req.wakeCron);
			if (req.wakeNote !== undefined) argv.push("--wake-note", req.wakeNote);
			if (req.wakeClear === true) argv.push("--wake-clear");
			argv.push("--author", author, "--", String(req.id));
			return argv;
		}
		case "comment":
			return ["board", "comment", "--author", author, "--", String(req.id), req.body];
	}
}

export interface BridgeDeps {
	runner: BoardRunner;
	root?: string; // bots root; default botsRoot()
	bots: () => ReadonlySet<string>; // existing bot slugs, for ask
	log: (line: string) => void; // one line per request
}

class PayloadTooLarge extends Error {}

function readBodyLimited(req: http.IncomingMessage): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const chunks: Buffer[] = [];
	let total = 0;
	let done = false;

	const cleanup = () => {
		req.off("data", onData);
		req.off("end", onEnd);
		req.off("error", onError);
		req.off("aborted", onAborted);
	};

	const onData = (chunk: Buffer) => {
		if (done) return;
		total += chunk.length;
		if (total > MAX_BODY_BYTES) {
			done = true;
			req.pause();
			cleanup();
			reject(new PayloadTooLarge());
			return;
		}
		chunks.push(chunk);
	};

	const onEnd = () => {
		if (done) return;
		done = true;
		cleanup();
		resolve(Buffer.concat(chunks).toString("utf8"));
	};

	const onError = (err: Error) => {
		if (done) return;
		done = true;
		cleanup();
		reject(err);
	};

	const onAborted = () => {
		if (done) return;
		done = true;
		cleanup();
		reject(new Error("request aborted"));
	};

	req.on("data", onData);
	req.on("end", onEnd);
	req.on("error", onError);
	req.on("aborted", onAborted);
	return promise;
}

function isAllowedOrigin(originHeader: string | string[] | undefined): boolean {
	if (originHeader === undefined) return true;
	if (Array.isArray(originHeader)) return false;
	if (originHeader === "") return true;
	try {
		const u = new URL(originHeader);
		return Object.hasOwn(ALLOWED_ORIGIN_HOSTS, u.hostname.toLowerCase());
	} catch {
		return false;
	}
}

function isJsonContentType(header: string | string[] | undefined): boolean {
	if (typeof header !== "string") return false;
	const mediaType = header.split(";")[0]?.trim().toLowerCase();
	return mediaType === "application/json";
}

function sendJson(
	res: http.ServerResponse,
	status: number,
	payload: Record<string, unknown>,
	extraHeaders: Record<string, string> = {},
): void {
	const body = JSON.stringify(payload);
	res.writeHead(status, {
		"Content-Type": "application/json",
		"Content-Length": Buffer.byteLength(body),
		...extraHeaders,
	});
	res.end(body);
}

function runnerStatus(run: BoardRun): 200 | 422 | 500 {
	if (run.code === 0) return 200;
	if (run.code === 1) return 422;
	return 500;
}

export function createBridge(deps: BridgeDeps): (req: http.IncomingMessage, res: http.ServerResponse) => void {
	return (req, res) => {
		const start = Date.now();
		const method = req.method ?? "";
		const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
		let host: string | undefined;

		const reply = (
			status: number,
			payload: Record<string, unknown>,
			extraHeaders: Record<string, string> = {},
		) => {
			if (!res.headersSent) {
				sendJson(res, status, payload, extraHeaders);
			}
			const ms = Date.now() - start;
			deps.log(`${new Date().toISOString()} ${host ?? "-"} ${method} ${urlPath} ${status} ${ms}ms`);
		};

		void (async () => {
			// 1. Host header loopback check
			const hostHeader = req.headers.host;
			if (typeof hostHeader !== "string" || !HOST_HEADER_RE.test(hostHeader)) {
				reply(403, { ok: false, error: "forbidden host" });
				return;
			}

			// 2. Origin header loopback check
			if (!isAllowedOrigin(req.headers.origin)) {
				reply(403, { ok: false, error: "forbidden origin" });
				return;
			}

			// 3 & 4. Route and method, plus unauthenticated GET /healthz
			if (urlPath === "/healthz") {
				if (method !== "GET") {
					reply(405, { ok: false, error: "method not allowed" });
					return;
				}
				reply(200, { ok: true });
				return;
			}

			const verb = urlPath.startsWith("/v1/") ? urlPath.slice(4) : "";
			if (!Object.hasOwn(POST_VERBS, verb)) {
				reply(404, { ok: false, error: "not found" });
				return;
			}
			if (method !== "POST") {
				reply(405, { ok: false, error: "method not allowed" });
				return;
			}

			// 5. Bearer token authentication
			const authHeader = req.headers.authorization;
			const authMatch = typeof authHeader === "string" ? BEARER_RE.exec(authHeader) : null;
			if (!authMatch) {
				reply(401, { ok: false, error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
				return;
			}
			host = hostForToken(authMatch[1]!, deps.root, deps.log);
			if (host === undefined) {
				reply(401, { ok: false, error: "unauthorized" }, { "WWW-Authenticate": "Bearer" });
				return;
			}

			// 6. Content-Type, streaming body limit, JSON parse
			if (!isJsonContentType(req.headers["content-type"])) {
				reply(415, { ok: false, error: "unsupported media type" });
				return;
			}

			let rawBody: string;
			try {
				rawBody = await readBodyLimited(req);
			} catch (e) {
				if (e instanceof PayloadTooLarge) {
					reply(413, { ok: false, error: "payload too large" }, { Connection: "close" });
					return;
				}
				throw e;
			}

			let parsedJson: unknown;
			try {
				parsedJson = JSON.parse(rawBody);
			} catch {
				reply(400, { ok: false, error: "invalid json" });
				return;
			}

			// 7. Typed request parsing and authorship
			const parsed = parseRequest(verb, parsedJson);
			const author = authorFor(host, parsed.from);

			if (parsed.verb === "whoami") {
				reply(200, { ok: true, author });
				return;
			}

			if (parsed.verb === "ask") {
				const to = parsed.to ?? "alfred";
				if (!deps.bots().has(to)) {
					throw new BridgeRefusal(400, `unknown bot ${to}`);
				}
				const hasMention = extractMentions(parsed.question, new Set([to])).mentions.includes(to);
				const commentBody = `${replyToLine(host, parsed.meta)}\n${hasMention ? parsed.question : `@${to} ${parsed.question}`}`;

				let cardId: number;
				let createStdout = "";
				let createStderr = "";

				if (parsed.title !== undefined) {
					const createArgv = boardArgv({ verb: "create", title: parsed.title, links: parsed.links, status: "needs_you" }, author);
					const cr = await deps.runner(createArgv, { readOnly: false });
					if (cr.code !== 0) {
						reply(runnerStatus(cr), { ok: false, stdout: cr.stdout, stderr: cr.stderr });
						return;
					}
					const match = CREATED_RE.exec(cr.stdout);
					if (!match) {
						reply(500, { ok: false, error: "unexpected create output" });
						return;
					}
					cardId = Number(match[1]);
					createStdout = cr.stdout;
					createStderr = cr.stderr;
				} else {
					cardId = parsed.card!;
				}

				const commentArgv = boardArgv({ verb: "comment", id: cardId, body: commentBody }, author);
				const cm = await deps.runner(commentArgv, { readOnly: false });
				const stdout = createStdout + cm.stdout;
				const stderr = createStderr + cm.stderr;
				const status = runnerStatus(cm);
				if (status === 200) {
					reply(200, { ok: true, stdout, stderr, card: cardId });
				} else {
					reply(status, { ok: false, stdout, stderr });
				}
				return;
			}

			const readOnly = parsed.verb === "list" || parsed.verb === "show";
			const argv = boardArgv(parsed, author);
			const run = await deps.runner(argv, { readOnly });
			const status = runnerStatus(run);
			reply(status, { ok: status === 200, stdout: run.stdout, stderr: run.stderr });
		})().catch((err: unknown) => {
			if (err instanceof BridgeRefusal) {
				reply(err.status, { ok: false, error: err.message });
				return;
			}
			const msg = err instanceof Error ? err.message : String(err);
			deps.log(`bridge error: ${msg}`);
			reply(500, { ok: false, error: "internal error" });
		});
	};
}

export function serveBridge(opts: { port: number; deps: BridgeDeps }): Promise<{ port: number; close(): Promise<void> }> {
	const server = http.createServer(createBridge(opts.deps));
	const { promise, resolve, reject } = Promise.withResolvers<{ port: number; close(): Promise<void> }>();
	server.once("error", reject);
	server.listen(opts.port, "127.0.0.1", () => {
		server.off("error", reject);
		const addr = server.address();
		if (!addr || typeof addr === "string") {
			server.close();
			reject(new Error("unexpected server address"));
			return;
		}
		let closing: Promise<void> | undefined;
		resolve({
			port: addr.port,
			close() {
				if (!closing) {
					const { promise: closePromise, resolve: res, reject: rej } = Promise.withResolvers<void>();
					server.close((err) => (err ? rej(err) : res()));
					server.closeIdleConnections();
					closing = closePromise;
				}
				return closing;
			},
		});
	});
	return promise;
}
