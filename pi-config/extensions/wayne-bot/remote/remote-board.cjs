#!/usr/bin/env node
"use strict";
/**
 * remote-board: the client a remote host runs to reach the coordinator's board bridge (remote/bridge.ts).
 *
 * One CommonJS file on node 18+ with no dependencies, so an installed copy needs no package.json beside it.
 * Reads WAYNE_BRIDGE_URL, WAYNE_BRIDGE_TOKEN_FILE, WAYNE_BRIDGE_TIMEOUT_MS, WAYNE_BRIDGE_FROM, WAYNE_AGENT_WATCH,
 * PI_SESSION_ID, TERN_PANE, TMUX_PANE and HERDR_PANE_ID.
 * Exit: 0 ok · 1 usage or board refusal · 2 URL or token refused · 3 bridge unreachable or failed.
 */
const http = require("node:http");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const DEFAULT_URL = "http://127.0.0.1:18741";
const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_TOKEN_FILE = path.join(os.homedir(), ".config", "wayne-bot", "bridge-token");
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
const MUTATING = new Set(["create", "update", "comment", "ask"]);
const REMOTE_HOST = "the remote host";

// option -> "value" (one value), "multi" (repeatable, collected into links) or "flag"
const VERBS = {
	ping: { usage: "ping", opts: {}, min: 0, max: 0 },
	whoami: { usage: "whoami [--from [HOST:]LABEL]", opts: { from: "value" }, min: 0, max: 0 },
	list: {
		usage: "list [--status S] [--owner SLUG] [--kind K] [--all] [--from [HOST:]LABEL]",
		opts: { from: "value", status: "value", owner: "value", kind: "value", all: "flag" },
		min: 0,
		max: 0,
	},
	show: { usage: "show <id> [--from [HOST:]LABEL]", opts: { from: "value" }, min: 1, max: 1 },
	create: {
		usage: "create <title> [--owner SLUG] [--watchers a,b] [--link REF]... [--summary T] [--status S] [--kind K] [--agent NAME] [--pr OWNER/REPO#N] [--wake-at T] [--wake-cron EXPR] [--wake-note T] [--from [HOST:]LABEL]",
		opts: { from: "value", owner: "value", watchers: "value", link: "multi", summary: "value", status: "value", kind: "value", agent: "value", pr: "value", "wake-at": "value", "wake-cron": "value", "wake-note": "value" },
		min: 1,
		max: 1,
	},
	update: {
		usage: "update <id> [--title T] [--status S] [--owner SLUG|\"\"] [--watchers a,b] [--link REF]... [--summary T] [--kind K] [--agent NAME|\"\"] [--pr OWNER/REPO#N|\"\"] [--wake-at T] [--wake-cron EXPR] [--wake-note T] [--wake-clear] [--from [HOST:]LABEL]",
		opts: { from: "value", title: "value", status: "value", owner: "value", watchers: "value", link: "multi", summary: "value", kind: "value", agent: "value", pr: "value", "wake-at": "value", "wake-cron": "value", "wake-note": "value", "wake-clear": "flag" },
		min: 1,
		max: 1,
	},
	comment: { usage: "comment <id> [--] <body...> [--from [HOST:]LABEL]", opts: { from: "value" }, min: 2, max: Infinity },
	ask: {
		usage: "ask (--card ID | --title T) [--to SLUG] [--link REF]... [--from [HOST:]LABEL] [--] <question...>",
		opts: { from: "value", card: "value", title: "value", to: "value", link: "multi" },
		min: 1,
		max: Infinity,
	},
};

class Failure extends Error {
	constructor(status, text) {
		super(text);
		this.status = status;
	}
}

const usage = (msg) => new Failure(1, `remote-board: ${msg}\n`);
const refusal = (msg) => new Failure(2, `remote-board: ${msg}\n`);

