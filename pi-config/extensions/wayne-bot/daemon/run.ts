import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { describeOwner, claim, listOwners } from "pi-ext-m365/lease";
import { ringBell } from "../board/bell.ts";
import { nextCronSlot } from "../board/wake-time.ts";
import { Heartbeat } from "../bots/heartbeat.ts";
import { createHost } from "../bots/host.ts";
import { BotConfigError, defaultBotSlug, leaseIds, listBots, type BotProfile } from "../bots/registry.ts";
import { readCursor, readRows, PUSHED } from "../inbox/delivery.ts";
import { readJobs, type Verdict } from "../inbox/cli/jobs.ts";
import { storeForBot } from "../inbox/cli/store.ts";
import { headlessJudge } from "../inbox/schedule.ts";
import { fireDueCardWakes, openBoard, pendingWakes } from "../state/board.ts";
import { callDaemon, ControlBusy, listenControl, type BotStatus, type ControlReply, type ControlRequest, type DaemonStatus } from "./control.ts";
import type { ClockReading } from "../bots/clock.ts";
import type { Server } from "node:net";

export interface DaemonOptions {
	root: string;
	now?: () => ClockReading;
	setInterval?: (fn: () => void, ms: number) => unknown;
	clearInterval?: (h: unknown) => void;
	judge?: (prompt: string, output: string) => Promise<Verdict>;
	drainMs?: number;
	log?: (line: string) => void;
}

export interface Daemon {
	readonly pid: number;
	readonly startedAt: string;
	status(): DaemonStatus;
	tick(slug?: string): string[];
	stop(signal: "SIGTERM" | "SIGINT"): Promise<void>;
}

export class DaemonRunning extends Error {
	readonly holder: DaemonStatus | undefined;
	constructor(holder?: DaemonStatus) {
		super("wayne-botd is already running");
		this.name = "DaemonRunning";
		this.holder = holder;
	}
}

const PLUGIN_DIR = fileURLToPath(new URL("..", import.meta.url));

