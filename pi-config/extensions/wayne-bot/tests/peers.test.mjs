/**
 * U24, U25: the HomeBinding peer registry — writePeer's exact atomic record in a 0700 dir, and
 * removePeer's pid guard that never deletes another pid's or unknown content.
 *
 *   node tests/peers.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-peers-"));
const envDir = mkdtempSync(join(tmpdir(), "wayne-bot-peers-env-"));
process.env.WAYNE_BOT_PEERS_DIR = envDir;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { peersDir, writePeer, removePeer } = await jiti.import("../bots/peers.ts");

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

try {
	await check("U24: writePeer writes the exact record by tmp+rename into a 0700 dir", () => {
		strictEqual(peersDir(), envDir, "$WAYNE_BOT_PEERS_DIR names the peers dir");

		// a pre-existing 0755 dir is tightened to 0700
		const dir = join(tmp, "u24");
		mkdirSync(dir, { recursive: true });
		chmodSync(dir, 0o755);
		strictEqual(statSync(dir).mode & 0o777, 0o755);
		const now = new Date("2026-12-08T10:00:11.000Z");
		const rec = writePeer({ slug: "a", name: "A" }, { pid: 4242, cwd: "/w/bots/a", sessionId: "019b1c2e", now }, dir);
		deepStrictEqual(rec, {
			slug: "a",
			name: "A",
			pid: 4242,
			peer: "agent://4242",
			cwd: "/w/bots/a",
			sessionId: "019b1c2e",
			updated_at: "2026-12-08T10:00:11.000Z",
		});
		strictEqual(statSync(dir).mode & 0o777, 0o700, "the dir is 0700");
		const file = join(dir, "a.json");
		strictEqual(readFileSync(file, "utf8"), `${JSON.stringify(rec)}\n`);
		deepStrictEqual(readdirSync(dir), ["a.json"], "no tmp file is left behind");

		// a dir that does not exist yet is created 0700
		const fresh = join(tmp, "u24-fresh");
		writePeer({ slug: "b", name: "B" }, { pid: process.pid, cwd: "/w/bots/b", sessionId: "s" }, fresh);
		strictEqual(statSync(fresh).mode & 0o777, 0o700, "a created dir is 0700");
	});

	await check("U25: removePeer removes only this pid's record, never another's or unknown content", () => {
		const dir = join(tmp, "u25");
		writePeer({ slug: "r", name: "R" }, { pid: 100, cwd: "/x", sessionId: "s" }, dir);
		const file = join(dir, "r.json");
		strictEqual(removePeer("never", 100, dir), false, "a slug with no file is false");

		const before = readFileSync(file);
		strictEqual(removePeer("r", 101, dir), false, "another pid's record is not removed");
		ok(readFileSync(file).equals(before), "the other pid's file is byte-equal");

		const text = readFileSync(file, "utf8");
		writeFileSync(file, "{ not json");
		strictEqual(removePeer("r", 100, dir), false, "a corrupt record is not removed");
		strictEqual(existsSync(file), true, "the corrupt file is kept");

		writeFileSync(file, text);
		strictEqual(removePeer("r", 100, dir), true, "this pid's record is removed");
		strictEqual(existsSync(file), false);
		strictEqual(removePeer("r", 100, dir), false, "the now-missing file is false");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
	rmSync(envDir, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
