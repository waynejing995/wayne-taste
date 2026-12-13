/**
 * `/bot` slash command: `/bot`, `/bot ls`, `/bot run <job>`. The daemon's state comes from the control socket;
 * this process only reads the bots' ledgers and the home lease table.
 */
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listOwners } from "pi-ext-m365/lease";
import { statusCard } from "../inbox/card.ts";
import { makeDue, readJobs, widgetLines } from "../inbox/cli/jobs.ts";
import { readLive } from "../state/rows.ts";
import type { Row } from "../inbox/cli/ledger.ts";
import { storeForBot } from "../inbox/cli/store.ts";
import { openThenLines } from "../inbox/cli/thens.ts";
import { bot as botCli } from "./cli.ts";
import { callDaemon, type BotStatus, type DaemonStatus } from "../daemon/control.ts";
import { BotConfigError, botsRoot, defaultBotSlug, findBot, leaseIds, listBots, type BotProfile } from "./registry.ts";

export interface HomeCommandSeam {
	homeBot?(): BotProfile | undefined;
	homeOwner?(): string | undefined;
	homeError?(): string | undefined;
	syncHome?(ctx: ExtensionContext): unknown;
	refresh?(ctx: ExtensionContext): unknown;
	refreshDaemonMark?(): unknown;
}

const SUBCOMMANDS = ["ls", "run"];

/** The daemon's status reply, `undefined` when it is not running, or the error that made the call fail. */
type DaemonView = { status: DaemonStatus } | { offline: true } | { error: string };

async function daemonView(): Promise<DaemonView> {
	try {
		const reply = await callDaemon(botsRoot(), { cmd: "status" });
		if ("offline" in reply) return reply;
		if (!reply.ok) return { error: reply.error };
		return { status: reply as DaemonStatus & { ok: true } };
	} catch (e) {
		return { error: e instanceof Error ? e.message : String(e) };
	}
}

/** Each enabled bot's home session from the live lease table: its session id, `none`, or the listing error. */
async function homeSessions(bots: BotProfile[]): Promise<Map<string, string>> {
	const out = new Map<string, string>();
	if (bots.length === 0) return out;
	try {
		const owners = await listOwners();
		for (const bot of bots) {
			const id = leaseIds(bot).home;
			const owner = owners.find((o) => o.chatId === id);
			out.set(bot.slug, owner ? (owner.pid === process.pid ? "here" : owner.sessionId) : "none");
		}
	} catch (e) {
		const why = e instanceof Error ? e.message : String(e);
		for (const bot of bots) out.set(bot.slug, `unknown (${why})`);
	}
	return out;
}

function daemonLine(view: DaemonView): string {
	if ("offline" in view) return "⚠ wayne-botd not running — systemctl --user start wayne-botd";
	if ("error" in view) return `⚠ wayne-botd status: ${view.error}`;
	const { pid, startedAt, build } = view.status;
	return `wayne-botd pid ${pid} since ${startedAt}, build ${build}`;
}

function botLine(bot: BotProfile, status: BotStatus | undefined, home: string, incidents: number): string {
	const state = !status ? "" : status.state === "hosted" ? ` hosted since ${status.since ?? "?"}` : status.state === "standby" ? ` standby, held by ${status.owner ?? "?"}` : " claiming";
	const incidentText = incidents === 0 ? "" : incidents === 1 ? ", 1 open incident" : `, ${incidents} open incidents`;
	const err = status?.error ? ` ⚠ ${status.error}` : "";
	return `- ${bot.slug}${state}, home ${home}${incidentText}${err}`;
}

