/**
 * Process-wide event registry for personal-channel board lifecycle hooks.
 *
 * Stored on `globalThis` via `Symbol.for` so separate module instances in the
 * same process share one listener set.
 */

export type ChannelBoardKind = "work" | "decision" | "alert" | "review" | "routine";

export type ChannelBoardEvent =
	| {
			type: "root";
			by: "wayne" | "bot";
			teamId: string;
			channelId: string;
			rootId: string;
			title: string;
			link?: string;
			board?: ChannelBoardKind;
	  }
	| { type: "resolved"; teamId: string; channelId: string; rootId: string };

export type ChannelBoardListener = (e: ChannelBoardEvent) => void | Promise<void>;

const REGISTRY_KEY = Symbol.for("pi-ext-m365.channel-hooks");

function registry(): Set<ChannelBoardListener> {
	const host = globalThis as Record<symbol, unknown>;
	let listeners = host[REGISTRY_KEY] as Set<ChannelBoardListener> | undefined;
	if (!listeners) {
		listeners = new Set<ChannelBoardListener>();
		host[REGISTRY_KEY] = listeners;
	}
	return listeners;
}

/** Register a listener for personal-channel board events; returns an unsubscribe callback. */
export function onChannelBoardEvent(listener: ChannelBoardListener): () => void {
	const listeners = registry();
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

/** Emit a personal-channel board event; listener failures are caught and logged. */
export async function emitChannelBoardEvent(e: ChannelBoardEvent): Promise<void> {
	for (const listener of [...registry()]) {
		try {
			await listener(e);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.warn(`[m365:channel-hooks] ${e.type} listener failed: ${msg}`);
		}
	}
}
