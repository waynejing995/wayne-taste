/**
 * BotHost: per-hosted-bot runtime driven by the process Heartbeat.
 *
 * Owns one bot's InboxStore, AgentTailer, single-flight then-action checker, and detached
 * job execution. Never awaits jobs or throws synchronously from `tick()`.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { listOwners, type WatchOwner } from "pi-ext-m365/lease";
import { AgentTailer } from "../inbox/agents.ts";
import { DEFAULT_DELIVER_WITHIN, fireTime, readJobs, requeueTurnFire, runDue, settleTurnFire, type Job } from "../inbox/cli/jobs.ts";
import { inbox as inboxCli } from "../inbox/cli/main.ts";
import { openStore, type InboxStore } from "../inbox/cli/store.ts";
import { checkThens } from "../inbox/cli/thens.ts";
import { judgeOutput } from "../inbox/schedule.ts";
import type { ClockGap } from "./clock.ts";
import { leaseIds, type BotProfile } from "./registry.ts";

export interface BotHost {
	readonly bot: BotProfile;
	tick(at: Date, gap: ClockGap | undefined): void; // never throws, never awaits jobs
	close(): void;
	readonly store?: InboxStore;
	error?(): string | undefined;
	describeAgents?(): string;
	idle?(): Promise<void>;
}

export interface HostDeps {
	getCtx(): ExtensionContext | undefined;
	onUpdate?: () => void;
	agent?: string;
	/** Tests inject a failing query. Production reads the live lease table. */
	listOwners?: () => Promise<WatchOwner[]>;
}

