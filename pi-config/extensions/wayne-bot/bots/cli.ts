/**
 * `bot`: the bot command line — create, list, enable and disable bot profiles (see ../bin/wb).
 *
 * Every command returns its stdout text. A usage or data error is an error: `Error: <message>` on stderr, exit 1.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import YAML from "yaml";
import { StateError, partitionHasData } from "../state/db.ts";
import { exportBot, importAll, resolveImportTargets, status as dbStatus } from "../state/legacy-import.ts";
import { readLive } from "../state/rows.ts";
import { InboxError, parseYaml } from "../inbox/cli/ledger.ts";
import { ownerAmong, storeForBot } from "../inbox/cli/store.ts";
import { syncColleagues } from "./colleagues.ts";
import { removeBot } from "./remove.ts";
import { BotConfigError, BotNotFound, botsRoot, createBot, editBot, expandHome, findBot, leaseIds, listBots, type BotProfile } from "./registry.ts";

type Opt = { help?: string; required?: boolean; flag?: boolean };
type Parsed = { args: string[]; opts: Record<string, string | undefined> };
interface Command {
	help: string;
	/** Positional names; a trailing `...` takes at least one, `...?` zero or more. */
	args?: string[];
	opts?: Record<string, Opt>;
	run: (p: Parsed) => string | Promise<string>;
}

function parse(name: string, cmd: Command, argv: string[]): Parsed {
	const specs = cmd.opts ?? {};
	const p: Parsed = { args: [], opts: {} };
	let rest = false;
	for (let i = 0; i < argv.length; i++) {
		const word = argv[i];
		if (rest || !word.startsWith("--") || word === "-") {
			p.args.push(word);
			continue;
		}
		if (word === "--") {
			rest = true;
			continue;
		}
		const eq = word.indexOf("=");
		const key = word.slice(2, eq < 0 ? undefined : eq);
		const spec = specs[key];
		if (!spec) throw new InboxError(`No such option: --${key} (wb ${name.startsWith("db ") ? name : `bot ${name}`} --help)`);
		if (spec.flag) {
			if (eq >= 0) throw new InboxError(`Option '--${key}' takes no argument.`);
			p.opts[key] = "true";
			continue;
		}
		const value = eq < 0 ? argv[++i] : word.slice(eq + 1);
		if (value === undefined) throw new InboxError(`Option '--${key}' requires an argument.`);
		p.opts[key] = value;
	}
	for (const [key, spec] of Object.entries(specs)) if (p.opts[key] === undefined && spec.required) throw new InboxError(`Missing option '--${key}'.`);
	const names = cmd.args ?? [];
	const last = names.at(-1);
	const optionalVariadic = last?.endsWith("...?") ?? false;
	const variadic = optionalVariadic || (last?.endsWith("...") ?? false);
	const min = optionalVariadic ? names.length - 1 : names.length;
	if (p.args.length < min || (!variadic && p.args.length > names.length))
		throw new InboxError(`${name} takes ${variadic ? `at least ${min}` : names.length} argument(s): ${names.join(" ") || "none"}, got ${p.args.length}`);
	return p;
}

function usage(name: string, cmd: Command): string {
	const args = (cmd.args ?? []).map((a) => (a.endsWith("...?") ? `[${a.slice(0, -4).toUpperCase()}...]` : a.toUpperCase())).join(" ");
	const opts = Object.entries(cmd.opts ?? {}).map(([k, o]) => `  --${k}${o.flag ? "" : " TEXT"}  ${[o.help, o.required && "required"].filter(Boolean).join("; ")}`);
	const prefix = name.startsWith("db ") ? `wb ${name}` : `wb bot ${name}`;
	return [`Usage: ${prefix}${args ? ` ${args}` : ""}${opts.length ? " [OPTIONS]" : ""}`, "", cmd.help, ...(opts.length ? ["", ...opts] : [])].join("\n");
}

function overview(): string {
	const cmds = Object.entries(COMMANDS).filter(([n]) => !n.startsWith("db "));
	return ["Usage: wb bot COMMAND [ARGS]... [OPTIONS]", "", "Commands:", ...cmds.map(([n, c]) => `  ${n.padEnd(14)} ${c.help.split(". ")[0]}`)].join("\n");
}

