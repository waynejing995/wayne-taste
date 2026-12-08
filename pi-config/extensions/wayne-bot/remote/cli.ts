/**
 * `bridge`: the coordinator command for the remote board bridge (see ../bin/bridge) — serve the
 * loopback HTTP bridge, issue and revoke per-host bearer tokens, push the remote client over
 * ssh stdin, and check both ends.
 *
 * Usage and data errors print `Error: <message>` on stderr and exit 1, like board/cli.ts. A raw
 * token moves only through file contents and ssh stdin: never in argv, output, or logs.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
// BotConfigError is used as a value (instanceof in bots()); a `type` import is erased by
// strip-types and breaks ask with a ReferenceError at runtime.
import { BotConfigError, listBots } from "../bots/registry.ts";
import { DEFAULT_PORT, serveBridge, spawnBoard } from "./bridge.ts";
import { HOST_NAME, newToken, revokeToken, scanTokens, storeTokenHash, tokenDir } from "./tokens.ts";

const USAGE =
	"Usage: bridge serve [--port P] | bridge token issue <host> --out FILE | bridge token revoke <host> | bridge token ls | bridge install <host> [--port P] | bridge check <host> [--port P]";

function usageError(message: string): Error {
	return new Error(`${message}\n\n${USAGE}`);
}

/** Port from the flag, else WAYNE_BRIDGE_PORT, else 18741; 0 picks a free port. */
function parsePort(raw: string | undefined): number {
	if (raw === undefined) {
		const env = process.env.WAYNE_BRIDGE_PORT;
		if (env === undefined || env === "") return DEFAULT_PORT;
		raw = env;
	}
	if (!/^\d+$/.test(raw) || Number(raw) > 65535) throw usageError(`port must be an integer 0-65535, got '${raw}'`);
	return Number(raw);
}

/** One optional --port; throws on any other word. */
function takePort(rest: string[]): string | undefined {
	let port: string | undefined;
	for (let i = 0; i < rest.length; i++) {
		if (rest[i] === "--port") {
			if (i + 1 >= rest.length) throw usageError("--port needs a value");
			port = rest[++i];
		} else {
			throw usageError(`No such option: ${rest[i]}`);
		}
	}
	return port;
}

/** A required host and an optional --port. */
function takeHostPort(rest: string[]): { host: string; port: string | undefined } {
	if (rest.length === 0 || rest[0]!.startsWith("--")) throw usageError("needs a host argument");
	return { host: rest[0]!, port: takePort(rest.slice(1)) };
}

/**
 * The token store `serve` requires: present, 0700, holding a valid hash. Every refusal names
 * the directory.
 */
