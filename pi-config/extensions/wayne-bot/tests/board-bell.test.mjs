/**
 * U11, U12: Per-bot wake doorbell (`board/bell.ts`) under `unshare -rn`.
 *
 * Tests `bellName`, `listenBell`, and `ringBell` across live replies, offline slugs,
 * distinct roots, server close, duplicate bind failure, handler error fallback,
 * timeout, and malformed replies.
 */
import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-bell-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.WAYNE_BOTS_DIR, { recursive: true });

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { bellName, listenBell, ringBell } = await jiti.import("../board/bell.ts");

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e?.stack ?? e}`);
	}
}

function closeServer(server) {
	return new Promise((resolve) => server.close(() => resolve()));
}

function listenRaw(name, onConnection) {
	const sockets = new Set();
	const server = net.createServer((c) => {
		sockets.add(c);
		c.on("close", () => sockets.delete(c));
		c.on("error", () => c.destroy());
		onConnection(c);
	});
	return new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(name, () => {
			server.unref();
			resolve({
				server,
				async closeAll() {
					for (const s of sockets) s.destroy();
					await closeServer(server);
				},
			});
		});
	});
}

try {
	await check("U11: bellName hashes realpath(root) when present and resolve(root) when absent", () => {
		const realDir = join(tmp, "real-bots");
		const linkDir = join(tmp, "link-bots");
		mkdirSync(realDir, { recursive: true });
		symlinkSync(realDir, linkDir);
		strictEqual(bellName("alfred", linkDir), bellName("alfred", realDir));

		const missingDir = join(tmp, "missing-a", "..", "missing-b");
		const resolvedDir = join(tmp, "missing-b");
		strictEqual(bellName("alfred", missingDir), bellName("alfred", resolvedDir));
		notStrictEqual(bellName("alfred", realDir), bellName("alfred", resolvedDir));
		ok(bellName("alfred").startsWith("\0wayne-board-wake:"));
	});

	await check("U11: listenBell answers ringBell; unbound slug, second root, and closed server are offline", async () => {
		const secondRoot = join(tmp, "second-bots");
		mkdirSync(secondRoot, { recursive: true });

		const server = await listenBell("alfred", () => ({ state: "delivered", delivered: [101, 102] }));
		try {
			const hit = await ringBell("alfred");
			deepStrictEqual(hit, { kind: "answered", reply: { state: "delivered", delivered: [101, 102] } });

			const unbound = await ringBell("trace-dev");
			deepStrictEqual(unbound, { kind: "offline" });

			const otherRoot = await ringBell("alfred", secondRoot);
			deepStrictEqual(otherRoot, { kind: "offline" });

			await rejects(
				() => listenBell("alfred", () => ({ state: "idle-empty", delivered: [] })),
				(err) => err instanceof Error && err.message.includes("alfred"),
			);
		} finally {
			await closeServer(server);
		}

		const afterClose = await ringBell("alfred");
		deepStrictEqual(afterClose, { kind: "offline" });
	});

	await check("U11: listenBell catches onRing error, logs to stderr, and replies busy", async () => {
		const origWrite = process.stderr.write.bind(process.stderr);
		let captured = "";
		process.stderr.write = (chunk, ...rest) => {
			captured += typeof chunk === "string" ? chunk : chunk.toString();
			return typeof rest[0] === "function" ? (rest[0](), true) : true;
		};
		const server = await listenBell("errbot", () => {
			throw new Error("boom");
		});
		try {
			const res = await ringBell("errbot");
			deepStrictEqual(res, { kind: "answered", reply: { state: "busy", delivered: [] } });
			ok(captured.includes("errbot") && captured.includes("boom"), `expected stderr log, got: ${captured}`);
		} finally {
			process.stderr.write = origWrite;
			await closeServer(server);
		}
	});

	await check("U12: ringBell times out on silent server in ~1000 ms (< 2500 ms)", async () => {
		const raw = await listenRaw(bellName("silent"), () => {
			// Accept and intentionally never reply.
		});
		try {
			const started = Date.now();
			const res = await ringBell("silent");
			const elapsed = Date.now() - started;
			strictEqual(res.kind, "no-answer");
			ok(res.reason.includes("timed out"), `expected 'timed out' in reason, got: ${res.reason}`);
			ok(elapsed >= 900 && elapsed < 2500, `expected timeout around 1000 ms (< 2500 ms), got ${elapsed} ms`);
		} finally {
			await raw.closeAll();
		}
	});

	await check("U12: ringBell reports no-answer with bad reply on malformed or invalid payloads", async () => {
		for (const payload of ["nope\n", '{"state":"unknown","delivered":[]}\n', '{"state":"delivered","delivered":[1.5]}\n']) {
			const raw = await listenRaw(bellName("bad"), (c) => {
				c.once("data", () => c.end(payload));
			});
			try {
				const res = await ringBell("bad");
				strictEqual(res.kind, "no-answer");
				ok(res.reason.includes("bad reply"), `expected 'bad reply' in reason for ${JSON.stringify(payload)}, got: ${res.reason}`);
			} finally {
				await raw.closeAll();
			}
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
