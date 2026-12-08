/**
 * HomeBinding peer registry: a bound home session publishes `<peersDir>/<slug>.json` so bot agents
 * can find each other's live `agent://<pid>` address. Writes are atomic (tmp file + rename) into a
 * 0700 dir; removal is pid-guarded, so a session never deletes another session's record.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { BotProfile } from "./registry.ts";

export interface PeerRecord {
	slug: string;
	name: string;
	pid: number;
	peer: string;
	cwd: string;
	sessionId: string;
	updated_at: string;
}

/** The peer registry dir: `$WAYNE_BOT_PEERS_DIR`, else `/tmp/wayne-bot-peers`. */
export function peersDir(): string {
	return process.env.WAYNE_BOT_PEERS_DIR ?? "/tmp/wayne-bot-peers";
}

/**
 * Publish `bot`'s peer record as `<dir>/<slug>.json` by tmp file + rename, so a reader never sees
 * half a record. Creates the dir 0700 and tightens an existing one (e.g. today's 0755). A `dir`
 * that is not a real directory owned by this process (e.g. a symlink, or another uid's dir) is
 * refused; the tmp path is removed first (a planted symlink goes away, its target untouched) and
 * re-created exclusively (`wx`).
 */
export function writePeer(
	bot: Pick<BotProfile, "slug" | "name">,
	o: { pid: number; cwd: string; sessionId: string; now?: Date },
	dir: string = peersDir(),
): PeerRecord {
	const record: PeerRecord = {
		slug: bot.slug,
		name: bot.name,
		pid: o.pid,
		peer: `agent://${o.pid}`,
		cwd: o.cwd,
		sessionId: o.sessionId,
		updated_at: (o.now ?? new Date()).toISOString(),
	};
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	const st = fs.lstatSync(dir);
	if (!st.isDirectory() || st.uid !== process.geteuid()) {
		throw new Error(
			`peers dir ${dir} is not a directory owned by this process (isDirectory=${st.isDirectory()}, uid=${st.uid}, euid=${process.geteuid()})`,
		);
	}
	fs.chmodSync(dir, 0o700);
	const file = path.join(dir, `${bot.slug}.json`);
	const tmp = path.join(dir, `.${bot.slug}.${o.pid}.tmp`);
	fs.rmSync(tmp, { force: true }); // removes a planted symlink itself, never its target
	fs.writeFileSync(tmp, `${JSON.stringify(record)}\n`, { flag: "wx" });
	fs.renameSync(tmp, file);
	return record;
}

/**
 * Remove `<dir>/<slug>.json` only when its record names this `pid`; `true` when it removed the
 * file. A missing file, another pid's record or corrupt content is `false` — unknown content is
 * never deleted. Any other failure propagates to the caller.
 */
export function removePeer(slug: string, pid: number, dir: string = peersDir()): boolean {
	const file = path.join(dir, `${slug}.json`);
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw e;
	}
	try {
		if (JSON.parse(text).pid !== pid) return false;
	} catch {
		return false;
	}
	fs.unlinkSync(file);
	return true;
}