async function formatBotStatus(home: HomeCommandSeam | undefined): Promise<{ head: string; openRows: Row[] }> {
	const view = await daemonView();
	const lines: string[] = [daemonLine(view)];

	const currentHome = home?.homeBot?.();
	const homeOwner = home?.homeOwner?.();
	const homeErr = home?.homeError?.();
	if (currentHome) lines.push(`Home bot: ${currentHome.slug} (${currentHome.inbox})`);
	else if (homeOwner) lines.push(`Home bot: none (held by ${homeOwner})`);
	else lines.push("Home bot: none");
	if (homeErr) lines.push(`⚠ home: ${homeErr}`);

	if ("status" in view && view.status.gap) {
		const gap = view.status.gap;
		lines.push(`Last gap: ${gap.kind} ${gap.seconds}s at ${gap.at}`);
	}

	const enabled = listBots().filter((b): b is BotProfile => !(b instanceof BotConfigError) && b.enabled);
	const sessions = await homeSessions(enabled);
	const byDaemon = "status" in view ? new Map(view.status.bots.map((b) => [b.slug, b])) : new Map<string, BotStatus>();
	lines.push(`Bots (${enabled.length}):`);
	for (const bot of enabled) {
		const store = storeForBot(bot);
		const jobs = readJobs(store);
		const incidents = readLive(store).filter((r) => (r.key ?? "").startsWith("incident:"));
		const status = byDaemon.get(bot.slug);
		lines.push(botLine(bot, status, sessions.get(bot.slug) ?? "none", incidents.length));
		for (const jl of widgetLines(store, jobs)) lines.push(`  job: ${jl}`);
		for (const inc of incidents) {
			const jobName = inc.key.slice("incident:".length);
			const streak = jobs.find((j) => j.name === jobName)?.streak;
			lines.push(`  incident: ${jobName}${streak ? ` streak ${streak}` : ""} since ${inc.first_seen}${inc.note ? ` — ${inc.note}` : ""}`);
		}
		for (const job of jobs.filter((j) => j.turn_fire)) {
			lines.push(`  turn_fire: ${job.name} ${job.turn_fire!.state} fire=${job.turn_fire!.fire} attempts=${job.turn_fire!.attempts}`);
		}
		for (const tl of openThenLines(store)) lines.push(`  ${tl}`);
		if (status?.agents) lines.push(`  ${status.agents.replace(/\n/g, "\n  ")}`);
	}

	const broken = listBots().filter((b): b is BotConfigError => b instanceof BotConfigError);
	if (broken.length > 0) {
		lines.push("Broken profiles:");
		for (const b of broken) lines.push(`- ${b.message}`);
	}

	let defaultOpen: Row[] = [];
	try {
		const target = currentHome ?? findBot(defaultBotSlug());
		defaultOpen = readLive(storeForBot(target)).filter((r) => r.state === "open" || r.state === "claimed");
		if (currentHome) findBot(defaultBotSlug());
	} catch (e) {
		lines.push(`Default bot (${defaultBotSlug()}): ${e instanceof Error ? e.message : String(e)}`);
	}

	return { head: lines.join("\n"), openRows: defaultOpen };
}

/** `/bot run <job>`: make the job due and ask the daemon to run it now. Toasts name the bot's state. */
async function runJob(jobName: string, home: HomeCommandSeam | undefined, ctx: ExtensionContext): Promise<void> {
	const target = home?.homeBot?.() ?? findBot(defaultBotSlug());
	makeDue(storeForBot(target), jobName);
	const reply = await callDaemon(botsRoot(), { cmd: "tick", slug: target.slug });
	if ("offline" in reply) {
		ctx.ui.notify(`wayne-botd is down: ${jobName} on ${target.slug} runs when it starts (systemctl --user start wayne-botd)`, "warning");
		return;
	}
	if (reply.ok) {
		ctx.ui.notify(`Triggered ${jobName} on ${target.slug}.`, "info");
		return;
	}
	const view = await daemonView();
	const owner = "status" in view ? view.status.bots.find((b) => b.slug === target.slug)?.owner : undefined;
	if ("status" in view && view.status.bots.some((b) => b.slug === target.slug && b.state === "standby")) {
		ctx.ui.notify(`${target.slug} is standby (held by ${owner ?? "another host"}): ${jobName} runs once wayne-botd hosts it`, "warning");
		return;
	}
	ctx.ui.notify(`Bot: ${reply.error}`, "error");
}

export function registerBotCommand(pi: ExtensionAPI, home?: HomeCommandSeam): void {
	pi.registerCommand("bot", {
		description: "Bots: /bot (status), /bot ls (all profiles), /bot run <job> (run job now)",
		getArgumentCompletions: (prefix: string) => {
			if (prefix.startsWith("run ")) {
				const jobPrefix = prefix.slice(4);
				try {
					const bot = home?.homeBot?.() ?? findBot(defaultBotSlug());
					const jobs = readJobs(storeForBot(bot))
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
					if (home?.refresh) await home.refresh(here);
					if (home?.refreshDaemonMark) await home.refreshDaemonMark();
					const { head, openRows } = await formatBotStatus(home);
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
					if (home?.refresh) await home.refresh(here);
					if (home?.refreshDaemonMark) await home.refreshDaemonMark();
					await runJob(jobName, home, ctx);
					return;
				}
				ctx.ui.notify(`Unknown: /bot ${trimmed}. Use /bot, /bot ls, or /bot run <job>.`, "error");
			} catch (e) {
				ctx.ui.notify(`Bot: ${e instanceof Error ? e.message : String(e)}`, "error");
			}
		},
	});
}