function dbOverview(): string {
	const cmds = Object.entries(COMMANDS).filter(([n]) => n.startsWith("db "));
	return ["Usage: wb db COMMAND [ARGS]... [OPTIONS]", "", "Commands:", ...cmds.map(([n, c]) => `  ${n.slice(3).padEnd(14)} ${c.help.split(". ")[0]}`)].join("\n");
}

function colleagueLines(): string[] {
	const { changed, errors } = syncColleagues();
	return [`colleagues: refreshed ${changed.length} bot(s)`, ...errors.map((e) => `warning: ${e}`)];
}

/** `bot new <slug>`: seed the profile; every file that was there already is kept byte-equal. */
function botNew(slug: string, name: string | undefined, inbox: string | undefined, role: string | undefined): string {
	const root = botsRoot();
	const home = path.join(root, slug);
	const dir = inbox === undefined ? path.join(home, "inbox") : expandHome(inbox);
	const targets = [
		path.join(home, "bot.yaml"),
		path.join(home, "SOUL.md"),
		path.join(home, "MEMORY.md"),
		path.join(home, "AGENTS.md"),
		path.join(dir, "rules.yaml"),
	];
	const existed = targets.map((f) => fs.existsSync(f));
	const bot = createBot(slug, { name, inbox, role }, root);
	return [
		`bot ${bot.slug} (${bot.name}) is ready; inbox ${bot.inbox}`,
		...targets.map((f, i) => `${existed[i] ? "kept" : "created"} ${f}`),
		...colleagueLines(),
	].join("\n");
}

/** `bot edit <slug>`: rewrite `name` / `role` in bot.yaml, then refresh every roster; one line per changed key. */
function botEdit(slug: string, opts: { name?: string; role?: string }): string {
	if (opts.name === undefined && opts.role === undefined) throw new InboxError("edit needs --name or --role");
	const before = findBot(slug);
	const after = editBot(slug, opts);
	const lines: string[] = [];
	if (after.name !== before.name) lines.push(`edited ${slug}: name ${before.name} -> ${after.name}`);
	if ((after.role ?? "") !== (before.role ?? "")) lines.push(`edited ${slug}: role ${before.role ?? "-"} -> ${after.role ?? "-"}`);
	return [...(lines.length ? lines : [`edited ${slug}: no change`]), ...colleagueLines()].join("\n");
}

/** Open ledger rows with an incident key: one per failing job while it stays broken. */
function incidents(bot: BotProfile): number {
	return readLive(storeForBot(bot)).filter((r) => (r.key ?? "").startsWith("incident:")).length;
}

/** `bot ls`: one line per bot; a broken profile is listed with its error. */
async function botLs(): Promise<string> {
	const profiles = listBots();
	if (!profiles.length) return `no bots under ${botsRoot()}; create one with 'wb bot new <slug>'`;
	let describe: (o: { pid: number; sessionId: string }) => string;
	let owners: Array<{ chatId: string; pid: number; sessionId: string }>;
	try {
		// Loaded lazily so the ledger-only verbs never need m365's node_modules.
		const lease = await import("pi-ext-m365/lease");
		describe = lease.describeOwner;
		owners = await lease.listOwners();
	} catch (e) {
		if (e instanceof InboxError || e instanceof BotConfigError || e instanceof BotNotFound) throw e;
		throw new InboxError(`wb bot ls needs the pi-ext-m365 dependency (its lease module lists hosts): ${e instanceof Error ? e.message : String(e)}`);
	}
	const held = (id: string) => {
		const o = owners.find((w) => w.chatId === id);
		return o ? describe(o) : "none";
	};
	const lines = ["slug  name  enabled  inbox  host  home  incidents"];
	for (const p of profiles) {
		if (p instanceof BotConfigError) {
			lines.push(p.message);
			continue;
		}
		const ids = leaseIds(p);
		lines.push([p.slug.padEnd(12), p.name.padEnd(16), p.enabled ? "enabled" : "disabled", p.inbox, `host ${held(ids.heartbeat)}`, `home ${held(ids.home)}`, `incidents ${incidents(p)}`].join("  "));
	}
	return lines.join("\n");
}

/**
 * The owner `ownerAmong` gives `dir` over `listed`, or undefined when that rule finds no single owner. The rule
 * signals that with a BotConfigError; any other error is a bug and propagates.
 */
