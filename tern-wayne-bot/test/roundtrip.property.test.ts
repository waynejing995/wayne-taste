// U17 — property round-trip of jump URLs and terminal quoting (model only, via luau-web),
// plus U12 — property round-trip of comment bodies: generated bodies (leading `--`, quotes,
// `$()`, backticks, newlines, CJK, emoji, `@devkit`) go through model.commentArgv
// (via luau-web), the real bin/board in a temp board, and read back byte-exact through
// lib/snapshot.mjs::buildSnapshot. Whitespace-only bodies are rejected by the CLI and
// covered by their own case below.
import { test, expect, afterAll } from "bun:test";
import * as fc from "fast-check";
import { LuauState } from "luau-web";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";

const root = path.join(import.meta.dir, "..");
const modelBody = readFileSync(path.join(root, "lib", "model.luau"), "utf8").replace(/^export type /gm, "type ");
const snapshotMjs = path.join(root, "lib", "snapshot.mjs");
const siblingBoardBin = path.resolve(root, "..", "pi-config/extensions/wayne-bot/bin/board");
const boardBin =
	process.env.WAYNE_BOARD_BIN ??
	(process.env.WAYNE_SKILLS_DIR
		? path.join(process.env.WAYNE_SKILLS_DIR, "pi-config/extensions/wayne-bot/bin/board")
		: existsSync(siblingBoardBin)
			? siblingBoardBin
			: path.join(os.homedir(), "wayne-skills/pi-config/extensions/wayne-bot/bin/board"));

// A Node ≥ 22.13: `$WAYNE_TWB_NODE`, else the newest nvm node that qualifies.
function nodeAtLeast(p: string, major: number, minor: number): boolean {
	try {
		const v = execFileSync(p, ["--version"], { encoding: "utf8" }).trim();
		const m = /^v?(\d+)\.(\d+)/.exec(v);
		if (!m) return false;
		const ma = Number(m[1]);
		const mi = Number(m[2]);
		return ma > major || (ma === major && mi >= minor);
	} catch {
		return false;
	}
}

function resolveNodeBin(): string {
	const candidates: (string | undefined)[] = [process.env.WAYNE_TWB_NODE, path.join(os.homedir(), ".nvm/versions/node/v22.22.1/bin/node")];
	try {
		const dir = path.join(os.homedir(), ".nvm/versions/node");
		const versions = readdirSync(dir)
			.filter((v) => v.startsWith("v"))
			.sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
		for (const v of versions) candidates.push(path.join(dir, v, "bin", "node"));
	} catch {
		// no nvm dir
	}
	for (const c of candidates) {
		if (c && fs.existsSync(c) && nodeAtLeast(c, 22, 13)) return c;
	}
	throw new Error("no Node >= 22.13 found (set WAYNE_TWB_NODE)");
}

const nodeBin = resolveNodeBin();
const nodeDir = path.dirname(nodeBin);

// Escape `s` for a Lua double-quoted literal.
function luaStr(s: string): string {
	let out = "";
	for (const ch of s) {
		const code = ch.codePointAt(0)!;
		if (ch === '"') out += '\\"';
		else if (ch === "\\") out += "\\\\";
		else if (ch === "\n") out += "\\n";
		else if (ch === "\r") out += "\\r";
		else if (ch === "\t") out += "\\t";
		else if (code < 0x20 || code === 0x7f) out += "\\" + code.toString().padStart(3, "0");
		else out += ch;
	}
	return '"' + out + '"';
}

const state = await LuauState.createAsync();

async function commentArgvViaLuau(id: number, body: string): Promise<string[]> {
	const script = `
local model = (function()
${modelBody}
end)()
local argv = model.commentArgv(${luaStr(boardBin)}, ${id}, ${luaStr(body)})
return table.unpack(argv)
`;
	const f = state.loadstring(script);
	if (typeof f !== "function") throw new Error(`COMPILE: ${f}`);
	return (await (f as (...args: unknown[]) => unknown)()) as string[];
}

// A temp board with one card, written only inside `tmp`.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "twb-roundtrip-"));
const botsDir = path.join(tmp, "bots");
const peersDir = path.join(tmp, "peers");
fs.mkdirSync(botsDir, { recursive: true });
fs.mkdirSync(peersDir, { recursive: true });

const env: Record<string, string> = {
	...process.env,
	PATH: `${nodeDir}:${process.env.PATH ?? ""}`,
	WAYNE_BOTS_DIR: botsDir,
	WAYNE_BOT_PEERS_DIR: peersDir,
};
delete env.WAYNE_BOT;