export function createHost(bot: BotProfile, deps: HostDeps): BotHost {
	const store = openStore(bot.inbox);
	const jobFailures = new Map<string, string>();
	const pending = new Set<Promise<unknown>>();
	let thenInFlight = false;
	let thenAgain = false;
	let thenError = "";
	let schedError = "";
	let turnError = "";
	let tickError = "";
	let tailerStartError = "";
	let closed = false;

	const track = <T>(p: Promise<T>): Promise<T> => {
		pending.add(p);
		void p.finally(() => pending.delete(p));
		return p;
	};

	const tailer = new AgentTailer({
		store,
		inbox: (args) => inboxCli(args, store),
		onChange: () => deps.onUpdate?.(),
	});

	try {
		tailer.start();
	} catch (e) {
		tailerStartError = `tailer: ${e instanceof Error ? e.message : String(e)}`;
		console.error(`[wayne-bot ${bot.slug}] tailer start failed:`, e);
	}

	function alive(pid: number): boolean {
		try {
			process.kill(pid, 0);
			return true;
		} catch (e) {
			return (e as NodeJS.ErrnoException).code !== "ESRCH";
		}
	}

	/** Expire a waiting fire past its window, skip a never-delivered fire with no home, recover a dead running fire. */
	function tendTurns(at: Date): Promise<void> {
		return track(
			(deps.listOwners ?? listOwners)()
				.then((owners) => {
					if (closed) return;
					turnError = "";
					const home = owners.find((o) => o.chatId === leaseIds(bot).home);
					for (const job of readJobs(store)) if (job.turn_fire) tendOne(job, home, at);
				})
				.catch((e) => {
					turnError = `turns: ${e instanceof Error ? e.message : String(e)}`;
					console.error(`[wayne-bot ${bot.slug}] listOwners failed:`, e);
				}),
		);
	}

	function tendOne(job: Job, home: WatchOwner | undefined, at: Date): void {
		const tf = job.turn_fire;
		if (!tf) return;
		if (tf.state === "waiting") {
			const windowStart = fireTime(tf.attempts === 0 ? tf.fire : tf.since);
			const within = Number(job.deliver_within ?? DEFAULT_DELIVER_WITHIN);
			if (at.getTime() - windowStart.getTime() >= within * 60_000) {
				settleTurnFire(store, job.name, tf.fire, "waiting", tf.attempts, { status: "skipped", detail: `skipped: not delivered within ${within} min` }, at);
				return;
			}
			if (tf.attempts === 0 && !home) settleTurnFire(store, job.name, tf.fire, "waiting", 0, { status: "skipped", detail: "skipped: no home session" }, at);
			return;
		}
		const live = !!home && home.pid === tf.pid && home.sessionId === tf.session && tf.pid !== undefined && alive(tf.pid);
		if (live) return;
		if (tf.attempts < 2) requeueTurnFire(store, job.name, tf.fire, tf.attempts, at);
		else settleTurnFire(store, job.name, tf.fire, "running", tf.attempts, { status: "fail", detail: "fail: interrupted" }, at);
	}

	function runThens(): void {
		if (closed) return;
		if (thenInFlight) {
			thenAgain = true;
			return;
		}
		thenInFlight = true;
		void track(
			checkThens(store, { gh: true })
				.then((lines) => {
					const failed = lines.filter((l) => l.startsWith("fail "));
					thenError = failed.length ? failed.join("; ").slice(0, 200) : "";
				})
				.catch((e) => {
					thenError = `then: ${e instanceof Error ? e.message : String(e)}`;
					console.error(`[wayne-bot ${bot.slug}] checkThens failed:`, e);
				})
				.finally(() => {
					thenInFlight = false;
					deps.onUpdate?.();
					if (thenAgain && !closed) {
						thenAgain = false;
						runThens();
					}
				}),
		);
	}

	return {
		bot,
		store,
		tick(at: Date, _gap: ClockGap | undefined): void {
			if (closed) return;
			try {
				const { promise, resolve } = Promise.withResolvers<void>();
				track(promise);
				queueMicrotask(() => {
					try {
						if (closed) return;
						runThens();
						// Detached beside runDue: a long job must not hold back expiry, recovery or the next tick's
						// fires. The jobs are read only after runDue's synchronous part, so a fire this tick creates
						// is already tended by this tick's pass.
						void track(tendTurns(at));
						void track(tailer.tick());
						void track(
							runDue(
								store,
								{
									session: true,
									judge: (prompt, output) => {
										const ctx = deps.getCtx();
										if (!ctx) return Promise.reject(new Error("judge needs an active session"));
										return judgeOutput(ctx, prompt, output);
									},
									agent: deps.agent,
								},
								at,
							)
								.then((lines) => {
									for (const line of lines) {
										const name = line.split(" ")[1] ?? "";
										if (line.startsWith("fail ")) jobFailures.set(name, line);
										else if (line.startsWith("ok ") || line.startsWith("skip ")) jobFailures.delete(name);
									}
									const failed = [...jobFailures.values()];
									schedError = failed.length ? `schedule: ${failed.join("; ").slice(0, 200)}` : "";
								})
								.catch((e) => {
									schedError = `schedule: ${e instanceof Error ? e.message : String(e)}`;
									console.error(`[wayne-bot ${bot.slug}] runDue failed:`, e);
								})
								.finally(() => {
									deps.onUpdate?.();
								}),
						);
					} catch (e) {
						tickError = e instanceof Error ? e.message : String(e);
						console.error(`[wayne-bot ${bot.slug}] host tick error:`, e);
						deps.onUpdate?.();
					} finally {
						resolve();
					}
				});
				tickError = "";
			} catch (e) {
				tickError = e instanceof Error ? e.message : String(e);
				console.error(`[wayne-bot ${bot.slug}] host tick error:`, e);
				deps.onUpdate?.();
			}
		},
		async idle(): Promise<void> {
			while (pending.size > 0) await Promise.allSettled([...pending]);
		},
		close(): void {
			closed = true;
			thenAgain = false;
			try {
				tailer.stop();
			} catch (e) {
				console.error(`[wayne-bot ${bot.slug}] tailer stop error:`, e);
			}
		},
		error(): string | undefined {
			const tailerStatus = tailer.status();
			const tailerWarn = tailerStatus.includes("⚠") ? tailerStatus : "";
			const parts = [tickError, tailerStartError, tailerWarn, thenError, schedError, turnError].filter(Boolean);
			return parts.length ? parts.join(" · ") : undefined;
		},
		describeAgents(): string {
			return tailer.describe();
		},
	};
}
