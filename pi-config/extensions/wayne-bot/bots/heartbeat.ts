/**
 * Heartbeat: one managed 15-second timer per omp process, armed once in a main interactive session,
 * surviving session_switch, claiming per-bot heartbeat leases, watching hosted inbox dirs,
 * detecting clock gaps, and publishing the shared `bot` status part.
 */
import * as fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { readLive } from "../state/rows.ts";
import { storeForBot } from "../inbox/cli/store.ts";
import { classifyGap, GAP_MS, type ClockGap, type ClockReading } from "./clock.ts";
import type { BotHost } from "./host.ts";
import { BotConfigError, leaseIds, type BotProfile } from "./registry.ts";

export const TICK_MS = 15_000;
export const DIR_DEBOUNCE_MS = 1_000;
const GAP_DISPLAY_MS = 3_600_000;

export { GAP_MS, type ClockGap };

export interface HeartbeatDeps {
	bots(): Array<BotProfile | BotConfigError>;
	claim(id: string): Promise<{ close(): void } | { owner: string }>;
	host(bot: BotProfile): BotHost;
	now(): ClockReading;
	status(line: string | undefined): void;
	/** Optional seam for I7/I8: runs after hosted bots on each tick. */
	homeTick?(at: Date): void;
}

interface HostedEntry {
	bot: BotProfile;
	host: BotHost;
	lease: { close(): void };
	since: string;
	watcher?: fs.FSWatcher;
	debounce?: ReturnType<typeof setTimeout>;
}

export class Heartbeat {
	private readonly deps: HeartbeatDeps;
	private ctx: ExtensionContext | undefined;
	private timerCtx: ExtensionContext | undefined;
	private timer: ReturnType<typeof setInterval> | undefined;
	private armed = false;
	private ticking = false;
	private generation = 0;
	private lastClock: ClockReading | undefined;
	private lastGap: { gap: ClockGap; at: Date; mono: number } | undefined;
	private hosts = new Map<string, HostedEntry>();
	private claiming = new Set<string>();
	private lastBots = new Map<string, BotProfile>();
	private owners = new Map<string, string>();
	private configErrors: BotConfigError[] = [];
	private hostErrors = new Map<string, string>();
	private homeError: string | undefined;

	constructor(deps: HeartbeatDeps) {
		this.deps = deps;
	}

	arm(ctx: ExtensionContext): void {
		if (ctx.agent?.kind !== "main" || ctx.hasUI !== true) return;
		if (this.armed) {
			this.rebind(ctx);
			return;
		}
		this.armed = true;
		this.ctx = ctx;
		this.timerCtx = ctx;
		this.timer = ctx.setInterval(() => this.tick("timer"), TICK_MS);
		this.tick("timer");
	}

	rebind(ctx: ExtensionContext): void {
		if (ctx.agent && ctx.agent.kind !== "main") return;
		if (ctx.hasUI === false) return;
		this.ctx = ctx;
	}

	currentCtx(): ExtensionContext | undefined {
		return this.ctx;
	}

	hosted(): Array<{ bot: string; since: string }> {
		return [...this.hosts.entries()].map(([bot, entry]) => ({ bot, since: entry.since }));
	}

	hostedDetails(): Array<{ bot: BotProfile; host: BotHost; since: string }> {
		return [...this.hosts.values()].map(({ bot, host, since }) => ({ bot, host, since }));
	}

	diagnostics(): {
		configErrors: BotConfigError[];
		hostErrors: Map<string, string>;
		owners: Map<string, string>;
		homeError: string | undefined;
		gap: (ClockGap & { at: Date }) | undefined;
	} {
		return {
			configErrors: [...this.configErrors],
			hostErrors: new Map(this.hostErrors),
			owners: new Map(this.owners),
			homeError: this.homeError,
			gap: this.lastGap ? { ...this.lastGap.gap, at: this.lastGap.at } : undefined,
		};
	}