function parseArgs(argv) {
	const [verb, ...rest] = argv;
	if (verb === undefined) throw usage(`usage: remote-board <ping|whoami|list|show|create|update|comment|ask> ...`);
	if (!Object.hasOwn(VERBS, verb)) throw usage(`unknown verb ${verb}`);
	const spec = VERBS[verb];
	const opts = {};
	const links = [];
	const pos = [];
	let optionsEnded = false;
	for (let i = 0; i < rest.length; i++) {
		const arg = rest[i];
		if (!optionsEnded && arg === "--") {
			optionsEnded = true;
			continue;
		}
		if (optionsEnded || !arg.startsWith("--")) {
			pos.push(arg);
			continue;
		}
		const name = arg.slice(2);
		const kind = Object.hasOwn(spec.opts, name) ? spec.opts[name] : undefined;
		if (kind === undefined) throw usage(`unknown option ${arg} for ${verb}; usage: remote-board ${spec.usage}`);
		if (kind === "flag") {
			opts[name] = true;
			continue;
		}
		if (i + 1 >= rest.length) throw usage(`${arg} needs a value`);
		const value = rest[++i];
		if (kind === "multi") links.push(value);
		else opts[name] = value;
	}
	if (pos.length < spec.min || pos.length > spec.max) throw usage(`usage: remote-board ${spec.usage}`);
	return { verb, opts, links, pos };
}

function idArg(text) {
	if (!/^[1-9][0-9]*$/.test(text) || !Number.isSafeInteger(Number(text))) {
		throw usage(`card id must be a positive integer, got ${text}`);
	}
	return Number(text);
}

function listArg(text) {
	return text === "" ? [] : text.split(",");
}

function resolveLabel(from, env) {
	if (from !== undefined) return from;
	if (env.WAYNE_BRIDGE_FROM) return env.WAYNE_BRIDGE_FROM;
	if (env.WAYNE_AGENT_WATCH) return env.WAYNE_AGENT_WATCH;
	if (env.PI_SESSION_ID) return env.PI_SESSION_ID.slice(0, 8);
	return undefined;
}

function askMeta(env) {
	const meta = {};
	if (env.TERN_PANE) {
		meta.mux = "tern";
		meta.pane = env.TERN_PANE;
	} else if (env.TMUX_PANE) {
		meta.mux = "tmux";
		meta.pane = env.TMUX_PANE;
	} else if (env.HERDR_PANE_ID) {
		meta.mux = "herdr";
		meta.pane = env.HERDR_PANE_ID;
	}
	if (env.PI_SESSION_ID) meta.session = env.PI_SESSION_ID;
	return Object.keys(meta).length > 0 ? meta : undefined;
}

function copyDefined(src, dst, keys) {
	for (const k of keys) if (src[k] !== undefined) dst[k] = src[k];
}

