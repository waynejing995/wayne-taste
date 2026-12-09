/**
 * Runtime cursors on the shared state database, partitioned by `bot_slug`. This module owns all `cursors` SQL and
 * the one-time import of the six legacy cursor files through `CURSORS_KIND`.
 */
import { existsSync, readFileSync } from "node:fs";
import { validateGithubCursor } from "../inbox/cli/github/cursor.ts";
import { InboxError, stamp } from "../inbox/cli/ledger.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import { withBotRead, withBotWrite } from "./db.ts";
import { isImported, isMovedLine, registerKind, type KindSpec } from "./legacy-import.ts";

export type CursorName = "observed" | "agent-events" | "agent-said" | "github" | "github-prs-seed" | "session-push";

type CursorEntry = [CursorName, unknown];

/** Maps a driver failure on the state database (a StateError with the driver's message) to an InboxError. */
function mapped<T>(f: () => T): T {
	try {
		return f();
	} catch (e) {
		if (e instanceof InboxError) throw e;
		throw new InboxError(e instanceof Error ? e.message : String(e));
	}
}

function readLegacyFile(store: InboxStore, rel: string): { file: string; text: string } | undefined {
	const file = store.file(rel);
	if (!existsSync(file)) return undefined;
	const text = readFileSync(file, "utf8");
	if (isMovedLine(text.split("\n", 1)[0] ?? "")) return undefined;
	return { file, text };
}

function parseLegacyJson(file: string, text: string): unknown {
	try {
		return JSON.parse(text);
	} catch (e) {
		throw new InboxError(`${file}: ${(e as Error).message}`);
	}
}

function readLegacyCursors(store: InboxStore): CursorEntry[] {
	const entries: CursorEntry[] = [];
	const jsonCursors: Array<[string, CursorName]> = [
		["cursors/agents.json", "observed"],
		["cursors/agent-events.json", "agent-events"],
		["cursors/agent-said.json", "agent-said"],
	];
	for (const [rel, name] of jsonCursors) {
		const hit = readLegacyFile(store, rel);
		if (hit) entries.push([name, parseLegacyJson(hit.file, hit.text)]);
	}
	const gh = readLegacyFile(store, "cursors/github.json");
	if (gh) entries.push(["github", validateGithubCursor(parseLegacyJson(gh.file, gh.text), gh.file)]);

	const seed = readLegacyFile(store, "cursors/github-prs.since");
	if (seed) {
		const trimmed = seed.text.trim();
		if (trimmed !== "") entries.push(["github-prs-seed", trimmed]);
	}
	const push = readLegacyFile(store, "cursors/session-push.id");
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
	sources: [
		"cursors/agents.json",
		"cursors/agent-events.json",
		"cursors/agent-said.json",
		"cursors/github.json",
		"cursors/github-prs.since",
		"cursors/session-push.id",
	],
	read: readLegacyCursors,
	insert: (db, store, payload) => {
		const now = stamp(new Date(), true);
		const st = db.prepare("INSERT INTO cursors (bot_slug, name, value, updated_at) VALUES (?, ?, ?, ?)");
		for (const [name, value] of payload) st.run(store.slug, name, JSON.stringify(value), now);
		return { cursors: payload.length };
	},
};

registerKind(CURSORS_KIND);

function nothingToRead(store: InboxStore): boolean {
	if (CURSORS_KIND.sources.some((name) => existsSync(store.file(name)))) return false;
	return !isImported(store, "cursors");
}

/** Reads one cursor for this bot, or `undefined` when absent. Runs the one-time import first when needed. */
export function getCursor<T>(store: InboxStore, name: CursorName): T | undefined {
	return mapped(() => {
		if (nothingToRead(store)) return undefined;
		return withBotRead(store, undefined, (db) => {
			const row = db.prepare("SELECT value FROM cursors WHERE bot_slug = ? AND name = ?").get(store.slug, name);
			return row === undefined ? undefined : (JSON.parse(String(row.value)) as T);
		});
	});
}

/** Stores `value` as JSON for this bot's `name` cursor in one write transaction. */
export function putCursor<T>(store: InboxStore, name: CursorName, value: T): void {
	const json = JSON.stringify(value);
	const now = stamp(new Date(), true);
	mapped(() =>
		withBotWrite(store, (db) => {
			db.prepare(
				"INSERT INTO cursors (bot_slug, name, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT(bot_slug, name) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
			).run(store.slug, name, json, now);
		}),
	);
}
