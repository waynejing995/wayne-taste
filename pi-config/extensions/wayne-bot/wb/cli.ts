import { spawnSync } from "node:child_process";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const BIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "bin");

const NOUNS: Array<[string, string]> = [
	["bot", "Manage bot profiles (new, edit, ls, enable, disable, rm, migrate-inbox)"],
	["db", "Import, inspect, or export wayne-bot.sqlite"],
	["board", "Manage the local task board (create, ls, show, update, comment, wait, auto)"],
	["inbox", "Ledger, facts, thens, hints, GitHub poll, and SharePoint teams-board"],
	["pr", "Watch, unwatch, list, or check merge readiness of PRs"],
	["agent", "Watch, close, list, or probe agent sessions"],
	["dispatch", "Launch and watch a delegated agent session from a brief"],
	["schedule", "Manage and run scheduled jobs"],
	["daemon", "Run or query wayne-botd, the bot scheduler daemon"],
];

function overview(): string {
	return [
		"Usage: wb [--bot <slug>] COMMAND [ARGS]... [OPTIONS]",
		"",
		"Commands:",
		...NOUNS.map(([n, d]) => `  ${n.padEnd(12)} ${d}`),
	].join("\n");
}

function parseLeadingBot(argv: string[]): { bot?: string; rest: string[] } {
	if (argv[0] === "--bot") {
		if (argv.length < 2 || !argv[1]) throw new Error("Option '--bot' requires an argument.");
		return { bot: argv[1], rest: argv.slice(2) };
	}
	if (argv[0]?.startsWith("--bot=")) {
		const bot = argv[0].slice("--bot=".length);
		if (!bot) throw new Error("Option '--bot' requires an argument.");
		return { bot, rest: argv.slice(1) };
	}
	return { rest: argv };
}

/**
 * Map a legacy entrypoint's argv to the `wb` grammar.
 * Removal trigger: delete once Tern defaults to `wb` and all live `rules.yaml` jobs and docs use `wb`.
 */
export function legacyArgv(argv0: string, argv: string[]): string[] {
	switch (argv0) {
		case "inbox": {
			let botPrefix: string[] = [];
			let rest = argv;
			if (argv[0] === "--bot" && argv.length >= 2) {
				botPrefix = ["--bot", argv[1]];
				rest = argv.slice(2);
			} else if (argv[0]?.startsWith("--bot=")) {
				botPrefix = [argv[0]];
				rest = argv.slice(1);
			}
			const first = rest[0];
			if (first === "pr" || first === "agent" || first === "dispatch" || first === "schedule") {
				return [...botPrefix, ...rest];
			}
			if (first === "board") {
				const [, verb, ...tail] = rest;
				if (verb === undefined) return [...botPrefix, "inbox", "teams-board"];
				return [...botPrefix, "inbox", "teams-board", verb === "list" ? "ls" : verb, ...tail];
			}
			return [...botPrefix, "inbox", ...rest];
		}
		case "board": {
			if (argv[0] === "list") return ["board", "ls", ...argv.slice(1)];
			return ["board", ...argv];
		}
		case "bot": {
			if (argv[0] === "db") return ["db", ...argv.slice(1)];
			return ["bot", ...argv];
		}
		case "dispatch":
			return ["dispatch", ...argv];
		case "watch-prs.sh":
			return ["inbox", "github", "poll", ...argv];
		default:
			return argv;
	}
}

export async function main(argv: string[], argv0 = "wb"): Promise<number> {
	const mapped = legacyArgv(argv0, argv);
	let bot: string | undefined;
	let rest: string[];
	try {
		({ bot, rest } = parseLeadingBot(mapped));
	} catch (e) {
		process.stderr.write(`Error: ${e instanceof Error ? e.message : String(e)}\n`);
		return 1;
	}

	const [noun, ...tail] = rest;
	if (noun === undefined || noun === "--help" || noun === "-h") {
		process.stdout.write(`${overview()}\n`);
		return 0;
	}

	// Dynamic imports per noun keep `wb board` from loading `inbox/cli` or `bots/cli` (and their m365/github dependencies).
	switch (noun) {
		case "daemon": {
			const { main: daemonMain } = await import("../daemon/cli.ts");
			return daemonMain(tail);
		}
		case "bot": {
			const { main: botsMain } = await import("../bots/cli.ts");
			return botsMain(tail);
		}
		case "db": {
			const { main: botsMain } = await import("../bots/cli.ts");
			return botsMain(["db", ...tail]);
		}
		case "board": {
			const { main: boardMain } = await import("../board/cli.ts");
			return boardMain(tail, bot !== undefined ? { bot } : undefined);
		}
		case "inbox": {
			const first = tail[0];
			if (first === "pr" || first === "agent" || first === "dispatch" || first === "schedule") {
				process.stderr.write(`Error: moved: use 'wb ${first} ...'\n`);
				return 1;
			}
			if (first === "board") {
				process.stderr.write("Error: moved: use 'wb inbox teams-board ...'\n");
				return 1;
			}
			let inboxRest = tail;
			if (first === "teams-board") {
				const [, verb, ...more] = tail;
				inboxRest = verb === undefined ? ["board"] : ["board", verb === "ls" ? "list" : verb, ...more];
			}
			const inboxArgv = bot !== undefined ? ["--bot", bot, ...inboxRest] : inboxRest;
			const { main: inboxMain } = await import("../inbox/cli/main.ts");
			return inboxMain(inboxArgv);
		}
		case "pr": {
			if (tail[0] === "ready") {
				const r = spawnSync(path.join(BIN_DIR, "pr-ready.sh"), tail.slice(1), { stdio: "inherit" });
				if (r.error) throw r.error;
				return r.status ?? 1;
			}
			const inboxArgv = bot !== undefined ? ["--bot", bot, "pr", ...tail] : ["pr", ...tail];
			const { main: inboxMain } = await import("../inbox/cli/main.ts");
			return inboxMain(inboxArgv);
		}
		case "agent":
		case "dispatch":
		case "schedule": {
			const inboxArgv = bot !== undefined ? ["--bot", bot, noun, ...tail] : [noun, ...tail];
			const { main: inboxMain } = await import("../inbox/cli/main.ts");
			return inboxMain(inboxArgv);
		}
		default: {
			process.stderr.write(`Error: No such command '${noun}'\n\n${overview()}\n`);
			return 1;
		}
	}
}