function requireTokenStore(): void {
	const dir = tokenDir();
	let st: fs.Stats;
	try {
		st = fs.statSync(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT")
			throw new Error(`token store ${dir} does not exist; issue one with 'bridge token issue <host> --out FILE'`);
		throw e;
	}
	if ((st.mode & 0o077) !== 0) throw new Error(`token store ${dir} has mode ${(st.mode & 0o777).toString(8)}; it must be 0700`);
	const { hosts, loose } = scanTokens();
	if (hosts.length === 0) {
		const detail = loose.length > 0 ? ` (ignored: ${loose.map((l) => `${l.host} ${l.mode.toString(8)}`).join(", ")})` : "";
		throw new Error(`token store ${dir} holds no valid token hash${detail}`);
	}
}

async function serve(portArg: string | undefined): Promise<void> {
	const port = parsePort(portArg);
	requireTokenStore();
	const handle = await serveBridge({
		port,
		deps: {
			runner: spawnBoard,
			bots: () => new Set(listBots().flatMap((b) => (b instanceof BotConfigError ? [] : [b.slug]))),
			log: (line) => process.stdout.write(line.endsWith("\n") ? line : `${line}\n`),
		},
	});
	process.stdout.write(`bridge listening on 127.0.0.1:${handle.port}\n`);
	// SIGTERM/SIGINT: stop accepting, let requests in flight finish, then exit 0.
	const stop = (): void => {
		void handle.close().then(
			() => process.exit(0),
			(e) => {
				process.stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
				process.exit(1);
			},
		);
	};
	process.on("SIGTERM", stop);
	process.on("SIGINT", stop);
}

function tokenIssue(rest: string[]): void {
	if (rest.length === 0 || rest[0]!.startsWith("--")) throw usageError("token issue needs a host argument");
	const host = rest[0]!;
	if (!HOST_NAME.test(host)) throw usageError(`token issue host must match ${HOST_NAME}, got '${host}'`);
	let out: string | undefined;
	for (let i = 1; i < rest.length; i++) {
		if (rest[i] === "--out") {
			if (i + 1 >= rest.length) throw usageError("--out needs a value");
			out = rest[++i];
		} else {
			throw usageError(`No such option: ${rest[i]}`);
		}
	}
	if (out === undefined) throw usageError("token issue needs --out FILE");
	const token = newToken();
	fs.mkdirSync(path.dirname(out), { recursive: true, mode: 0o700 });
	try {
		fs.writeFileSync(out, token, { flag: "wx", mode: 0o600 });
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "EEXIST") throw new Error(`${out} exists; refusing to overwrite`);
		throw e;
	}
	const hashPath = storeTokenHash(host, token);
	process.stdout.write(`token written to ${out}\nhash written to ${hashPath}\n`);
}

function tokenRevoke(rest: string[]): void {
	if (rest.length !== 1) throw usageError("token revoke takes one host argument");
	const host = rest[0]!;
	if (!revokeToken(host)) throw new Error(`no token for ${host}`);
	process.stdout.write(`revoked ${host}\n`);
}

function tokenLs(rest: string[]): void {
	if (rest.length > 0) throw usageError("token ls takes no arguments");
	const dir = tokenDir();
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
		throw e;
	}
	const rows: Array<[string, number]> = [];
	for (const name of names) {
		if (!name.endsWith(".sha256")) continue;
		const host = name.slice(0, -".sha256".length);
		if (!HOST_NAME.test(host)) continue;
		const st = fs.statSync(path.join(dir, name));
		if (!st.isFile()) continue;
		rows.push([host, st.mode & 0o777]);
	}
	rows.sort((a, b) => a[0].localeCompare(b[0]));
	for (const [host, mode] of rows) process.stdout.write(`${host} ${mode.toString(8)}\n`);
}

interface SshResult {
	status: number | null;
	stdout: string;
	stderr: string;
}

