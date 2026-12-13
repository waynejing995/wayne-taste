/**
 * Heartbeat: the wayne-botd tick, one 15-second timer per daemon process. Each tick claims every
 * enabled bot's heartbeat lease (a held lease is recorded as standby), hosts and ticks the bots it
 * holds, watches each hosted inbox dir for changes, and detects clock gaps. The timer is injected.
 */
import * as fs from "node:fs";
import { classifyGap, DIR_DEBOUNCE_MS, GAP_MS, type ClockGap, type ClockReading } from "./clock.ts";
import type { BotHost } from "./host.ts";
import { BotConfigError, leaseIds, type BotProfile } from "./registry.ts";

export const TICK_MS = 15_000;
const GAP_DISPLAY_MS = 3_600_000;

export { DIR_DEBOUNCE_MS, GAP_MS, type ClockGap };

export interface HeartbeatDeps {
	bots(): Array<BotProfile | BotConfigError>;
	claim(id: string): Promise<{ close(): void } | { owner: string }>;
	host(bot: BotProfile): BotHost;
	now(): ClockReading;
	setInterval(fn: () => void, ms: number): unknown;
	clearInterval(handle: unknown): void;
	/** Runs after all hosted bots tick. */
	onTick?(at: Date): void;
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
	private timer: unknown | undefined;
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

	constructor(deps: HeartbeatDeps) {
		this.deps = deps;
	}

	start(): void {
		if (this.armed) return;
		this.armed = true;
		this.timer = this.deps.setInterval(() => this.tick("timer"), TICK_MS);
		this.tick("timer");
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
		gap: (ClockGap & { at: Date }) | undefined;
	} {
		return {
			configErrors: [...this.configErrors],
			hostErrors: new Map(this.hostErrors),
			owners: new Map(this.owners),
			gap: this.lastGap ? { ...this.lastGap.gap, at: this.lastGap.at } : undefined,
		};
	}

	tick(reason: "timer" | "dir-change" | "command", slug?: string): void {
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

			for (const [hostSlug, rec] of this.hosts) {
				if (slug !== undefined && hostSlug !== slug) continue;
				this.ensureWatcher(rec);
				try {
					rec.host.tick(atDate, gap);
					this.hostErrors.delete(hostSlug);
				} catch (e) {
					const msg = e instanceof Error ? e.message : String(e);
					this.hostErrors.set(hostSlug, msg);
					console.error(`[wayne-bot ${hostSlug}] host tick failed:`, e);
				}
			}

			if (this.deps.onTick) {
				try {
					this.deps.onTick(atDate);
				} catch (e) {
					console.error("[wayne-bot] onTick failed:", e);
				}
			}
		} finally {
			this.ticking = false;
		}
	}

	stop(): void {
		this.generation++;
		if (this.timer !== undefined) {
			this.deps.clearInterval(this.timer);
			this.timer = undefined;
		}
		for (const slug of [...this.hosts.keys()]) this.closeHost(slug);
		this.claiming.clear();
		this.lastBots.clear();
		this.owners.clear();
		this.configErrors = [];
		this.hostErrors.clear();
		this.lastClock = undefined;
		this.lastGap = undefined;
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
				}
			})
			.catch((e) => {
				if (this.generation !== gen) return;
				this.hostErrors.set(entry.slug, `lease: ${e instanceof Error ? e.message : String(e)}`);
				console.error(`[wayne-bot ${entry.slug}] lease claim failed:`, e);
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
