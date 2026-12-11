/**
 * Where inbox delivery keeps its state, shared by every harness that delivers inbox cards (the bot's home session,
 * the MCP server's channel): the ledger, the delivery cursor, and the lease that lets only one of them deliver.
 */
import * as path from "node:path";
import type { Row } from "./card.ts";
import { getCursor, putCursor } from "../state/cursors.ts";
import { stateDbPath } from "../state/db.ts";
import { readLive } from "../state/rows.ts";
import { BIN_DIR } from "./cli/jobs.ts";
import type { InboxStore } from "./cli/store.ts";

/** The `wb` launcher; every card names the inbox command built on it (`${LAUNCHER} inbox`, with `--bot <slug>` on a bot home). */
export const LAUNCHER = path.join(BIN_DIR, "wb");
export const PUSHED = new Set(["notify", "do"]);

export function readRows(store: InboxStore): Row[] {
	return readLive(store);
}

export function readCursor(store: InboxStore): number | null {
	const n = getCursor<number>(store, "session-push");
	if (n === undefined) return null;
	if (typeof n !== "number" || !Number.isInteger(n) || n < 0) throw new Error(`cursor session-push in ${stateDbPath(store.root)} does not hold a row id`);
	return n;
}

export function writeCursor(store: InboxStore, id: number): void {
	putCursor(store, "session-push", id);
}

