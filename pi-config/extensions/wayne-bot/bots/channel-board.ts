/**
 * The personal-channel board listener. m365 calls it synchronously; the event is in `board_inbound` before
 * the call returns, and `bin/board auto drain` applies it as an async child so no SQLite wait runs on omp [D12, D19].
 */
import { onChannelBoardEvent, type ChannelBoardDelivery } from "pi-ext-m365/channel-hooks";
import { homeBot } from "../bots/home.ts";
import { botsRoot, defaultBotSlug } from "../bots/registry.ts";
import { channelCardAction, type InboundBody } from "../state/auto-cards.ts";
import { withWrite } from "../state/db.ts";
import { startBoardAuto, type BoardRun } from "./board-auto-child.ts";

/** `bin/board auto` argv for one delivery, or undefined when the event names no card action. */
export function channelBoardArgs(e: ChannelBoardDelivery, author: string): string[] | undefined {
	const action = channelCardAction({ ...e, author });
	if ("close" in action) return ["auto", "close", "--key", action.close, "--author", author];
	const spec = action.upsert;
	const args = ["auto", "upsert", "--key", spec.sourceKey, "--event", spec.eventKey, "--title", spec.title, "--kind", spec.kind, "--status", spec.status];
	for (const link of spec.links ?? []) args.push("--link", link);
	args.push("--author", author);
	return args;
}

/** Register the channel-board listener. `run` replaces the `bin/board` child in tests. Returns unsubscribe. */
export function registerChannelBoardListener(opts?: {
	run?: BoardRun;
	listen?: (listener: (e: ChannelBoardDelivery) => void) => () => void;
}): () => void {
	const run = opts?.run;
	const listen = opts?.listen ?? onChannelBoardEvent;
	return listen((e) => {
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
}