function buildBody({ verb, opts, links, pos }, label, env) {
	const body = {};
	if (label !== undefined) body.from = label;
	switch (verb) {
		case "whoami":
		case "ping":
			break;
		case "list":
			copyDefined(opts, body, ["status", "owner", "kind"]);
			if (opts.all) body.all = true;
			break;
		case "show":
			body.id = idArg(pos[0]);
			break;
		case "create":
			body.title = pos[0];
			copyDefined(opts, body, ["owner", "summary", "status", "kind"]);
			if (opts.agent !== undefined) body.agentName = opts.agent;
			if (opts.pr !== undefined) body.prRef = opts.pr;
			if (opts["wake-at"] !== undefined) body.wakeAt = opts["wake-at"];
			if (opts["wake-cron"] !== undefined) body.wakeCron = opts["wake-cron"];
			if (opts["wake-note"] !== undefined) body.wakeNote = opts["wake-note"];
			if (opts.watchers !== undefined) body.watchers = listArg(opts.watchers);
			if (links.length > 0) body.links = links;
			break;
		case "update":
			body.id = idArg(pos[0]);
			copyDefined(opts, body, ["title", "status", "owner", "summary", "kind"]);
			if (opts.agent !== undefined) body.agentName = opts.agent;
			if (opts.pr !== undefined) body.prRef = opts.pr;
			if (opts["wake-at"] !== undefined) body.wakeAt = opts["wake-at"];
			if (opts["wake-cron"] !== undefined) body.wakeCron = opts["wake-cron"];
			if (opts["wake-note"] !== undefined) body.wakeNote = opts["wake-note"];
			if (opts["wake-clear"] === true) body.wakeClear = true;
			if (opts.watchers !== undefined) body.watchers = listArg(opts.watchers);
			if (links.length > 0) body.links = links;
			break;
		case "comment":
			body.id = idArg(pos[0]);
			body.body = pos.slice(1).join(" ");
			break;
		case "ask": {
			if ((opts.card === undefined) === (opts.title === undefined)) {
				throw usage("ask needs exactly one of --card ID or --title T");
			}
			body.question = pos.join(" ");
			if (opts.card !== undefined) {
				if (links.length > 0) throw usage("--link applies only with --title");
				body.card = idArg(opts.card);
			} else {
				body.title = opts.title;
				if (links.length > 0) body.links = links;
			}
			copyDefined(opts, body, ["to"]);
			const meta = askMeta(env);
			if (meta !== undefined) body.meta = meta;
			break;
		}
	}
	return body;
}

function bridgeUrl(env) {
	const raw = env.WAYNE_BRIDGE_URL || DEFAULT_URL;
	let url;
	try {
		url = new URL(raw);
	} catch {
		throw refusal(`WAYNE_BRIDGE_URL is not a URL: ${raw}`);
	}
	if (url.protocol !== "http:") throw refusal(`WAYNE_BRIDGE_URL must use http: ${raw}`);
	if (!LOOPBACK.has(url.hostname)) {
		throw refusal(`WAYNE_BRIDGE_URL must name 127.0.0.1, localhost or [::1]: ${raw}`);
	}
	return url;
}

function timeoutMs(env) {
	const raw = env.WAYNE_BRIDGE_TIMEOUT_MS || String(DEFAULT_TIMEOUT_MS);
	if (!/^[1-9][0-9]*$/.test(raw)) throw refusal(`WAYNE_BRIDGE_TIMEOUT_MS must be a positive integer, got ${raw}`);
	return Number(raw);
}

function readToken(env) {
	const file = env.WAYNE_BRIDGE_TOKEN_FILE || DEFAULT_TOKEN_FILE;
	let st;
	try {
		st = fs.statSync(file);
	} catch (err) {
		throw refusal(`token file ${file} cannot be read (${err.code})`);
	}
	if (!st.isFile()) throw refusal(`token file ${file} is not a regular file`);
	const mode = st.mode & 0o777;
	if (mode & 0o077) throw refusal(`token file ${file} has mode 0${mode.toString(8)}; it must be 0600`);
	let token;
	try {
		token = fs.readFileSync(file, "utf8").trim();
	} catch (err) {
		throw refusal(`token file ${file} cannot be read (${err.code})`);
	}
	if (token === "") throw refusal(`token file ${file} is empty`);
	return token;
}

function request(cfg, method, route, token, body) {
	const headers = { Host: cfg.url.host };
	if (token !== undefined) headers.Authorization = `Bearer ${token}`;
	const payload = body === undefined ? undefined : JSON.stringify(body);
	if (payload !== undefined) {
		headers["Content-Type"] = "application/json";
		headers["Content-Length"] = Buffer.byteLength(payload);
	}
	return new Promise((resolve, reject) => {
		let sent = false;
		const req = http.request(
			{
				host: cfg.url.hostname.replace(/^\[(.*)\]$/, "$1"),
				port: Number(cfg.url.port || 80),
				method,
				path: route,
				headers,
				agent: false,
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString("utf8") }));
				res.on("error", (err) => reject(Object.assign(err, { sent })));
			},
		);
		req.setTimeout(cfg.timeoutMs, () => {
			req.destroy(Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }));
		});
		req.on("error", (err) => reject(Object.assign(err, { sent })));
		if (payload === undefined) {
			req.end();
		} else {
			req.end(payload, () => {
				sent = true;
			});
		}
	});
}

