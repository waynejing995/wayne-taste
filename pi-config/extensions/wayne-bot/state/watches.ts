/**
 * Agent watches on the shared state database, partitioned by `bot_slug`. This module owns all `agent_watches` SQL
 * and the one-time import of `agent_watch` from `rules.yaml` through `AGENTS_KIND`.
 */
import { existsSync } from "node:fs";
import type { AgentEntry } from "../inbox/cli/agents.ts";
import { InboxError, readRulesFile } from "../inbox/cli/ledger.ts";
import type { InboxStore } from "../inbox/cli/store.ts";
import { withBotRead, withBotWrite } from "./db.ts";
import { isImported, registerKind, type KindSpec } from "./legacy-import.ts";

/** Maps a driver failure on the state database (a StateError with the driver's message) to an InboxError. */
function mapped<T>(f: () => T): T {
	try {
		return f();
	} catch (e) {
		if (e instanceof InboxError) throw e;
		throw new InboxError(e instanceof Error ? e.message : String(e));
	}
}

function readLegacyAgents(store: InboxStore): AgentEntry[] {
	const file = store.file("rules.yaml");
	if (!existsSync(file)) return [];
	const items = readRulesFile(store).agent_watch ?? [];
	if (!Array.isArray(items)) throw new InboxError(`${file}: \`agent_watch\` must be a list`);
	return items as AgentEntry[];
}

/** The one-time import of `agent_watch` from `rules.yaml` into `agent_watches`, keeping list order and legacy fields. */
export const AGENTS_KIND: KindSpec<AgentEntry[]> = {
	kind: "agents",
	locks: ["rules.yaml.lock"],
	sources: ["rules.yaml"],
	read: readLegacyAgents,
	insert: (db, store, payload) => {
		const st = db.prepare("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, ?, ?)");
		payload.forEach((entry, i) => {
			st.run(store.slug, String(entry.name), i, JSON.stringify(entry));
		});
		return { agents: payload.length };
	},
	rules: (doc) => ({ lifted: doc.delete("agent_watch") ? ["agent_watch"] : [] }),
};

registerKind(AGENTS_KIND);

function nothingToRead(store: InboxStore): boolean {
	if (AGENTS_KIND.sources.some((name) => existsSync(store.file(name)))) return false;
	return !isImported(store, "agents");
}

/** All agent watches of this bot in list order; `[]` when none were imported or written. */
export function listAgentWatches(store: InboxStore): AgentEntry[] {
	return mapped(() => {
		if (nothingToRead(store)) return [];
		return withBotRead(store, [], (db) =>
			db
				.prepare("SELECT body FROM agent_watches WHERE bot_slug = ? ORDER BY ord")
				.all(store.slug)
				.map((r) => JSON.parse(String(r.body)) as AgentEntry),
		);
	});
}

/** Upserts one agent watch for this bot; `append` moves an existing entry to the end (`ord = MAX + 1`). */
export function putAgentWatch(store: InboxStore, entry: AgentEntry, opts?: { append?: boolean }): void {
	const body = JSON.stringify(entry);
	const name = String(entry.name);
	const conflict = opts?.append
		? "ON CONFLICT(bot_slug, name) DO UPDATE SET ord = excluded.ord, body = excluded.body"
		: "ON CONFLICT(bot_slug, name) DO UPDATE SET body = excluded.body";
	mapped(() =>
		withBotWrite(store, (db) => {
			db.prepare(
				`INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, COALESCE((SELECT MAX(ord) + 1 FROM agent_watches WHERE bot_slug = ?), 0), ?) ${conflict}`,
			).run(store.slug, name, store.slug, body);
		}),
	);
}

/**
 * Deletes the watch `name` for this bot. When `since` is given, deletes only if the stored entry's `since` equals it.
 * Returns whether a row was deleted.
 */
export function removeAgentWatch(store: InboxStore, name: string, since?: string): boolean {
	return mapped(() =>
		withBotWrite(store, (db) => {
			const r =
				since !== undefined
					? db.prepare("DELETE FROM agent_watches WHERE bot_slug = ? AND name = ? AND json_extract(body, '$.since') = ?").run(store.slug, name, since)
					: db.prepare("DELETE FROM agent_watches WHERE bot_slug = ? AND name = ?").run(store.slug, name);
			return r.changes > 0;
		}),
	);
}

/** Replaces all agent watches of this bot in one transaction, preserving list order via `ord`. */
export function replaceAgentWatches(store: InboxStore, entries: AgentEntry[]): void {
	mapped(() =>
		withBotWrite(store, (db) => {
			db.prepare("DELETE FROM agent_watches WHERE bot_slug = ?").run(store.slug);
			const st = db.prepare("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (?, ?, ?, ?)");
			entries.forEach((entry, i) => {
				st.run(store.slug, String(entry.name), i, JSON.stringify(entry));
			});
		}),
	);
}