function ownerOrNone(dir: string, listed: Array<BotProfile | BotConfigError>, root: string): string | undefined {
	try {
		return ownerAmong(dir, listed, root);
	} catch (e) {
		if (e instanceof BotConfigError) return undefined;
		throw e;
	}
}

/**
 * `bot enable|disable <slug>`: rewrite `enabled` only; the registry itself stays read-only. A shared inbox dir is
 * keyed by its owner's slug, so a flip that moves the owner (or leaves none) while the owner's partition holds data
 * would strand that data under the old slug: refused, with the way out. Only `bot migrate-inbox` re-keys a partition.
 */
function setEnabled(slug: string, enabled: boolean): string {
	const bot = findBot(slug);
	const root = botsRoot();
	const listed = listBots(root);
	const planned = listed.map((p) => (!(p instanceof BotConfigError) && p.slug === slug ? { ...p, enabled } : p));
	const sharing = listed.filter((p): p is BotProfile => !(p instanceof BotConfigError) && path.resolve(p.inbox) === path.resolve(bot.inbox));
	if (sharing.length > 1) {
		const was = ownerOrNone(bot.inbox, listed, root);
		const will = ownerOrNone(bot.inbox, planned, root);
		if (was !== undefined && was !== will && partitionHasData(root, was)) {
			const names = sharing.map((p) => p.slug).join(", ");
			throw new InboxError(
				`refuses to ${enabled ? "enable" : "disable"} ${slug}: inbox ${bot.inbox} is shared by ${names} and owned by ${was}, whose partition holds data; ` +
					`${will ? `the owner would move to ${will}` : "no bot would own it"}. Run 'bot migrate-inbox ${was}' to give ${was} its own inbox first.`,
			);
		}
	}
	const file = path.join(bot.home, "bot.yaml");
	const data = parseYaml(fs.readFileSync(file, "utf8"));
	if (typeof data !== "object" || data === null || Array.isArray(data)) throw new BotConfigError(file, "top level must be a mapping");
	(data as Record<string, unknown>).enabled = enabled;
	fs.writeFileSync(file, YAML.stringify(data));
	return [`${enabled ? "enabled" : "disabled"} ${slug}`, ...colleagueLines()].join("\n");
}

async function assertNoHeldLeases(root: string, slugs?: string[]): Promise<void> {
	const stores = resolveImportTargets(root, slugs);
	let describe: (o: { pid: number; sessionId: string; cwd: string; since: string }) => string;
	let owners: Array<{ chatId: string; pid: number; sessionId: string; cwd: string; since: string }>;
	try {
		// Loaded lazily so the ledger-only verbs never need m365's node_modules.
		const lease = await import("pi-ext-m365/lease");
		describe = lease.describeOwner;
		owners = await lease.listOwners();
	} catch (e) {
		if (e instanceof InboxError || e instanceof BotConfigError || e instanceof BotNotFound) throw e;
		throw new InboxError(`wb db import needs the pi-ext-m365 dependency (its lease module lists hosts): ${e instanceof Error ? e.message : String(e)}`);
	}
	const held: string[] = [];
	for (const store of stores) {
		const homeId = `wayne-inbox:${store.dir}`;
		const hostId = `wayne-inbox-schedule:${store.dir}`;
		for (const owner of owners) {
			if (owner.pid === process.pid) continue;
			if (owner.chatId === homeId || owner.chatId === hostId) held.push(`${store.slug}: lease ${owner.chatId} held by ${describe(owner)}`);
		}
	}
	if (held.length > 0) throw new InboxError(`refuses to import while another process holds a lease:\n${held.map((h) => `- ${h}`).join("\n")}`);
}

