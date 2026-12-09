/**
 * Deferred actions (`thens`) on the shared state database, partitioned by `bot_slug`. This module owns all `thens`
 * SQL and the one-time import of `thens.json` through `THENS_KIND`.
 */
import { InboxError } from "../inbox/cli/ledger.ts";
import type { SqliteDb } from "../inbox/cli/sqlite.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import type { Then } from "../inbox/cli/thens.ts";
import { inboxErrors, withBotWrite } from "./db.ts";
import { parseLegacyJson, readKind, readLegacyFile, registerKind, type KindSpec } from "./legacy-import.ts";

function readLegacyThens(store: InboxStore): Then[] {
	const hit = readLegacyFile(store, "thens.json");
	if (!hit) return [];
	const parsed = parseLegacyJson(hit.file, hit.text);
	if (!Array.isArray(parsed)) throw new InboxError(`${hit.file}: expected a JSON array`);
	return parsed as Then[];
}

function insertThens(db: SqliteDb, store: InboxStore, list: Then[]): void {
	const st = db.prepare("INSERT INTO thens (bot_slug, row_id, n, body) VALUES (?, ?, ?, ?)");
	for (const t of list) st.run(store.slug, Number(t.row), t.n, JSON.stringify(t));
}

/** The one-time import of a bot's legacy `thens.json` into `thens`, preserving file order via insertion `rowid`. */
export const THENS_KIND: KindSpec<Then[]> = {
	kind: "thens",
	locks: ["thens.json.lock"],
	sources: ["thens.json"],
	read: readLegacyThens,
	insert: (db, store, payload) => {
		insertThens(db, store, payload);
		return { thens: payload.length };
	},
};

registerKind(THENS_KIND);

function selectThens(db: SqliteDb, store: InboxStore): Then[] {
	return db
		.prepare("SELECT body FROM thens WHERE bot_slug = ? ORDER BY rowid")
		.all(store.slug)
		.map((r) => JSON.parse(String(r.body)) as Then);
}

/** All then-actions of this bot in insertion order; `[]` when none were imported or written. */
export function listThens(store: InboxStore): Then[] {
	return readKind(store, THENS_KIND, [], (db) => selectThens(db, store));
}

/** Replaces this bot's then-actions in one transaction after applying `change` to the current list. */
export function saveThens(store: InboxStore, change: (all: Then[]) => void): void {
	inboxErrors(() =>
		withBotWrite(store, (db) => {
			const all = selectThens(db, store);
			change(all);
			db.prepare("DELETE FROM thens WHERE bot_slug = ?").run(store.slug);
			insertThens(db, store, all);
		}),
	);
}
