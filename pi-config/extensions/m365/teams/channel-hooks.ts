/**
 * Process-wide event registry for personal-channel board lifecycle hooks.
 *
 * Stored on `globalThis` via `Symbol.for` so separate module instances in the
 * same process share one listener set. Every event is written to an outbox
 * directory before delivery and removed once every registered listener has
 * resolved it, so an event survives a process stop between the emit and the
 * card write. Which listeners already resolved which file is tracked in memory
 * only: after a restart every listener is offered the pending files again
 * (at-least-once; card writes are idempotent), but within one process a file
 * is never re-delivered to a listener that already resolved it.
 */
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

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

interface Registry {
	listeners: Set<ChannelBoardListener>;
	/** Per pending outbox file, the listeners that already resolved it in this process; dropped with the file. */
	resolvedBy: Map<string, Set<ChannelBoardListener>>;
	/** The drain running now, or the last one that ran; each drain starts after the one before it settles. */
	draining?: Promise<void>;
	/** A drain scheduled to start after `draining` settles; concurrent requests join it. */
	queued?: Promise<void>;
}

function registry(): Registry {
	const host = globalThis as Record<symbol, unknown>;
	let reg = host[REGISTRY_KEY] as Registry | undefined;
	if (!reg) {
		reg = { listeners: new Set<ChannelBoardListener>(), resolvedBy: new Map() };
		host[REGISTRY_KEY] = reg;
	}
	return reg;
}

/** True once every currently registered listener has resolved the file, so it needs no retry. */
function allResolved(reg: Registry, record: Set<ChannelBoardListener>): boolean {
	for (const listener of reg.listeners) if (!record.has(listener)) return false;
	return true;
}

/** Removes a delivered file; another process delivering it first is not an error. */
function removeOutboxFile(file: string): void {
	try {
		fs.unlinkSync(file);
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
}

/** The outbox directory, created on first use; resolved per call so the env is read when used. */
function outboxDir(): string {
	const dir = path.join(process.env.WAYNE_INBOX_DIR ?? path.join(os.homedir(), ".wayne", "inbox"), "channel-board-outbox");
	fs.mkdirSync(dir, { recursive: true });
	return dir;
}

let lastStamp = 0;

/** Millisecond stamp that never repeats within this process, so events emitted in one tick keep their order. */
function nextStamp(): number {
	lastStamp = Math.max(Date.now(), lastStamp + 1);
	return lastStamp;
}

/** Writes the event as one file, temp + rename; the zero-padded time prefix makes names sort oldest first. */
function persist(e: ChannelBoardEvent): void {
	const dir = outboxDir();
	const name = `${String(nextStamp()).padStart(13, "0")}-${process.pid}-${crypto.randomBytes(4).toString("hex")}.json`;
	const tmp = path.join(dir, `${name}.tmp`);
	fs.writeFileSync(tmp, JSON.stringify(e));
	fs.renameSync(tmp, path.join(dir, name));
}

/**
 * Delivers pending files oldest first, offering each only to listeners that have not
 * resolved it yet in this process; a file is removed (with its record) once every
 * currently registered listener has resolved it. A listener that threw on a file is
 * not offered the files after it in this drain, so later events never overtake a
 * stuck one for that listener while the other listeners continue.
 */
async function drain(reg: Registry): Promise<void> {
	const dir = outboxDir();
	const names = fs.readdirSync(dir).filter((name) => name.endsWith(".json")).sort();
	const heldBack = new Set<ChannelBoardListener>();
	for (const name of names) {
		const file = path.join(dir, name);
		let record = reg.resolvedBy.get(name);
		const due = [...reg.listeners].filter((l) => !record?.has(l) && !heldBack.has(l));
		if (due.length === 0) {
			// With no listener a file is not delivered, so without a record it must not be removed either.
			if (record && allResolved(reg, record)) {
				reg.resolvedBy.delete(name);
				removeOutboxFile(file);
			}
			continue;
		}
		let e: ChannelBoardEvent;
		try {
			e = JSON.parse(fs.readFileSync(file, "utf8")) as ChannelBoardEvent;
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
			const msg = err instanceof Error ? err.message : String(err);
			console.warn(`[m365:channel-hooks] outbox file ${name} unreadable: ${msg}`);
			continue;
		}
		for (const listener of due) {
			try {
				await listener(e);
			} catch (err) {
				const msg = err instanceof Error ? err.message : String(err);
				console.warn(`[m365:channel-hooks] ${e.type} listener failed: ${msg}`);
				heldBack.add(listener);
				continue;
			}
			if (!record) {
				record = new Set();
				reg.resolvedBy.set(name, record);
			}
			record.add(listener);
		}
		if (record && allResolved(reg, record)) {
			reg.resolvedBy.delete(name);
			removeOutboxFile(file);
		}
	}
}

/**
 * Queues a drain behind the one in flight, so drains in this process never overlap; a request while one
 * is already queued joins it, because persist is synchronous and that drain sees every file written so far.
 */
function drainQueued(reg: Registry): Promise<void> {
	if (reg.queued) return reg.queued;
	const previous = reg.draining ?? Promise.resolve();
	// A failed drain already rejected its own caller; the next drain still runs.
	const queued = previous
		.catch(() => {})
		.then(() => {
			reg.draining = queued;
			reg.queued = undefined;
			return drain(reg);
		});
	reg.queued = queued;
	return queued;
}

/** Register a listener for personal-channel board events; pending events are replayed to it. Returns an unsubscribe callback. */
export function onChannelBoardEvent(listener: ChannelBoardListener): () => void {
	const reg = registry();
	reg.listeners.add(listener);
	void drainQueued(reg);
	return () => {
		reg.listeners.delete(listener);
		// With the listener gone, a file every remaining listener has already resolved needs no retry.
		for (const [name, record] of reg.resolvedBy) {
			if (!allResolved(reg, record)) continue;
			reg.resolvedBy.delete(name);
			removeOutboxFile(path.join(outboxDir(), name));
		}
	};
}

/** Persist a personal-channel board event, then deliver it; a listener failure keeps the event for a later retry. */
export async function emitChannelBoardEvent(e: ChannelBoardEvent): Promise<void> {
	persist(e);
	await drainQueued(registry());
}
