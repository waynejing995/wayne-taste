/**
 * Versioned per-inbox GitHub poll cursor stored at `cursors/github.json`.
 */
import * as fs from "node:fs";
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

/** Read `cursors/github.json`. Missing file -> empty v1 cursor; malformed -> InboxError naming the file. */
export function readCursor(store: InboxStore): GithubCursor {
	const file = store.file("cursors", "github.json");
	let raw: string;
	try {
		raw = fs.readFileSync(file, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { version: 1, prs: {}, events: {} };
		throw new InboxError(`${file}: ${(e as Error).message}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch (e) {
		throw new InboxError(`${file}: ${(e as Error).message}`);
	}
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
		throw new InboxError(`${file}: expected a JSON object`);
	}
	const obj = parsed as Record<string, unknown>;
	if (obj.version !== 1) {
		throw new InboxError(`${file}: unsupported cursor version ${JSON.stringify(obj.version)}, expected 1`);
	}
	if (!isStringMap(obj.prs)) {
		throw new InboxError(`${file}: prs must be an object mapping strings to strings`);
	}
	if (!isStringMap(obj.events)) {
		throw new InboxError(`${file}: events must be an object mapping strings to strings`);
	}
	if (obj.notifications !== undefined && typeof obj.notifications !== "string") {
		throw new InboxError(`${file}: notifications must be a string`);
	}
	const out: GithubCursor = {
		version: 1,
		prs: { ...obj.prs },
		events: { ...obj.events },
	};
	if (obj.notifications !== undefined) out.notifications = obj.notifications;
	return out;
}

/** Atomically write `cursors/github.json` via `cursors/.github.json.<pid>.tmp`. */
export function writeCursor(store: InboxStore, cursor: GithubCursor): void {
	const dir = store.file("cursors");
	fs.mkdirSync(dir, { recursive: true });
	const file = store.file("cursors", "github.json");
	const tmp = store.file("cursors", `.github.json.${process.pid}.tmp`);
	fs.writeFileSync(tmp, `${JSON.stringify(cursor, null, 2)}\n`);
	fs.renameSync(tmp, file);
}
