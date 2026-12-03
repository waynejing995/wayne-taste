/**
 * Early peer disconnect / EPIPE on a watch lease socket (teams/watch.ts::bind): an unhandled socket error
 * must not crash the host session, must not close the listening lease server, and subsequent queries must
 * still receive the original WatchOwner record.
 *
 *   node tests/watch-bind-epipe.test.mjs
 */
import { deepStrictEqual, ok } from "node:assert/strict";
import { createHash } from "node:crypto";
import * as net from "node:net";
import { claim, listOwners } from "../teams/watch.ts";

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.message}`);
	}
}

const chatId = `19:bind-epipe-${process.pid}-${Date.now()}@thread.v2`;
const sockName = `\0pi-teams-watch:${process.getuid?.() ?? 0}:${createHash("sha1").update(chatId).digest("hex")}`;
const ownerRecord = (sessionId) => ({
	chatId,
	label: "bind-epipe-test",
	pid: process.pid,
	sessionId,
	cwd: "/tmp",
	since: "2026-12-03T00:00:00.000Z",
});

await check("EPIPE on accepted watch socket does not crash or close the lease server", async () => {
	const claimed = await claim(ownerRecord("epipe-holder"));
	ok("lease" in claimed, "initial claim should obtain a lease");
	const { lease } = claimed;

	try {
		// Deterministic EPIPE emitted on the accepted server-side socket.
		await new Promise((resolve) => {
			const s = net.connect(sockName);
			s.on("error", () => {});
			lease.once("connection", (c) => {
				c.emit("error", Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
				s.destroy();
				resolve();
			});
		});

		// Subsequent query / claim still receives the original WatchOwner record.
		const challenger = await claim(ownerRecord("challenger"));
		ok("owner" in challenger, "subsequent claim must see the existing owner, not re-bind");
		deepStrictEqual(challenger.owner, ownerRecord("epipe-holder"));

		const listed = (await listOwners()).filter((o) => o.chatId === chatId);
		deepStrictEqual(listed, [ownerRecord("epipe-holder")]);
	} finally {
		await new Promise((r) => lease.close(r));
	}

	const afterClose = (await listOwners()).filter((o) => o.chatId === chatId);
	deepStrictEqual(afterClose, []);
});

console.log(failed === 0 ? "\nall ok" : `\nFAIL ${failed}`);
process.exit(failed ? 1 : 0);
