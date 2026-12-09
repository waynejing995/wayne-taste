/**
 * Versioned per-inbox GitHub poll cursor stored in cursor `github` on the state database.
 */
import { getCursor, putCursor } from "../../../state/cursors.ts";
import { stateDbPath } from "../../../state/db.ts";
import { InboxError } from "../ledger.ts";
import type { InboxStore } from "../store.ts";

export interface GithubCursor {
	version: 1;
	prs: Record<string, string>;
	notifications?: string;
	events: Record<string, string>;
}

function isStringMap(v: unknown): v is Record<string, string> {
	if (typeof v !== "object" || v === null || Array.isArray(v)) return false;
	return Object.values(v).every((item) => typeof item === "string");
}

/** Validate a parsed GitHub cursor value. Throws InboxError naming `where` when invalid. */
export function validateGithubCursor(parsed: unknown, where: string): GithubCursor {
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new InboxError(`${where}: expected a JSON object`);
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.version !== 1) {
		throw new InboxError(`${where}: unsupported cursor version ${JSON.stringify(obj.version)}, expected 1`);
	}
	if (!isStringMap(obj.prs)) {
		throw new InboxError(`${where}: prs must be an object mapping strings to strings`);
	}
	if (!isStringMap(obj.events)) {
		throw new InboxError(`${where}: events must be an object mapping strings to strings`);
	}
	if (obj.notifications !== undefined && typeof obj.notifications !== "string") {
		throw new InboxError(`${where}: notifications must be a string`);
	}
	const out: GithubCursor = {
		version: 1,
		prs: { ...obj.prs },
		events: { ...obj.events },
	};
	if (obj.notifications !== undefined) out.notifications = obj.notifications;
	return out;
}

/** Read GitHub cursor. Missing cursor -> empty v1 cursor; malformed -> InboxError naming the source. */
export function readCursor(store: InboxStore): GithubCursor {
	const raw = getCursor<unknown>(store, "github");
	if (raw === undefined) return { version: 1, prs: {}, events: {} };
	return validateGithubCursor(raw, `cursor github in ${stateDbPath(store.root)}`);
}

/** Store the GitHub cursor in the state database in one transaction. */
export function writeCursor(store: InboxStore, cursor: GithubCursor): void {
	const out: GithubCursor = {
		version: 1,
		prs: { ...cursor.prs },
		events: { ...cursor.events },
	};
	if (cursor.notifications !== undefined) out.notifications = cursor.notifications;
	putCursor(store, "github", out);
}
