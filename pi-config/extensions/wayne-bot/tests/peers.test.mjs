/**
 * U24, U25: the HomeBinding peer registry — writePeer's exact atomic record in a 0700 dir, and
 * removePeer's pid guard that never deletes another pid's or unknown content.
 * S3: writePeer refuses a peers dir that is a symlink or owned by another uid, and removes a
 * planted symlink at the tmp path without following it.
 *
 *   node tests/peers.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { chmodSync, chownSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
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
class Skip extends Error {}
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		if (e instanceof Skip) {
			console.log(`SKIP ${label}: ${e.message}`);
			return;
		}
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

	await check("S3: a symlinked peers dir is refused", () => {
		const target = join(tmp, "s3-link-target");
		mkdirSync(target);
		const link = join(tmp, "s3-link");
		symlinkSync(target, link);
		throws(() => writePeer({ slug: "a", name: "A" }, { pid: 4242, cwd: "/w", sessionId: "s" }, link), /peers dir .* is not a directory owned by this process/);
		deepStrictEqual(readdirSync(target), [], "nothing was written through the symlink");
	});

	await check("S3: a peers dir owned by another uid is refused (root only)", () => {
		if (process.geteuid() !== 0) throw new Skip("not root, so chown to another uid is impossible");
		const dir = join(tmp, "s3-other-uid");
		mkdirSync(dir);
		try {
			chownSync(dir, 1, 1);
		} catch (e) {
			if (e.code !== "EINVAL") throw e;
			throw new Skip("no other uid is mapped here (e.g. unshare -rn); the fixture is impossible");
		}
		try {
			throws(() => writePeer({ slug: "a", name: "A" }, { pid: 4242, cwd: "/w", sessionId: "s" }, dir), /peers dir .* is not a directory owned by this process/);
			deepStrictEqual(readdirSync(dir), [], "nothing was written into the foreign-uid dir");
		} finally {
			chownSync(dir, process.geteuid(), process.getgid());
		}
	});

	await check("S3: a planted symlink at the tmp path is removed, its target untouched", () => {
		const dir = join(tmp, "s3-tmp-link");
		mkdirSync(dir);
		const victim = join(tmp, "s3-victim");
		writeFileSync(victim, "do not touch\n");
		symlinkSync(victim, join(dir, ".x.4242.tmp"));
		writePeer({ slug: "x", name: "X" }, { pid: 4242, cwd: "/w", sessionId: "s" }, dir);
		strictEqual(readFileSync(victim, "utf8"), "do not touch\n", "the symlink target is unchanged");
		strictEqual(existsSync(join(dir, ".x.4242.tmp")), false, "the planted symlink is gone");
		strictEqual(existsSync(join(dir, "x.json")), true, "the record landed in the dir");
		deepStrictEqual(readdirSync(dir), ["x.json"], "no tmp file is left behind");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
	rmSync(envDir, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
