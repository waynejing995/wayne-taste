/**
 * The personal-channel board listener. m365 calls it synchronously; the event is in `board_inbound` before
 * the call returns, and `bin/board auto drain` applies it as an async child so no SQLite wait runs on omp [D12, D19].
 */
import { onChannelBoardEvent, type ChannelBoardDelivery } from "pi-ext-m365/channel-hooks";
import { homeBot } from "../bots/home.ts";
import { botsRoot, defaultBotSlug } from "../bots/registry.ts";
import { type InboundBody } from "../state/auto-cards.ts";
import { withWrite } from "../state/db.ts";
import { startBoardAuto, type BoardRun } from "./board-auto-child.ts";

/** Process-level slot so a subagent load/reload replaces the old listener instead of stacking one per load. */
const LISTENER_SLOT = Symbol.for("wayne-bot.channelBoardListener");

/** Register the channel-board listener. `run` replaces the `bin/board` child in tests. Returns unsubscribe. */
export function registerChannelBoardListener(opts?: {
	run?: BoardRun;
	listen?: (listener: (e: ChannelBoardDelivery) => void) => () => void;
}): () => void {
	const run = opts?.run;
	const listen = opts?.listen ?? onChannelBoardEvent;
	const host = globalThis as Record<symbol, (() => void) | undefined>;
	host[LISTENER_SLOT]?.();
	const stop = listen((e) => {
		const author = homeBot()?.slug ?? defaultBotSlug();
		const body: InboundBody = { ...e, author };
		withWrite(
			botsRoot(),
			(db) => {
				db.prepare("INSERT OR IGNORE INTO board_inbound (id, body, created_at) VALUES (?, ?, ?)").run(e.id, JSON.stringify(body), new Date().toISOString());
			},
			{ busyTimeoutMs: 2000 },
		);
		startBoardAuto("drain", run);
	});
	const unsubscribe = (): void => {
		stop();
		if (host[LISTENER_SLOT] === unsubscribe) host[LISTENER_SLOT] = undefined;
	};
	host[LISTENER_SLOT] = unsubscribe;
	return unsubscribe;
}