const created = Bun.spawnSync([boardBin, "create", "roundtrip card"], { env });
if (created.exitCode !== 0) throw new Error("seed failed: " + created.stderr.toString());
const cardId = Number(/^created #(\d+)/.exec(created.stdout.toString())![1]);

afterAll(() => fs.rmSync(tmp, { recursive: true, force: true }));

// The read-back helper, run by the Node ≥ 22.13 (bun has no node:sqlite).
const helperPath = path.join(tmp, "readback.mjs");
fs.writeFileSync(
	helperPath,
	`import { buildSnapshot } from ${JSON.stringify(snapshotMjs)};
const snap = buildSnapshot({ botsDir: process.argv[2], peersDir: process.argv[3] });
const card = snap.cards.find((c) => c.id === ${cardId});
const comments = card ? card.timeline.filter((e) => e.type === "comment") : [];
const last = comments.length > 0 ? comments[comments.length - 1] : null;
process.stdout.write(last ? last.text : "");
`,
);

function readBackLastComment(): string {
	const proc = Bun.spawnSync([nodeBin, "--no-warnings", helperPath, botsDir, peersDir], { env });
	if (proc.exitCode !== 0) throw new Error("read-back failed: " + proc.stderr.toString());
	return proc.stdout.toString();
}

const pieces = fc.oneof(
	fc.constant("--"),
	fc.constant("--status done"),
	fc.constant("--check"),
	fc.constant('"double"'),
	fc.constant("'single'"),
	fc.constant("$()"),
	fc.constant("`tick`"),
	fc.constant("@devkit"),
	fc.constant("中文 你好"),
	fc.constant("🎉✨"),
	fc.constant("word"),
	fc.constant("\n"),
	fc.constant("  "),
	fc.constant("a=b"),
);
const bodyArb = fc
	.array(pieces, { minLength: 1, maxLength: 6 })
	.map((ps) => ps.join(" "))
	.filter((b) => b.trim().length > 0);

test("generated comment bodies round-trip byte-exact through bin/board and the reader", async () => {
	await fc.assert(
		fc.asyncProperty(bodyArb, async (body) => {
			const argv = await commentArgvViaLuau(cardId, body);
			const proc = Bun.spawnSync(argv, { env });
			if (proc.exitCode !== 0) {
				throw new Error(
					`board comment failed (exit ${proc.exitCode}): ${proc.stderr.toString()} body=${JSON.stringify(body)}`,
				);
			}
			expect(readBackLastComment()).toBe(body);
		}),
		{ numRuns: 40 },
	);
}, 120_000);

// Jump URLs: a generated agent survives jumpUrl → parseJumpUrl unchanged, and every
// terminal command jumpPlan returns quotes the host and the pane only inside single quotes.
const jumpField = fc.oneof(
	fc.constant("main:1.0"),
	fc.constant("pane with space"),
	fc.constant("a&b=c?d"),
	fc.constant("100%"),
	fc.constant("$(rm -rf x)"),
	fc.constant("`tick`"),
	fc.constant("it's"),
	fc.constant("中文 名称"),
	fc.constant("semi;colon"),
	fc.string({ maxLength: 12 }),
	// Quote-bearing values, always exercised: the tokenizer below must see the
	// shellQuote escaping (`'` becomes `''\'''`) that a plain `fc.string` rarely hits.
	fc.constantFrom("'", "a'b", "''", "x y", "$(id)"),
);
const agentArb = fc.record({
	pane: fc.option(jumpField, { nil: null }),
	host: jumpField,
	mux: fc.constantFrom("tmux", "tern", "none"),
	name: jumpField,
});

async function jumpViaLuau(a: { pane: string | null; host: string; mux: string; name: string }): Promise<unknown[]> {
	const paneLua = a.pane === null ? "nil" : luaStr(a.pane);
	const script = `
local model = (function()
${modelBody}
end)()
local url = model.jumpUrl({ pane = ${paneLua}, host = ${luaStr(a.host)}, mux = ${luaStr(a.mux)}, name = ${luaStr(a.name)} })
local p = model.parseJumpUrl(url)
local out = {}
out[1] = p ~= nil and p.host or "<nil>"
out[2] = p ~= nil and p.mux or "<nil>"
out[3] = p ~= nil and p.name or "<nil>"
out[4] = p ~= nil and (p.pane or "<nil>") or "<nil>"
local plan = model.jumpPlan({ pane = ${paneLua}, host = ${luaStr(a.host)}, mux = ${luaStr(a.mux)}, name = ${luaStr(a.name)} }, {
	{ id = 1, name = "box", address = nil, state = "connected", current = true, panes = {} },
}, nil)
out[5] = plan.kind
out[6] = plan.kind == "terminal" and plan.command or "<none>"
return table.unpack(out)
`;
	const f = state.loadstring(script);
	if (typeof f !== "function") throw new Error(`COMPILE: ${f}`);
	return (await (f as (...args: unknown[]) => unknown)()) as unknown[];
}

test("a jump URL round-trips its host, mux, name and pane string exactly", async () => {
	await fc.assert(
		fc.asyncProperty(agentArb, async (a) => {
			const [host, mux, name, pane] = await jumpViaLuau(a);
			expect(host).toBe(a.host);
			expect(mux).toBe(a.mux);
			expect(name).toBe(a.name);
			// parseJumpUrl normalizes an empty pane param to nil.
			expect(pane).toBe(a.pane === "" ? "<nil>" : (a.pane ?? "<nil>"));
		}),
		{ numRuns: 60 },
	);
}, 120_000);

// Fake `ssh` and `tmux` executables to test 1-layer (local) and 2-layer (remote ssh) shell
// execution. The fake ssh drops `-t`, honours `--` (so a host is never read as an ssh
// option) and refuses any host argument starting with `-`.
const fakeBinDir = path.join(tmp, "fake-bin");
const workDir = path.join(tmp, "work");
fs.mkdirSync(fakeBinDir, { recursive: true });
fs.mkdirSync(workDir, { recursive: true });

const tmuxArgsFile = path.join(tmp, "tmux-args.bin");
const sshHostFile = path.join(tmp, "ssh-host.bin");

const fakeSshPath = path.join(fakeBinDir, "ssh");
fs.writeFileSync(
	fakeSshPath,
	`#!/bin/sh
IFS=' '
if [ "\${1-}" = "-t" ]; then
  shift
fi
if [ "\${1-}" = "--" ]; then
  shift
fi
if [ "$#" -lt 1 ]; then
  exit 2
fi
case "$1" in
  -*) exit 3 ;;
esac
printf '%s' "$1" > "$TWB_SSH_HOST_FILE"
shift
if [ "$#" -gt 0 ]; then
  exec sh -c "$*"
fi
`,
	{ mode: 0o755 },
);

const fakeTmuxPath = path.join(fakeBinDir, "tmux");
fs.writeFileSync(
	fakeTmuxPath,
	`#!/bin/sh
printf '%s\\0' "$@" >> "$TWB_TMUX_ARGS_FILE"
`,
	{ mode: 0o755 },
);

const shellEnv: Record<string, string> = {
	...process.env,
	PATH: `${fakeBinDir}:${process.env.PATH ?? ""}`,
	TWB_TMUX_ARGS_FILE: tmuxArgsFile,
	TWB_SSH_HOST_FILE: sshHostFile,
};

function readTmuxArgv(): string[] {
	if (!fs.existsSync(tmuxArgsFile)) return [];
	const raw = fs.readFileSync(tmuxArgsFile, "utf8");
	if (raw.length === 0) return [];
	const parts = raw.split("\0");
	if (parts[parts.length - 1] === "") parts.pop();
	return parts;
}

const tmuxPaneArb = fc.oneof(
	fc.constantFrom("my session:1.0", "a'b", "$(touch PWN)", "x; touch PWN", "`id`"),
	fc
		.array(
			fc.constantFrom(
				" ",
				"'",
				'"',
				";",
				"$(",
				")",
				"$()",
				"`",
				"x",
				"1",
				"中文",
				"🎉",
				":",
				".",
				"\\",
			),
			{ minLength: 1, maxLength: 6 },
		)
		.map((xs) => xs.join("")),
	fc.string({ unit: "grapheme", maxLength: 14 }).filter((s) => !/[\0\r\n]/.test(s)),
);

// A generated host must stay remote: empty hosts and `-`-leading hosts are refused by
// jumpPlan, and anything baring (strip a leading `user@` and a trailing `:port`, as the
// model's bareAddress does) to `box` (the connected fixture host) or `local` would focus
// instead of opening a terminal.
const remoteHostArb = fc
	.oneof(
		fc.constantFrom("example-host", "gpu-box", "host with space", "h'z", 'h"z', "$(id)", "a;b", "主机"),
		fc.string({ unit: "grapheme", maxLength: 12 }),
	)
	.filter(
		(s) =>
			!/\0\r\n/.test(s) &&
			s !== "" &&
			!s.startsWith("-") &&
			s !== "local" &&
			!["box", "local"].includes(s.replace(/^[^@]*@/, "").replace(/:[0-9]+$/, "")),
	);

const tmuxTargetArb = fc.record({
	host: fc.oneof(fc.constant("local"), remoteHostArb),
	pane: tmuxPaneArb,
});

function runJumpCommand(cmd: string): void {
	fs.rmSync(tmuxArgsFile, { force: true });
	fs.rmSync(sshHostFile, { force: true });
	for (const entry of fs.readdirSync(workDir)) {
		fs.rmSync(path.join(workDir, entry), { recursive: true, force: true });
	}
	const proc = Bun.spawnSync(["sh", "-c", cmd], { env: shellEnv, cwd: workDir });
	if (proc.exitCode !== 0) {
		throw new Error(`command failed (exit ${proc.exitCode}): cmd=${JSON.stringify(cmd)} stderr=${proc.stderr.toString()}`);
	}
}

test("tmux terminal commands execute safely across local (1-layer) and remote ssh (2-layer) shells", async () => {
	let localCount = 0;
	let remoteCount = 0;
	await fc.assert(
		fc.asyncProperty(tmuxTargetArb, async ({ host, pane }) => {
			const [, , , , kind, command] = await jumpViaLuau({
				pane,
				host,
				mux: "tmux",
				name: "agent",
			});
			expect(kind).toBe("terminal");
			const cmd = command as string;
			runJumpCommand(cmd);

			expect(readTmuxArgv()).toEqual(["attach", "-t", pane]);
			expect(fs.readdirSync(workDir)).toEqual([]);
			if (host === "local") {
				localCount += 1;
				expect(cmd.startsWith("tmux attach -t '")).toBe(true);
				expect(fs.existsSync(sshHostFile)).toBe(false);
			} else {
				remoteCount += 1;
				expect(cmd.startsWith("ssh -t -- '")).toBe(true);
				expect(fs.readFileSync(sshHostFile, "utf8")).toBe(host);
			}
		}),
		{
			numRuns: 60,
			examples: [
				[{ host: "example-host", pane: "my session:1.0" }],
				[{ host: "example-host", pane: "a'b" }],
				[{ host: "example-host", pane: "$(touch PWN)" }],
				[{ host: "example-host", pane: "x; touch PWN" }],
				[{ host: "example-host", pane: "`id`" }],
				[{ host: "local", pane: "my session:1.0" }],
				[{ host: "local", pane: "x; touch PWN" }],
			],
		},
	);
	expect(localCount).toBeGreaterThan(0);
	expect(remoteCount).toBeGreaterThan(0);
}, 120_000);

test("tmux terminal commands block shell injection in pane names (explicit pwned files)", async () => {
	const pwn1 = path.join(tmp, "pwned");
	const pwn2 = path.join(tmp, "pwned2");
	fs.rmSync(pwn1, { force: true });
	fs.rmSync(pwn2, { force: true });

	const payloads = [`x; touch ${pwn1}`, `$(touch ${pwn2})`];
	for (const host of ["example-host", "local"]) {
		for (const pane of payloads) {
			const [, , , , kind, command] = await jumpViaLuau({
				pane,
				host,
				mux: "tmux",
				name: "agent",
			});
			expect(kind).toBe("terminal");
			runJumpCommand(command as string);
			expect(readTmuxArgv()).toEqual(["attach", "-t", pane]);
		}
	}
	expect(fs.existsSync(pwn1)).toBe(false);
	expect(fs.existsSync(pwn2)).toBe(false);
}, 120_000);

test("non-tmux remote ssh command passes host intact without invoking tmux", async () => {
	await fc.assert(
		fc.asyncProperty(remoteHostArb, fc.constantFrom("tern", "none"), async (host, mux) => {
			const [, , , , kind, command] = await jumpViaLuau({
				pane: null,
				host,
				mux,
				name: "agent",
			});
			expect(kind).toBe("terminal");
			expect((command as string).startsWith("ssh -t -- '")).toBe(true);
			runJumpCommand(command as string);
			expect(fs.readFileSync(sshHostFile, "utf8")).toBe(host);
			expect(fs.existsSync(tmuxArgsFile)).toBe(false);
		}),
		{ numRuns: 30 },
	);
}, 120_000);

test("the fake ssh honours -- and refuses a host argument that looks like an option", () => {
	fs.rmSync(sshHostFile, { force: true });
	const proc = Bun.spawnSync([fakeSshPath, "-t", "--", "-oProxyCommand=evil", "true"], { env: shellEnv });
	expect(proc.exitCode).not.toBe(0);
	expect(fs.existsSync(sshHostFile)).toBe(false);
});

test("an option-shaped or empty jump host is refused before any terminal command", async () => {
	for (const host of ["-oProxyCommand=evil", "-x", ""]) {
		const [, , , , kind, command] = await jumpViaLuau({ pane: "s:1.0", host, mux: "tmux", name: "agent" });
		expect(kind).toBe("toast");
		expect(command).toBe("<none>");
	}
});

test("a whitespace-only body is rejected by the CLI", async () => {
	const argv = await commentArgvViaLuau(cardId, "   ");
	const proc = Bun.spawnSync(argv, { env });
	expect(proc.exitCode).toBe(1);
	expect(proc.stderr.toString()).toContain("comment body is empty");
});