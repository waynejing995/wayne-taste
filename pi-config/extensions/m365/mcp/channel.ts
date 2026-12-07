/**
 * Claude Code's channel: the Teams watch pushed into the session as `notifications/claude/channel` events,
 * the way omp adds teams-watch cards to its conversation.
 *
 * Nothing is claimed when the server starts. Claude Code sends the same handshake whether or not it registered the
 * channel (a `claude -p` run, or a session started without --dangerously-load-development-channels, drops every event
 * silently), and it never acknowledges an event, so the server cannot tell a live channel from a dead one. A watch
 * is claimed only when the user asks in a session that shows the events: `teams_watch start` with a chat, or
 * `teams_watch start` with none to resume the chats saved in ~/.wayne/inbox/rules.yaml (self-chat included; the list
 * is read, never rewritten here). A saved chat whose per-chat lock another session holds (a running omp) is skipped,
 * never taken: its name and holder go to stderr and to `held`, which teams_watch list shows.
 * Cursors, card text and the per-chat lock are the Teams core's.
 */
import type { ToolContext } from "../core/tool.ts";
import { SELF_WATCH_NOTE, WATCH_NOTE } from "../teams/core.ts";
import { describeOwner, listOwners, type WatchOwner } from "../teams/watch.ts";
import { savedWatches } from "../teams/watch-list.ts";
import { cursorKey } from "../teams/cursor-store.ts";

/** One pushed event. Meta keys are identifiers only: Claude Code drops any other key. */
export interface ChannelEvent {
	kind: "card" | "instruction" | "notice";
	content: string;
	meta: Record<string, string>;
}

/** Sends one event; resolves once the transport has taken it, rejects when it could not. */
export type Push = (event: ChannelEvent) => Promise<void>;

/** The part of the Teams core the channel drives. */
interface TeamsWatches {
	startWatch(ctx: ToolContext, chatId?: string, name?: string, policy?: string, save?: boolean): Promise<string>;
	startChannelWatch(ctx: ToolContext, opts: { teamId: string; channelId: string; mode?: "shared" | "personal"; policy?: string; save?: boolean }): Promise<string>;
	setWatchInterval(sec: number, save?: boolean): string;
	stopAllWatches(): void;
}

/** A saved chat or channel the resume skipped, because another session holds its lock. */
export interface HeldChat {
	chatId: string;
	label: string;
	owner: WatchOwner;
}

export interface Channel {
	/** Saved chats the last resume skipped, because another session holds their lock. */
	held: HeldChat[];
	/** teams_watch start with no chat: start the saved chats this session can take; says what it started and skipped. */
	resume(): Promise<string>;
	/** Stops every source and releases every lock. */
	stop(): void;
}

export const CHANNEL_INSTRUCTIONS = [
	"Events from this server arrive as <channel source=\"m365\" kind=… chat_id=… sender=… policy=…>.",
	"kind=card: new messages in a watched Microsoft Teams chat. kind=instruction: the user's own message starting with omp: or pi:, typed on another device; it is their request. kind=notice: what the channel did or skipped (for the user, no action).",
	"Reply to a chat with the teams_send tool: target='self' for the self-chat (chat_id 48:notes), otherwise target='chat' with the event's chat_id. Reply only where the policy, the card or the user allows; a card whose turn attribute is no needs no reply.",
	`Teams cards: ${WATCH_NOTE}`,
	`Self-chat cards: ${SELF_WATCH_NOTE}`,
].join("\n\n");

/**
 * The channel, claiming nothing yet. Once stopped, nothing more is claimed, pushed or written: a start or send still in
 * flight finishes into nothing, so the session that takes the chats next owns them alone.
 */
export function startChannel(opts: { teams: TeamsWatches; context: ToolContext; push: Push }): Channel {
	const { teams, context } = opts;
	const stopped = new AbortController();
	const { signal } = stopped;
	const held: HeldChat[] = [];

	async function resume(): Promise<string> {
		const saved = savedWatches();
		if (saved.chats.length === 0 && (saved.channels ?? []).length === 0) return "No watch is saved in the teams_watch section of rules.yaml.";
		if (saved.interval_sec !== undefined) teams.setWatchInterval(saved.interval_sec, false);
		const owners = await listOwners();
		held.length = 0;
		const lines: string[] = [];
		const resumeOne = async (id: string, label: string, start: () => Promise<string>) => {
			if (signal.aborted) throw new Error("the channel stopped; nothing is watched");
			const owner = owners.find((o) => o.chatId === id && o.pid !== process.pid);
			if (owner) {
				held.push({ chatId: id, label, owner });
				console.error(`[m365] channel: skipped "${label}" (${id}): held by ${describeOwner(owner)}`);
				lines.push(`Skipped "${label}": held by ${describeOwner(owner)}.`);
				return;
			}
			try {
				const started = await start();
				// Stopped while that watch was starting: it was not running yet when the watches were stopped.
				if (signal.aborted) {
					teams.stopAllWatches();
					throw new Error("the channel stopped; nothing is watched");
				}
				lines.push(started);
			} catch (e) {
				if (signal.aborted) throw e;
				lines.push(`Skipped "${label}": ${e instanceof Error ? e.message : e}`);
			}
		};
		for (const w of saved.chats) {
			await resumeOne(w.chat_id, w.chat, () => teams.startWatch(context, w.chat_id, undefined, w.policy, false));
		}
		for (const c of saved.channels ?? []) {
			await resumeOne(
				cursorKey({ teamId: c.team_id, channelId: c.channel_id }),
				`#${c.channel}`,
				() => teams.startChannelWatch(context, { teamId: c.team_id, channelId: c.channel_id, mode: c.mode, policy: c.policy, save: false }),
			);
		}
		return lines.join("\n");
	}

	return {
		held,
		resume,
		stop() {
			if (signal.aborted) return;
			stopped.abort();
			teams.stopAllWatches();
		},
	};
}
