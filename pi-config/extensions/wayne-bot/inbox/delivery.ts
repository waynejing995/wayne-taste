/**
 * Where inbox delivery keeps its state, shared by every harness that delivers inbox cards (the bot's home session,
 * the MCP server's channel): the ledger, the delivery cursor, and the lease that lets only one of them deliver.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { parseLedger, type Row } from "./card.ts";
import { BIN_DIR } from "./cli/jobs.ts";
import type { InboxStore } from "./cli/store.ts";

/** The launcher the agent runs for `inbox set` / `inbox done`, named on every card. */
export const LAUNCHER = path.join(BIN_DIR, "inbox");
export const PUSHED = new Set(["notify", "do"]);

export function readRows(store: InboxStore): Row[] {
	const ledger = store.file("ledger.tsv");
	return fs.existsSync(ledger) ? parseLedger(fs.readFileSync(ledger, "utf8")) : [];
}

export function readCursor(store: InboxStore): number | null {
	const cursor = store.file("cursors", "session-push.id");
	if (!fs.existsSync(cursor)) return null;
	const n = Number(fs.readFileSync(cursor, "utf8").trim());
	if (!Number.isInteger(n) || n < 0) throw new Error(`${cursor} does not hold a row id`);
	return n;
}

export function writeCursor(store: InboxStore, id: number): void {
	const cursor = store.file("cursors", "session-push.id");
	fs.mkdirSync(path.dirname(cursor), { recursive: true });
	const tmp = `${cursor}.tmp`;
	fs.writeFileSync(tmp, `${id}\n`);
	fs.renameSync(tmp, cursor);
}

