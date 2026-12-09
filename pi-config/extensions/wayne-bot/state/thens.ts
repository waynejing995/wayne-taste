/**
 * Deferred actions (`thens`) on the shared state database, partitioned by `bot_slug`. This module owns all `thens`
 * SQL and the one-time import of `thens.json` through `THENS_KIND`.
 */
import { existsSync, readFileSync } from "node:fs";
import { InboxError } from "../inbox/cli/ledger.ts";
import type { SqliteDb } from "../inbox/cli/sqlite.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import type { Then } from "../inbox/cli/thens.ts";
import { withBotRead, withBotWrite } from "./db.ts";
import { isImported, isMovedLine, registerKind, type KindSpec } from "./legacy-import.ts";

/** Maps a driver failure on the state database (a StateError with the driver's message) to an InboxError. */
function mapped<T>(f: () => T): T {
	try {
		return f();
	} catch (e) {
		if (e instanceof InboxError) throw e;
		throw new InboxError(e instanceof Error ? e.message : String(e));
	}
}

function readLegacyThens(store: InboxStore): Then[] {
	const file = store.file("thens.json");
	if (!existsSync(file)) return [];
	const text = readFileSync(file, "utf8");
	if (isMovedLine(text.split("\n", 1)[0] ?? "")) return [];
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (e) {
		throw new InboxError(`${file}: ${(e as Error).message}`);
	}
	if (!Array.isArray(parsed)) throw new InboxError(`${file}: expected a JSON array`);
	return parsed as Then[];
}

/** The one-time import of a bot's legacy `thens.json` into `thens`, preserving file order via insertion `rowid`. */
export const THENS_KIND: KindSpec<Then[]> = {
	kind: "thens",
	locks: ["thens.json.lock"],
	sources: ["thens.json"],
	read: readLegacyThens,
	insert: (db, store, payload) => {
		const st = db.prepare("INSERT INTO thens (bot_slug, row_id, n, body) VALUES (?, ?, ?, ?)");
		for (const t of payload) st.run(store.slug, Number(t.row), t.n, JSON.stringify(t));
		return { thens: payload.length };
	},
};

registerKind(THENS_KIND);

function nothingToRead(store: InboxStore): boolean {
	if (THENS_KIND.sources.some((name) => existsSync(store.file(name)))) return false;
	return !isImported(store, "thens");
}

function selectThens(db: SqliteDb, store: InboxStore): Then[] {
	return db
		.prepare("SELECT body FROM thens WHERE bot_slug = ? ORDER BY rowid")
		.all(store.slug)
		.map((r) => JSON.parse(String(r.body)) as Then);
}

/** All then-actions of this bot in insertion order; `[]` when none were imported or written. */
export function listThens(store: InboxStore): Then[] {
	return mapped(() => {
		if (nothingToRead(store)) return [];
		return withBotRead(store, [], (db) => selectThens(db, store));
	});
}

/** Replaces this bot's then-actions in one transaction after applying `change` to the current list. */
export function saveThens(store: InboxStore, change: (all: Then[]) => void): void {
	mapped(() =>
		withBotWrite(store, (db) => {
			const all = selectThens(db, store);
			change(all);
			db.prepare("DELETE FROM thens WHERE bot_slug = ?").run(store.slug);
			const st = db.prepare("INSERT INTO thens (bot_slug, row_id, n, body) VALUES (?, ?, ?, ?)");
			for (const t of all) st.run(store.slug, Number(t.row), t.n, JSON.stringify(t));
		}),
	);
}
