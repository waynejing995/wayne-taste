/**
 * `/bot` slash command: `/bot`, `/bot ls`, `/bot run <job>`.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { statusCard } from "../inbox/card.ts";
import { makeDue, readJobs, widgetLines } from "../inbox/cli/jobs.ts";
import { readLive } from "../inbox/cli/db.ts";
import type { Row } from "../inbox/cli/ledger.ts";
import { openStore } from "../inbox/cli/store.ts";
import { openThenLines } from "../inbox/cli/thens.ts";
import { bot as botCli } from "./cli.ts";
import type { Heartbeat } from "./heartbeat.ts";
import { BotConfigError, defaultBotSlug, findBot, leaseIds, listBots, type BotProfile } from "./registry.ts";

export interface HomeCommandSeam {
	homeBot?(): BotProfile | undefined;
	homeOwner?(): string | undefined;
	homeError?(): string | undefined;
	syncHome?(ctx: ExtensionContext): unknown;
}

const SUBCOMMANDS = ["ls", "run"];

/** Each hosted bot's home session from the live lease table: its session id, `none`, or the listing error. */
async function homeSessions(bots: BotProfile[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (bots.length === 0) return out;
	try {
		const { listOwners } = await import("pi-ext-m365/lease");
		const owners = await listOwners();
		for (const bot of bots) {
			const id = leaseIds(bot).home;
			const owner = owners.find((o) => o.chatId === id);
			out.set(bot.slug, owner ? owner.sessionId : "none");
		}
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		for (const bot of bots) out.set(bot.slug, `unknown (${why})`);
	}
	return out;
}

function formatBotStatus(heartbeat: Heartbeat, home: HomeCommandSeam | undefined, sessions: Map<string, string>): { head: string; openRows: Row[] } {
	const hosted = heartbeat.hostedDetails();
	const diag = heartbeat.diagnostics();
	const lines: string[] = [];

	const currentHome = home?.homeBot?.();
	const homeOwner = home?.homeOwner?.();
	const homeErr = home?.homeError?.();
	if (currentHome) lines.push(`Home bot: ${currentHome.slug} (${currentHome.inbox})`);
	else if (homeOwner) lines.push(`Home bot: none (held by ${homeOwner})`);
	else lines.push("Home bot: none");

	lines.push(diag.gap ? `Last gap: ${diag.gap.kind} ${diag.gap.seconds}s at ${diag.gap.at.toISOString()}` : "Last gap: none");
	const shownHomeErr = homeErr ?? diag.homeError;
	if (shownHomeErr) lines.push(`⚠ home: ${shownHomeErr}`);

	if (hosted.length === 0) {
		lines.push("Hosted bots: none");
	} else {
		lines.push(`Hosted bots (${hosted.length}):`);
		for (const { bot, host, since } of hosted) {
			const store = host.store ?? openStore(bot.inbox);
			const jobs = readJobs(store);
			const jobLines = widgetLines(store, jobs);
			const open = readLive(store);
			const incidents = open.filter((r) => (r.key ?? "").startsWith("incident:"));
			const waitingTurns = jobs.filter((j) => j.turn_fire);
			const err = diag.hostErrors.get(bot.slug) ?? host.error?.();
			lines.push(`- ${bot.slug} (pid ${process.pid}, since ${since}, home ${sessions.get(bot.slug) ?? "none"}, ${incidents.length} open incidents)${err ? ` ⚠ ${err}` : ""}`);
			for (const jl of jobLines) lines.push(`  job: ${jl}`);
			for (const inc of incidents) {
				const jobName = inc.key.slice("incident:".length);
				const streak = jobs.find((j) => j.name === jobName)?.streak;
				lines.push(`  incident: ${jobName}${streak ? ` streak ${streak}` : ""} since ${inc.first_seen}${inc.note ? ` — ${inc.note}` : ""}`);
			}
			for (const wf of waitingTurns) {
				lines.push(`  turn_fire: ${wf.name} ${wf.turn_fire!.state} fire=${wf.turn_fire!.fire} attempts=${wf.turn_fire!.attempts}`);
			}
			for (const tl of openThenLines(store)) lines.push(`  ${tl}`);
			const agentDesc = host.describeAgents?.();
			if (agentDesc) lines.push(`  ${agentDesc.replace(/\n/g, "\n  ")}`);
		}
	}

	if (diag.owners.size > 0) {
		lines.push("Other hosts:");
		for (const [slug, owner] of diag.owners) lines.push(`- ${slug}: ${owner}`);
	}

	// Surface broken profiles (from live registry scan as well as heartbeat diagnostics).
	const broken = listBots().filter((b): b is BotConfigError => b instanceof BotConfigError);
	if (broken.length > 0) {
		lines.push("Broken profiles:");
		for (const b of broken) lines.push(`- ${b.message}`);
	}

	let defaultOpen: Row[] = [];
	try {
		const target = currentHome ?? findBot(defaultBotSlug());
		defaultOpen = readLive(openStore(target.inbox)).filter((r) => r.state === "open" || r.state === "claimed");
		if (currentHome) findBot(defaultBotSlug());
	} catch (e) {
		lines.push(`Default bot (${defaultBotSlug()}): ${e instanceof Error ? e.message : String(e)}`);
	}

	return { head: lines.join("\n"), openRows: defaultOpen };
}

export function registerBotCommand(pi: ExtensionAPI, heartbeat: Heartbeat, home?: HomeCommandSeam): void {
	pi.registerCommand("bot", {
		description: "Bots: /bot (status), /bot ls (all profiles), /bot run <job> (run job now)",
		getArgumentCompletions: (prefix: string) => {
			if (prefix.startsWith("run ")) {
				const jobPrefix = prefix.slice(4);
				try {
					const bot = home?.homeBot?.() ?? findBot(defaultBotSlug());
					const jobs = readJobs(openStore(bot.inbox))
						.filter((j) => j.name.startsWith(jobPrefix))
						.map((j) => ({ value: `run ${j.name}`, label: `run ${j.name}` }));
					return jobs.length > 0 ? jobs : null;
				} catch {
					return null;
				}
			}
			const items = SUBCOMMANDS.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return items.length > 0 ? items : null;
		},
		handler: async (args, ctx) => {
			const trimmed = args.trim();
			const here = ctx as unknown as ExtensionContext;
			try {
				if (home?.syncHome) await home.syncHome(here);
				if (!trimmed || trimmed === "status") {
					const sessions = await homeSessions(heartbeat.hostedDetails().map((d) => d.bot));
					const { head, openRows } = formatBotStatus(heartbeat, home, sessions);
					pi.sendMessage({ customType: "inbox-status", content: statusCard(head, openRows), display: true, details: {} }, { triggerTurn: false });
					return;
				}
				if (trimmed === "ls") {
					const out = await botCli(["ls"]);
					pi.sendMessage({ customType: "inbox-status", content: out, display: true, details: {} }, { triggerTurn: false });
					return;
				}
				if (trimmed === "run" || trimmed.startsWith("run ")) {
					const jobName = trimmed.slice(3).trim();
					if (!jobName) {
						ctx.ui.notify("Usage: /bot run <job>", "error");
						return;
					}
					const target = home?.homeBot?.() ?? findBot(defaultBotSlug());
					const store = openStore(target.inbox);
					makeDue(store, jobName);
					heartbeat.tick("command");
					ctx.ui.notify(`Triggered ${jobName} on ${target.slug}.`, "info");
					return;
				}
				ctx.ui.notify(`Unknown: /bot ${trimmed}. Use /bot, /bot ls, or /bot run <job>.`, "error");
			} catch (e) {
				ctx.ui.notify(`Bot: ${e instanceof Error ? e.message : String(e)}`, "error");
			}
		},
	});
}