	tick(reason: "timer" | "dir-change" | "command"): void {
		if (this.ticking) return;
		this.ticking = true;
		try {
			const now = this.deps.now();
			const atDate = new Date(now.wall);
			let gap: ClockGap | undefined;
			if (this.lastClock) {
				gap = classifyGap(this.lastClock, now);
				if (gap) {
					this.lastGap = { gap, at: atDate, mono: now.mono };
					console.warn(`[wayne-bot] clock gap (${reason}): ${gap.kind} ${gap.seconds}s`);
				}
			}
			this.lastClock = now;
			if (this.lastGap && (now.mono < this.lastGap.mono || now.mono - this.lastGap.mono >= GAP_DISPLAY_MS)) {
				this.lastGap = undefined;
			}

			let entries: Array<BotProfile | BotConfigError> = [];
			const nextConfigErrors: BotConfigError[] = [];
			try {
				entries = this.deps.bots();
			} catch (e) {
				this.hostErrors.set("*", e instanceof Error ? e.message : String(e));
				console.error("[wayne-bot] bots() failed:", e);
			}

			const activeSlugs = new Set<string>();
			const nextBots = new Map<string, BotProfile>();
			for (const entry of entries) {
				if (entry instanceof BotConfigError) {
					nextConfigErrors.push(entry);
					continue;
				}
				if (!entry.enabled) {
					this.forget(entry.slug);
					continue;
				}
				activeSlugs.add(entry.slug);
				nextBots.set(entry.slug, entry);
				const existing = this.hosts.get(entry.slug);
				if (existing) {
					if (existing.bot.inbox !== entry.inbox) {
						this.closeHost(entry.slug);
					} else {
						existing.bot = entry;
						this.ensureWatcher(existing);
						continue;
					}
				}
				if (!this.hosts.has(entry.slug) && !this.claiming.has(entry.slug)) {
					this.claimBot(entry);
				}
			}
			this.configErrors = nextConfigErrors;
			this.lastBots = nextBots;

			for (const slug of [...this.hosts.keys()]) {
				if (!activeSlugs.has(slug)) this.forget(slug);
			}

			for (const [slug, rec] of this.hosts) {
				this.ensureWatcher(rec);
				try {
					rec.host.tick(atDate, gap);
					this.hostErrors.delete(slug);
				} catch (e) {
					const msg = e instanceof Error ? e.message : String(e);
					this.hostErrors.set(slug, msg);
					console.error(`[wayne-bot ${slug}] host tick failed:`, e);
				}
			}

			if (this.deps.homeTick) {
				try {
					this.deps.homeTick(atDate);
					this.homeError = undefined;
				} catch (e) {
					this.homeError = e instanceof Error ? e.message : String(e);
					console.error("[wayne-bot] home tick failed:", e);
				}
			}

			this.refreshStatus();
		} finally {
			this.ticking = false;
		}
	}

	refreshStatus(): void {
		const hostedParts: string[] = [];
		const errs: string[] = this.configErrors.map((e) => e.message);

		for (const [slug, rec] of this.hosts) {
			let inc = 0;
			try {
				inc = readLive(storeForBot(rec.bot)).filter((r) => (r.key ?? "").startsWith("incident:")).length;
			} catch (e) {
				errs.push(`${slug}: ${e instanceof Error ? e.message : String(e)}`);
			}
			const syncErr = this.hostErrors.get(slug);
			const asyncErr = rec.host.error?.();
			if (syncErr) errs.push(`${slug}: ${syncErr}`);
			if (asyncErr) errs.push(`${slug}: ${asyncErr}`);
			hostedParts.push(`${slug}${inc > 0 ? `·${inc}⚠` : ""}${syncErr || asyncErr ? "⚠" : ""}`);
		}

		for (const [slug, err] of this.hostErrors) {
			if (!this.hosts.has(slug)) errs.push(`${slug}: ${err}`);
		}
		if (this.homeError) errs.push(`home: ${this.homeError}`);

		const head = hostedParts.length ? hostedParts.join(" ") : "none";
		let line = `bot ${head}`;
		if (this.lastGap) line += ` gap ${this.lastGap.gap.seconds}s`;
		if (errs.length) line += ` ⚠ ${errs.join("; ")}`;
		this.deps.status(line);
	}

