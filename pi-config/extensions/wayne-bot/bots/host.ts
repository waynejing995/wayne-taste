/**
 * BotHost: per-hosted-bot runtime driven by the process Heartbeat.
 *
 * Owns one bot's InboxStore, AgentTailer, single-flight then-action checker, and detached
 * job execution. Never awaits jobs or throws synchronously from `tick()`.
 */
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { AgentTailer } from "../inbox/agents.ts";
import { runDue } from "../inbox/cli/jobs.ts";
import { inbox as inboxCli } from "../inbox/cli/main.ts";
import { openStore, type InboxStore } from "../inbox/cli/store.ts";
import { checkThens } from "../inbox/cli/thens.ts";
import { judgeOutput } from "../inbox/schedule.ts";
import type { ClockGap } from "./clock.ts";
import type { BotProfile } from "./registry.ts";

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
}

export function createHost(bot: BotProfile, deps: HostDeps): BotHost {
	const store = openStore(bot.inbox);
	const jobFailures = new Map<string, string>();
	const pending = new Set<Promise<unknown>>();
	let thenInFlight = false;
	let thenAgain = false;
	let thenError = "";
	let schedError = "";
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
			const parts = [tickError, tailerStartError, tailerWarn, thenError, schedError].filter(Boolean);
			return parts.length ? parts.join(" · ") : undefined;
		},
		describeAgents(): string {
			return tailer.describe();
		},
	};
}
