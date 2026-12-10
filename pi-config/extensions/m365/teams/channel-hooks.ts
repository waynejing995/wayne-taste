/**
 * Process-wide event registry for personal-channel board lifecycle hooks.
 *
 * Stored on `globalThis` via `Symbol.for` so separate module instances in the
 * same process share one listener set. An emit calls every listener
 * synchronously before it returns; a listener that needs the event to survive
 * a restart makes it durable itself before it returns. m365 keeps no copy.
 */
import * as crypto from "node:crypto";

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

export type ChannelBoardDelivery = ChannelBoardEvent & { id: string };

export type ChannelBoardListener = (e: ChannelBoardDelivery) => void;

const REGISTRY_KEY = Symbol.for("pi-ext-m365.channel-hooks");

interface Registry {
	listeners: Set<ChannelBoardListener>;
}

function registry(): Registry {
	const host = globalThis as Record<symbol, unknown>;
	let reg = host[REGISTRY_KEY] as Registry | undefined;
	if (!reg) {
		reg = { listeners: new Set<ChannelBoardListener>() };
		host[REGISTRY_KEY] = reg;
	}
	return reg;
}

let lastStamp = 0;

/** Millisecond stamp that never repeats within this process, so events emitted in one tick keep their order. */
function nextStamp(): number {
	lastStamp = Math.max(Date.now(), lastStamp + 1);
	return lastStamp;
}

/** Event id `<ms 13-digit>-<pid>-<random hex>`: unique across processes and sorting by emit order within one. */
function nextId(): string {
	return `${String(nextStamp()).padStart(13, "0")}-${process.pid}-${crypto.randomBytes(4).toString("hex")}`;
}

/** Register a listener for personal-channel board events. Returns an unsubscribe callback. */
export function onChannelBoardEvent(listener: ChannelBoardListener): () => void {
	const reg = registry();
	reg.listeners.add(listener);
	return () => {
		reg.listeners.delete(listener);
	};
}

/** Deliver a personal-channel board event to every listener, in registration order, before returning. A failing listener is logged and the rest still run. */
export function emitChannelBoardEvent(e: ChannelBoardEvent): void {
	const reg = registry();
	if (reg.listeners.size === 0) {
		console.warn(`[m365:channel-hooks] ${e.type} dropped: no listener`);
		return;
	}
	const delivery: ChannelBoardDelivery = { ...e, id: nextId() };
	for (const listener of reg.listeners) {
		try {
			listener(delivery);
		} catch (err) {
			const msg = err instanceof Error ? err.message : String(err);
			console.warn(`[m365:channel-hooks] ${e.type} listener failed: ${msg}`);
		}
	}
}