async function call(cfg, verb, token, body) {
	const method = verb === "ping" ? "GET" : "POST";
	const route = verb === "ping" ? "/healthz" : `/v1/${verb}`;
	try {
		return await request(cfg, method, route, token, body);
	} catch (err) {
		const lines = [
			`remote-board: cannot reach the coordinator bridge at ${cfg.url.origin} (${err.code ?? err.message}); check wayne-bot-remote-tunnel@${cfg.host} on the coordinator`,
		];
		if (MUTATING.has(verb) && err.sent) lines.push("remote-board: outcome unknown: run remote-board show/list before retrying");
		throw new Failure(3, `${lines.join("\n")}\n`);
	}
}

function parseJson(text) {
	try {
		const value = JSON.parse(text);
		return value !== null && typeof value === "object" && !Array.isArray(value) ? value : undefined;
	} catch {
		return undefined;
	}
}

function emit(json) {
	if (typeof json.stdout === "string") process.stdout.write(json.stdout);
	if (typeof json.stderr === "string") process.stderr.write(json.stderr);
}

function respond(verb, cfg, res) {
	const json = parseJson(res.text);
	const { status } = res;
	if (status === 401 || status === 403) {
		const detail = status === 403 ? `: ${json?.error ?? "forbidden"}` : "";
		throw refusal(`token rejected by the bridge (${status})${detail}; reinstall with bin/bridge install ${cfg.host} on the coordinator`);
	}
	if (json === undefined) throw new Failure(3, `remote-board: unexpected answer from the bridge (${status})\n`);
	if (status >= 500) {
		emit(json);
		throw new Failure(3, `remote-board: cannot reach the coordinator bridge at ${cfg.url.origin} (${status}); check wayne-bot-remote-tunnel@${cfg.host} on the coordinator\n`);
	}
	if (status === 200) {
		if (verb === "ping") {
			if (json.ok !== true) throw new Failure(3, "remote-board: unexpected answer from the bridge (200)\n");
			process.stdout.write("ok\n");
		} else if (verb === "whoami") {
			if (typeof json.author !== "string") throw new Failure(3, "remote-board: unexpected answer from the bridge (200)\n");
			process.stdout.write(`${json.author}\n`);
		} else {
			emit(json);
		}
		return 0;
	}
	if ([400, 404, 405, 413, 415, 422].includes(status)) {
		if (typeof json.error === "string") process.stderr.write(`remote-board: ${json.error}\n`);
		emit(json);
		return 1;
	}
	throw new Failure(3, `remote-board: unexpected answer from the bridge (${status})\n`);
}

async function main(argv, env) {
	const parsed = parseArgs(argv);
	const label = resolveLabel(parsed.opts.from, env);
	const body = parsed.verb === "ping" ? undefined : buildBody(parsed, label, env);
	const cfg = {
		url: bridgeUrl(env),
		timeoutMs: timeoutMs(env),
		host: label !== undefined && label.includes(":") ? label.slice(0, label.indexOf(":")) : REMOTE_HOST,
	};
	const token = parsed.verb === "ping" ? undefined : readToken(env);
	const res = await call(cfg, parsed.verb, token, body);
	return respond(parsed.verb, cfg, res);
}

main(process.argv.slice(2), process.env)
	.then((code) => {
		process.exitCode = code;
	})
	.catch((err) => {
		if (!(err instanceof Failure)) throw err;
		process.stderr.write(err.message);
		process.exitCode = err.status;
	});