const COMMANDS: Record<string, Command> = {
	new: {
		help: "Create a bot profile: bot.yaml, SOUL.md, MEMORY.md and a seeded inbox dir. Never overwrites an existing file.",
		args: ["slug"],
		opts: {
			name: { help: "the bot's display name (default: the slug)" },
			inbox: { help: "absolute inbox state dir (default: <home>/inbox)" },
			role: { help: "short role description for the Colleague Bots roster" },
		},
		run: (p) => botNew(p.args[0], p.opts.name, p.opts.inbox, p.opts.role),
	},
	edit: {
		help: "Change a bot's display name or role in bot.yaml and refresh every bot's Colleague Bots roster. --role '' removes the role.",
		args: ["slug"],
		opts: {
			name: { help: "the bot's new display name" },
			role: { help: "the bot's new role; empty removes it" },
		},
		run: (p) => botEdit(p.args[0], p.opts),
	},
	ls: {
		help: "One line per bot: slug, name, enabled, inbox, host, home and open incidents. Broken profiles are listed with their error.",
		run: botLs,
	},
	enable: { help: "Turn a bot on; the heartbeat hosts it again on its next tick.", args: ["slug"], run: (p) => setEnabled(p.args[0], true) },
	disable: { help: "Turn a bot off; its host closes on the heartbeat's next tick.", args: ["slug"], run: (p) => setEnabled(p.args[0], false) },
	rm: {
		help: "Remove a disabled bot's profile dir. Refuses while it is enabled, holds a lease, has unarchived inbox rows, is the default bot, or owns a shared inbox. Without --yes prints what it would remove.",
		args: ["slug"],
		opts: {
			yes: { help: "remove the profile dir (default: print the plan)", flag: true },
		},
		run: (p) => removeBot(p.args[0], { yes: p.opts.yes === "true" }),
	},
	"db import": {
		help: "Import the board and bots' legacy files into wayne-bot.sqlite. --dry-run prints counts and writes nothing.",
		args: ["slug...?"],
		opts: {
			"dry-run": { help: "read sources and print counts without writing", flag: true },
		},
		run: async (p) => {
			const root = botsRoot();
			const dryRun = p.opts["dry-run"] === "true";
			const slugs = p.args.length > 0 ? p.args : undefined;
			if (!dryRun) await assertNoHeldLeases(root, slugs);
			return importAll(root, { dryRun, slugs });
		},
	},
	"db status": {
		help: "Print the schema version, board import status, and each bot's imported kinds, unfenced legacy files, and stray rules.yaml runtime keys.",
		run: () => dbStatus(botsRoot()),
	},
	"db export": {
		help: "Export a bot's partition into an empty directory in the previous build's formats.",
		args: ["slug", "dir"],
		run: (p) => exportBot(storeForBot(findBot(p.args[0])), path.resolve(p.args[1])),
	},
	"migrate-inbox": {
		help: "Move a bot's shared inbox onto its own dir, leaving m365 and host files in the old dir. --dry-run prints the plan. --rollback undoes the latest migration.",
		args: ["slug"],
		opts: {
			to: { help: "absolute target inbox dir (default: <home>/inbox)" },
			"dry-run": { help: "print the plan and change nothing", flag: true },
			rollback: { help: "move the latest migration back, from the current state", flag: true },
		},
		run: async (p) => {
			// Loaded lazily so the other verbs never need m365's node_modules.
			const { migrateInbox, rollbackInbox } = await import("./migrate-inbox.ts");
			if (p.opts.rollback === "true") {
				if (p.opts["dry-run"] === "true") throw new InboxError("--rollback ignores --dry-run; it either rolls back or refuses.");
				return rollbackInbox(p.args[0]);
			}
			return migrateInbox(p.args[0], { to: p.opts.to, dryRun: p.opts["dry-run"] === "true" });
		},
	},
};

/** Run one command line; the stdout text, or an error. */
export async function bot(argv: string[]): Promise<string> {
	if (argv[0] === "db" && (argv.length === 1 || argv[1] === "--help" || argv[1] === "-h")) return dbOverview();
	const two = argv.slice(0, 2).join(" ");
	const name = COMMANDS[two] ? two : argv[0];
	const cmd = name ? COMMANDS[name] : undefined;
	if (!cmd) {
		if (!name || name === "--help" || name === "-h") return overview();
		if (argv[0] === "db") throw new InboxError(`No such command '${two || "db"}'.\n\n${dbOverview()}`);
		throw new InboxError(`No such command '${two || name}'.\n\n${overview()}`);
	}
	const rest = argv.slice(name.split(" ").length);
	if (rest.includes("--help") || rest.includes("-h")) return usage(name, cmd);
	return cmd.run(parse(name, cmd, rest));
}

export async function main(argv: string[]): Promise<number> {
	try {
		const out = await bot(argv);
		if (out) process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
		return 0;
	} catch (e) {
		if (e instanceof InboxError || e instanceof BotConfigError || e instanceof BotNotFound || e instanceof StateError) {
			process.stderr.write(`Error: ${e.message}\n`);
			return 1;
		}
		throw e;
	}
}