/** One ssh call, no shell on this side; stdin carries any data. */
function ssh(argv: string[], stdin?: string): SshResult {
	const r = spawnSync("ssh", argv, { input: stdin, encoding: "utf8" });
	if (r.error) throw new Error(`ssh failed: ${r.error.message}`);
	return { status: r.status, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "remote-board.cjs");
const LAUNCHER = `#!/bin/sh\nexec node "$HOME/.local/share/wayne-bot/remote-board.cjs" "$@"\n`;

/** Push the client, its launcher, and a fresh token; store the hash only after the push. */
function install(host: string, portArg: string | undefined): void {
	const port = parsePort(portArg);
	if (!HOST_NAME.test(host)) throw usageError(`install host must match ${HOST_NAME}, got '${host}'`);
	const token = newToken();
	const steps: Array<{ what: string; script: string; data: string }> = [
		{
			what: "push client",
			script:
				"mkdir -p ~/.local/share/wayne-bot ~/.local/bin && cat > ~/.local/share/wayne-bot/remote-board.cjs.tmp && mv -f ~/.local/share/wayne-bot/remote-board.cjs.tmp ~/.local/share/wayne-bot/remote-board.cjs",
			data: fs.readFileSync(CLIENT, "utf8"),
		},
		{
			what: "push launcher",
			script:
				"mkdir -p ~/.local/bin && cat > ~/.local/bin/remote-board.tmp && mv -f ~/.local/bin/remote-board.tmp ~/.local/bin/remote-board && chmod 755 ~/.local/bin/remote-board",
			data: LAUNCHER,
		},
		{
			what: "push token",
			script:
				"umask 077 && mkdir -p ~/.config/wayne-bot && cat > ~/.config/wayne-bot/bridge-token.tmp && mv -f ~/.config/wayne-bot/bridge-token.tmp ~/.config/wayne-bot/bridge-token",
			data: token,
		},
	];
	for (const [i, step] of steps.entries()) {
		const r = ssh(["-o", "BatchMode=yes", host, step.script], step.data);
		if (r.status !== 0) {
			throw new Error(`install step ${i + 1} (${step.what}) on ${host} failed: ${r.stderr.trim() || `exit ${r.status}`}`);
		}
	}
	const hashPath = storeTokenHash(host, token);
	process.stdout.write(`remote client and token installed on ${host}\nhash written to ${hashPath}\n`);
	process.stdout.write(`systemctl --user enable --now wayne-bot-bridge.service\n`);
	process.stdout.write(`systemctl --user enable --now wayne-bot-remote-tunnel@${host}.service\n`);
	if (port !== DEFAULT_PORT) {
		process.stdout.write(
			`note: the tunnel unit and the remote client default to port ${DEFAULT_PORT}; edit wayne-bot-remote-tunnel@${host}.service and set WAYNE_BRIDGE_URL=http://127.0.0.1:${port} on ${host}\n`,
		);
	}
}

/** GET /healthz with a 2 s timeout; rejects with the reason on any failure. */
function healthz(port: number): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	const req = http.request({ host: "127.0.0.1", port, path: "/healthz", method: "GET", timeout: 2000 }, (res) => {
		res.resume();
		res.on("end", () => (res.statusCode === 200 ? resolve() : reject(new Error(`HTTP ${res.statusCode}`))));
	});
	req.on("timeout", () => req.destroy(new Error("timed out after 2s")));
	req.on("error", reject);
	req.end();
	return promise;
}

async function check(host: string, portArg: string | undefined): Promise<void> {
	const port = parsePort(portArg);
	if (!HOST_NAME.test(host)) throw usageError(`check host must match ${HOST_NAME}, got '${host}'`);
	try {
		await healthz(port);
	} catch (e) {
		throw new Error(`local bridge /healthz failed: ${e instanceof Error ? e.message : String(e)}`);
	}
	process.stdout.write("bridge ok\n");
	const r = ssh(["-o", "BatchMode=yes", host, "~/.local/bin/remote-board", "whoami"]);
	if (r.status !== 0) {
		throw new Error(`remote whoami failed on ${host}: ${r.stderr.trim() || `exit ${r.status}`}`);
	}
	process.stdout.write(`remote ok as ${r.stdout.trim()}\n`);
}

async function run(argv: string[]): Promise<void> {
	const [verb, ...rest] = argv;
	switch (verb) {
		case "serve":
			return await serve(takePort(rest));
		case "token": {
			const [sub, ...subRest] = rest;
			switch (sub) {
				case "issue":
					return tokenIssue(subRest);
				case "revoke":
					return tokenRevoke(subRest);
				case "ls":
					return tokenLs(subRest);
				default:
					throw usageError(`No such command '${String(sub)}'.`);
			}
		}
		case "install": {
			const { host, port } = takeHostPort(rest);
			return install(host, port);
		}
		case "check": {
			const { host, port } = takeHostPort(rest);
			return await check(host, port);
		}
		default:
			throw usageError(verb === undefined ? "no command given" : `No such command '${String(verb)}'.`);
	}
}

export async function main(argv: string[]): Promise<number> {
	try {
		await run(argv);
		return 0;
	} catch (e) {
		process.stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
		return 1;
	}
}
