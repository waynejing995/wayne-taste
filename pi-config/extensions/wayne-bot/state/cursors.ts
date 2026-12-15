/**
 * Runtime cursors on the shared state database, partitioned by `bot_slug`. This module owns all `cursors` SQL and
 * the one-time import of the six legacy cursor files through `CURSORS_KIND`.
 */
import { validateGithubCursor } from "../inbox/cli/github/cursor.ts";
import { InboxError, stamp } from "../inbox/cli/ledger.ts";
import type { SqliteDb } from "../inbox/cli/sqlite.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import { inboxErrors, withBotWrite } from "./db.ts";
import { parseLegacyJson, readKind, readLegacyFile, registerKind, type KindSpec } from "./legacy-import.ts";

export type CursorName = "observed" | "agent-events" | "agent-said" | "github" | "github-prs-seed" | "session-push";

/** The legacy file of each cursor, store-relative. The four JSON cursors share one read and one export path. */
export const LEGACY_CURSOR_FILES: Record<CursorName, string> = {
	observed: "cursors/agents.json",
	"agent-events": "cursors/agent-events.json",
	"agent-said": "cursors/agent-said.json",
	github: "cursors/github.json",
	"github-prs-seed": "cursors/github-prs.since",
	"session-push": "cursors/session-push.id",
};

/** The cursors stored as JSON. The other two are plain text: a seed stamp and a row id. */
export const JSON_CURSORS = (Object.keys(LEGACY_CURSOR_FILES) as CursorName[]).filter((name) => name !== "github-prs-seed" && name !== "session-push");

type CursorEntry = [CursorName, unknown];

function readLegacyCursors(store: InboxStore): CursorEntry[] {
	const entries: CursorEntry[] = [];
	for (const name of JSON_CURSORS) {
		const hit = readLegacyFile(store, LEGACY_CURSOR_FILES[name]);
		if (!hit) continue;
		const parsed = parseLegacyJson(hit.file, hit.text);
		entries.push([name, name === "github" ? validateGithubCursor(parsed, hit.file) : parsed]);
	}

	const seed = readLegacyFile(store, LEGACY_CURSOR_FILES["github-prs-seed"]);
	if (seed) {
		const trimmed = seed.text.trim();
		if (trimmed !== "") entries.push(["github-prs-seed", trimmed]);
	}
	const push = readLegacyFile(store, LEGACY_CURSOR_FILES["session-push"]);
	if (push) {
		const raw = push.text.trim();
		const n = raw === "" ? Number.NaN : Number(raw);
		if (!Number.isInteger(n) || n < 0) throw new InboxError(`${push.file} does not hold a row id`);
		entries.push(["session-push", n]);
	}
	return entries;
}

/** The one-time import of a bot's live cursor files into `cursors`. Dead cursor files are excluded. */
export const CURSORS_KIND: KindSpec<CursorEntry[]> = {
	kind: "cursors",
	locks: ["cursors/agents.json.lock", "cursors/agent-said.json.lock"],
	sources: Object.values(LEGACY_CURSOR_FILES),
	read: readLegacyCursors,
	insert: (db, store, payload) => {
		const now = stamp(new Date(), true);
		const st = db.prepare("INSERT INTO cursors (bot_slug, name, value, updated_at) VALUES (?, ?, ?, ?)");
		for (const [name, value] of payload) st.run(store.slug, name, JSON.stringify(value), now);
		return { cursors: payload.length };
	},
};

registerKind(CURSORS_KIND);

/** Reads one cursor for this bot, or `undefined` when absent. Runs the one-time import first when needed. */
export function getCursor<T>(store: InboxStore, name: CursorName): T | undefined {
	return readKind(store, CURSORS_KIND, undefined, (db) => {
		const row = db.prepare("SELECT value FROM cursors WHERE bot_slug = ? AND name = ?").get(store.slug, name);
		return row === undefined ? undefined : (JSON.parse(String(row.value)) as T);
	});
}

/** Stores `value` as JSON for `(bot, name)` inside the caller's write transaction. */
export function putCursorTx<T>(db: SqliteDb, bot: string, name: CursorName, value: T, now = stamp(new Date(), true)): void {
	db.prepare(
		"INSERT INTO cursors (bot_slug, name, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(bot_slug, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
	).run(bot, name, JSON.stringify(value), now);
}

/** Stores `value` as JSON for this bot's `name` cursor in one write transaction. */
export function putCursor<T>(store: InboxStore, name: CursorName, value: T): void {
	const now = stamp(new Date(), true);
	inboxErrors(() => withBotWrite(store, (db) => putCursorTx(db, store.slug, name, value, now)));
}
