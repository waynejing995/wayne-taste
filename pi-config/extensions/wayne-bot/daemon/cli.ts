import * as fs from "node:fs";
import { botsRoot } from "../bots/registry.ts";
import { callDaemon, type DaemonStatus } from "./control.ts";
import { DaemonRunning, startDaemon } from "./run.ts";
import { install } from "./install.ts";

const USAGE = `Usage: wb daemon run|status [--json]|tick [SLUG]|install [--now]

Commands:
  run             Run wayne-botd for the bots root
  status [--json] Print daemon and bot status
  tick [SLUG]     Tick all hosted bots, or one bot
  install [--now] Link the wayne-botd user unit and its PATH drop-in; --now starts or restarts it`;

function realRoot(): string {
	try {
		return fs.realpathSync(botsRoot());
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return botsRoot();
		throw e;
	}
}

function notRunning(root: string, json: boolean): number {
	process.stdout.write(json ? `${JSON.stringify({ running: false, root })}\n` : `wayne-botd not running for ${root} (start: systemctl --user start wayne-botd)\n`);
	return 1;
}

function statusText(status: DaemonStatus): string {
	const width = Math.max(0, ...status.bots.map((bot) => bot.slug.length)) + 2;
	const lines = [
		`wayne-botd pid ${status.pid} since ${status.startedAt}, root ${status.root}, build ${status.build}`,
		...(status.bots.length
			? status.bots.map((bot) => {
				const body = bot.state === "hosted" ? `hosted since ${bot.since}` : bot.state === "standby" ? `standby, held by ${bot.owner}` : "claiming";
				return `${bot.slug.padEnd(width)}${body}${bot.error ? ` ⚠ ${bot.error}` : ""}`;
			})
			: ["no enabled bots"]),
	];
	if (status.gap) lines.push(`Last gap: ${status.gap.kind} ${status.gap.seconds}s at ${status.gap.at}`);
	lines.push(status.lastTick ? `last tick ${status.lastTick}` : "last tick never");
	return lines.join("\n");
}

export async function main(argv: string[]): Promise<number> {
	const [verb, ...args] = argv;
	if (verb === undefined || verb === "--help" || verb === "-h") {
		process.stdout.write(`${USAGE}\n`);
		return 0;
	}
	if (verb === "install") {
		if (args.some((arg) => arg !== "--now") || args.length > 1) {
			process.stderr.write(`${USAGE}\n`);
			return 1;
		}
		process.stdout.write(`${install({ now: args.length === 1 }).join("\n")}\n`);
		return 0;
	}
	const root = realRoot();
	if (verb === "run") {
		if (args.length) {
			process.stderr.write(`${USAGE}\n`);
			return 1;
		}
		try {
			const daemon = await startDaemon({ root });
			const exit = async (signal: "SIGTERM" | "SIGINT"): Promise<void> => {
				await daemon.stop(signal);
				process.exit(0);
			};
			process.once("SIGTERM", () => void exit("SIGTERM"));
			process.once("SIGINT", () => void exit("SIGINT"));
			process.on("uncaughtException", (error) => {
				process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
				process.exit(1);
			});
			await new Promise<void>(() => {});
			return 0;
		} catch (e) {
			if (e instanceof DaemonRunning) {
				process.stderr.write(e.holder
					? `wayne-botd already running for ${root}: pid ${e.holder.pid} since ${e.holder.startedAt}\n`
					: `wayne-botd already running for ${root}\n`);
				return 3;
			}
			throw e;
		}
	}
	if (verb === "status") {
		if (args.some((arg) => arg !== "--json") || args.filter((arg) => arg === "--json").length > 1) {
			process.stderr.write(`${USAGE}\n`);
			return 1;
		}
		const json = args.length > 0;
		const reply = await callDaemon(root, { cmd: "status" });
		if ("offline" in reply) return notRunning(root, json);
		if (!reply.ok || !("pid" in reply)) {
			process.stderr.write(`${reply.error}\n`);
			return 1;
		}
		const { ok: _, ...status } = reply;
		process.stdout.write(`${json ? JSON.stringify(status) : statusText(reply)}\n`);
		return 0;
	}
	if (verb === "tick") {
		if (args.length > 1) {
			process.stderr.write(`${USAGE}\n`);
			return 1;
		}
		const reply = await callDaemon(root, { cmd: "tick", ...(args[0] ? { slug: args[0] } : {}) });
		if ("offline" in reply) return notRunning(root, false);
		if (!reply.ok) {
			process.stderr.write(`${reply.error}\n`);
			return 1;
		}
		const ticked = "ticked" in reply ? reply.ticked : [];
		const standby = "standby" in reply ? reply.standby : [];
		process.stdout.write(`ticked ${ticked.join(", ")}${standby.length ? `; standby ${standby.join(", ")}` : ""}\n`);
		return 0;
	}
	process.stderr.write(`Unknown daemon command '${verb}'\n\n${USAGE}\n`);
	return 1;
}