	stop(): void {
		this.generation++;
		if (this.timer !== undefined) {
			const cleaner = this.timerCtx?.clearTimer ?? this.ctx?.clearTimer;
			if (typeof cleaner === "function") cleaner.call(this.timerCtx ?? this.ctx, this.timer);
			else clearInterval(this.timer as unknown as ReturnType<typeof setInterval>);
			this.timer = undefined;
			this.timerCtx = undefined;
		}
		for (const slug of [...this.hosts.keys()]) this.closeHost(slug);
		this.claiming.clear();
		this.lastBots.clear();
		this.owners.clear();
		this.configErrors = [];
		this.hostErrors.clear();
		this.homeError = undefined;
		this.lastClock = undefined;
		this.lastGap = undefined;
		this.deps.status(undefined);
		this.ctx = undefined;
		this.armed = false;
	}

	private claimBot(entry: BotProfile): void {
		const gen = this.generation;
		this.claiming.add(entry.slug);
		const id = leaseIds(entry).heartbeat;
		void Promise.resolve(this.deps.claim(id))
			.then((res) => {
				if (this.generation !== gen) {
					if ("close" in res) {
						try {
							res.close();
						} catch {}
					}
					return;
				}
				if ("close" in res) {
					const current = this.lastBots.get(entry.slug);
					if (!current || !current.enabled || current.inbox !== entry.inbox) {
						try {
							res.close();
						} catch {}
						return;
					}
					this.owners.delete(entry.slug);
					this.mountHost(current, res);
				} else {
					this.owners.set(entry.slug, res.owner);
					this.refreshStatus();
				}
			})
			.catch((e) => {
				if (this.generation !== gen) return;
				this.hostErrors.set(entry.slug, `lease: ${e instanceof Error ? e.message : String(e)}`);
				console.error(`[wayne-bot ${entry.slug}] lease claim failed:`, e);
				this.refreshStatus();
			})
			.finally(() => {
				this.claiming.delete(entry.slug);
			});
	}

	private mountHost(bot: BotProfile, lease: { close(): void }): void {
		let host: BotHost;
		try {
			host = this.deps.host(bot);
		} catch (e) {
			try {
				lease.close();
			} catch {}
			this.hostErrors.set(bot.slug, e instanceof Error ? e.message : String(e));
			console.error(`[wayne-bot ${bot.slug}] host() failed:`, e);
			this.refreshStatus();
			return;
		}
		const now = this.deps.now();
		const atDate = new Date(now.wall);
		const rec: HostedEntry = {
			bot,
			host,
			lease,
			since: atDate.toISOString(),
		};
		this.hosts.set(bot.slug, rec);
		this.ensureWatcher(rec);
		try {
			rec.host.tick(atDate, this.lastGap?.gap);
			this.hostErrors.delete(bot.slug);
		} catch (e) {
			const msg = e instanceof Error ? e.message : String(e);
			this.hostErrors.set(bot.slug, msg);
			console.error(`[wayne-bot ${bot.slug}] initial host tick failed:`, e);
		}
		this.refreshStatus();
	}

	private ensureWatcher(rec: HostedEntry): void {
		if (rec.watcher || !fs.existsSync(rec.bot.inbox)) return;
		try {
			// The state database lives outside the inbox dir: every event here is a file delivery must see, `inbox.changed` among them.
			rec.watcher = fs.watch(rec.bot.inbox, () => {
				clearTimeout(rec.debounce);
				rec.debounce = setTimeout(() => {
					rec.debounce = undefined;
					this.tick("dir-change");
				}, DIR_DEBOUNCE_MS);
				rec.debounce.unref?.();
			});
			rec.watcher.on("error", (e) => {
				console.error(`[wayne-bot ${rec.bot.slug}] inbox watch error:`, e);
				try {
					rec.watcher?.close();
				} catch {}
				rec.watcher = undefined;
			});
		} catch (e) {
			console.error(`[wayne-bot ${rec.bot.slug}] fs.watch failed:`, e);
		}
	}

	private forget(slug: string): void {
		this.closeHost(slug);
		this.owners.delete(slug);
		this.hostErrors.delete(slug);
	}

	private closeHost(slug: string): void {
		const rec = this.hosts.get(slug);
		if (!rec) return;
		this.hosts.delete(slug);
		clearTimeout(rec.debounce);
		rec.debounce = undefined;
		try {
			rec.watcher?.close();
		} catch {}
		try {
			rec.host.close();
		} catch (e) {
			console.error(`[wayne-bot ${slug}] host close error:`, e);
		}
		try {
			rec.lease.close();
		} catch (e) {
			console.error(`[wayne-bot ${slug}] lease close error:`, e);
		}
	}
}