function buildId(): string {
	try {
		return execFileSync("git", ["-C", PLUGIN_DIR, "rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim() || "unknown";
	} catch {
		return "unknown";
	}
}

function closeServer(server: Server): Promise<void> {
	const { promise, resolve, reject } = Promise.withResolvers<void>();
	server.close((e) => (e ? reject(e) : resolve()));
	return promise;
}

export async function startDaemon(o: DaemonOptions): Promise<Daemon> {
	const root = fs.realpathSync(o.root);
	const startedAt = new Date().toISOString();
	const build = buildId();
	const log = o.log ?? ((line: string) => process.stderr.write(`${line}\n`));
	const controller = new AbortController();
	const now = o.now ?? (() => ({ wall: Date.now(), mono: performance.now() }));
	const setTimer = o.setInterval ?? setInterval;
	const clearTimer = o.clearInterval ?? clearInterval;
	let heartbeatTimer: unknown | undefined;
	const timerStop = (): void => {
		if (heartbeatTimer === undefined) return;
		clearTimer(heartbeatTimer);
		heartbeatTimer = undefined;
	};
	let server: Server | undefined;
	let lastTick: string | undefined;
	let stopping: Promise<void> | undefined;
	let ringTimer: NodeJS.Timeout | undefined;
	let ringing = false;
	let heartbeat!: Heartbeat;
	const hostErrorsLogged = new Map<string, string>();
	const wakeErrorsLogged = new Map<number, Set<string>>();

	const judge = o.judge ?? ((prompt: string, output: string) => headlessJudge(prompt, output, { signal: controller.signal, graceMs: 500 }));
	const allBots = (): Array<BotProfile | BotConfigError> => listBots(root);
	const enabledBots = (): BotProfile[] => allBots().filter((entry): entry is BotProfile => !(entry instanceof BotConfigError) && entry.enabled);
	const fireCardWakes = (): void => {
		try {
			const db = openBoard({ root, busyTimeoutMs: 200, create: false });
			if (!db) return;
			try {
				const enabled = enabledBots().map((bot) => bot.slug).sort();
				const def = defaultBotSlug();
				const fallback = enabled.includes(def) ? def : (enabled[0] ?? null);
				const { fired, failed } = fireDueCardWakes(db, new Date(now().wall), nextCronSlot, fallback);
				for (const entry of fired) {
					wakeErrorsLogged.delete(entry.cardId);
					log(`wake #${entry.cardId} → ${entry.target} (${entry.cron === null ? "one-shot" : "cron"})`);
				}
				for (const entry of failed) {
					let seen = wakeErrorsLogged.get(entry.cardId);
					if (!seen) {
						seen = new Set<string>();
						wakeErrorsLogged.set(entry.cardId, seen);
					}
					if (!seen.has(entry.message)) {
						seen.add(entry.message);
						log(`wake #${entry.cardId} failed: ${entry.message}`);
					}
				}
			} finally {
				db.close();
			}
		} catch (e) {
			log(`wake fire failed: ${e instanceof Error ? e.message : String(e)}`);
		}
	};
	const checkRings = async (): Promise<void> => {
		if (ringing || controller.signal.aborted) return;
		ringing = true;
		try {
			const owners = await listOwners();
			const homes = new Set(owners.map((owner) => owner.chatId));
			for (const bot of enabledBots()) {
				if (!homes.has(leaseIds(bot).home)) continue;
				const store = storeForBot(bot);
				const cursor = readCursor(store) ?? 0;
				let pending = readRows(store).some((row) => row.id > cursor && PUSHED.has(row.action));
				if (!pending) pending = readJobs(store).some((job) => job.turn_fire?.state === "waiting");
				if (!pending) {
					const db = openBoard({ root, busyTimeoutMs: 200, create: false });
					try {
						pending = db !== undefined && pendingWakes(db, bot.slug).length > 0;
					} finally {
						db?.close();
					}
				}
				if (!pending) continue;
				const outcome = await ringBell(bot.slug, root, 1000);
				if (outcome.kind === "no-answer") log(`ring ${bot.slug} no-answer: ${outcome.reason}`);
			}
		} catch (e) {
			log(`ring check failed: ${e instanceof Error ? e.message : String(e)}`);
		} finally {
			ringing = false;
		}
	};
	const scheduleRing = (): void => {
		clearTimeout(ringTimer);
		ringTimer = setTimeout(() => {
			ringTimer = undefined;
			void checkRings();
		}, 1000);
		ringTimer.unref?.();
	};
	const reportHostUpdates = (): void => {
		for (const { bot, host } of heartbeat.hostedDetails()) {
			const error = host.error?.();
			if (error && hostErrorsLogged.get(bot.slug) !== error) {
				hostErrorsLogged.set(bot.slug, error);
				log(`${bot.slug} ${error}`);
			} else if (!error) hostErrorsLogged.delete(bot.slug);
		}
		scheduleRing();
	};

	heartbeat = new Heartbeat({
		bots: allBots,
		claim: async (id) => {
			const bot = allBots().find((entry): entry is BotProfile => !(entry instanceof BotConfigError) && leaseIds(entry).heartbeat === id);
			const slug = bot?.slug ?? id;
			const result = await claim({
				chatId: id,
				label: `wayne-botd ${slug}`,
				pid: process.pid,
				sessionId: "wayne-botd",
				cwd: root,
				since: new Date().toISOString(),
			});
			if ("owner" in result) {
				const owner = describeOwner(result.owner);
				log(`lease ${slug} held by ${owner}`);
				return { owner };
			}
			log(`lease ${slug} claimed`);
			return result.lease;
		},
		host: (bot) => createHost(bot, { judge, signal: controller.signal, onUpdate: reportHostUpdates }),
		now,
		setInterval: (fn, ms) => {
			heartbeatTimer = setTimer(fn, ms);
			return heartbeatTimer;
		},
		clearInterval: timerStop,
		onTick: () => {
			fireCardWakes();
			lastTick = new Date(now().wall).toISOString();
			void checkRings();
		},
	});

	const daemonStatus = (): DaemonStatus => {
		const diagnostics = heartbeat.diagnostics();
		const hosted = new Map(heartbeat.hostedDetails().map((entry) => [entry.bot.slug, entry]));
		const bots: BotStatus[] = [];
		for (const entry of enabledBots()) {
			const live = hosted.get(entry.slug);
			const hostError = diagnostics.hostErrors.get(entry.slug);
			if (live) {
				const error = live.host.error?.() ?? hostError;
				bots.push({ slug: entry.slug, state: "hosted", since: live.since, ...(error ? { error } : {}), agents: live.host.describeAgents?.() });
			} else {
				const owner = diagnostics.owners.get(entry.slug);
				const base: BotStatus = owner ? { slug: entry.slug, state: "standby", owner } : { slug: entry.slug, state: "claiming" };
				bots.push(hostError ? { ...base, error: hostError } : base);
			}
		}
		const gap = diagnostics.gap;
		return {
			pid: process.pid,
			startedAt,
			root,
			build,
			...(lastTick ? { lastTick } : {}),
			...(gap ? { gap: { kind: gap.kind, seconds: gap.seconds, at: gap.at.toISOString() } } : {}),
			bots,
			configErrors: diagnostics.configErrors.map((error) => error.message),
		};
	};
	const tick = (slug?: string): string[] => {
		heartbeat.tick("command", slug);
		lastTick = new Date(now().wall).toISOString();
		return heartbeat.hosted().map((entry) => entry.bot).filter((name) => slug === undefined || name === slug);
	};
	const handle = (req: ControlRequest): ControlReply => {
		if (req.cmd === "status") return { ok: true, ...daemonStatus() };
		if (req.slug === undefined) {
			const diagnostics = heartbeat.diagnostics();
			const ticked = tick();
			const standby = enabledBots().flatMap((entry) => (diagnostics.owners.has(entry.slug) ? [entry.slug] : []));
			return { ok: true, ticked, standby };
		}
		const known = enabledBots().map((entry) => entry.slug);
		if (!known.includes(req.slug)) return { ok: false, error: `unknown bot ${req.slug} (known: ${known.join(", ")})` };
		const owner = heartbeat.diagnostics().owners.get(req.slug);
		if (owner) return { ok: false, error: `${req.slug} is standby, held by ${owner}` };
		if (!heartbeat.hosted().some((hosted) => hosted.bot === req.slug)) return { ok: false, error: `${req.slug} is claiming` };
		tick(req.slug);
		return { ok: true, ticked: [req.slug], standby: [] };
	};

	try {
		server = await listenControl(root, handle);
	} catch (e) {
		if (!(e instanceof ControlBusy)) throw e;
		let holder: DaemonStatus | undefined;
		try {
			const holderReply = await callDaemon(root, { cmd: "status" });
			if ("ok" in holderReply && holderReply.ok && "pid" in holderReply) holder = holderReply as DaemonStatus;
		} catch {}
		throw new DaemonRunning(holder);
	}

	log(`start pid=${process.pid} root=${root} build=${build}`);
	heartbeat.start();

	const daemon: Daemon = {
		pid: process.pid,
		startedAt,
		status: daemonStatus,
		tick,
		stop(signal) {
			if (stopping) return stopping;
			stopping = (async () => {
				log(`stopping ${signal}`);
				clearTimeout(ringTimer);
				ringTimer = undefined;
				const details = heartbeat.hostedDetails();
				timerStop();
				controller.abort();
				const timeout = Promise.withResolvers<void>();
				const timeoutHandle = setTimeout(timeout.resolve, o.drainMs ?? 1000);
				await Promise.race([Promise.allSettled(details.map((entry) => entry.host.idle?.())), timeout.promise]);
				clearTimeout(timeoutHandle);
				heartbeat.stop();
				if (server) await closeServer(server);
				const aborted = details.reduce((count, entry) => count + (entry.host.aborted?.() ?? 0), 0);
				log(`drain: aborted ${aborted} job(s), closed ${details.length} host(s)`);
				log("exit 0");
			})();
			return stopping;
		},
	};
	return daemon;
}
