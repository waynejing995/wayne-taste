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
await check("U12: listenBell destroys a client that streams 1 MiB with no newline; onRing never called", async () => {
		let rings = 0;
		const server = await listenBell("flood", () => {
			rings++;
			return { state: "delivered", delivered: [] };
		});
		let sock;
		try {
			sock = net.connect(bellName("flood"));
			const closed = new Promise((resolve) => {
				sock.on("close", resolve);
				sock.on("error", () => {});
			});
			const chunk = "A".repeat(64 * 1024);
			for (let i = 0; i < 16; i++) sock.write(chunk);
			const gaveUp = new Promise((_, reject) => {
				setTimeout(() => reject(new Error("flood client still connected after 4000 ms")), 4000).unref();
			});
			await Promise.race([closed, gaveUp]);
			await new Promise((resolve) => setTimeout(resolve, 100));
			strictEqual(rings, 0, `onRing must never fire for an oversized flood, fired ${rings} times`);
		} finally {
			sock?.destroy();
			await closeServer(server);
		}
	});

	await check("U12: listenBell destroys a silent client within ~2500 ms; onRing never called", async () => {
		let rings = 0;
		const server = await listenBell("quiet", () => {
			rings++;
			return { state: "idle-empty", delivered: [] };
		});
		let sock;
		try {
			const started = Date.now();
			sock = net.connect(bellName("quiet"));
			const closed = new Promise((resolve) => {
				sock.on("close", resolve);
				sock.on("error", () => {});
			});
			const gaveUp = new Promise((_, reject) => {
				setTimeout(() => reject(new Error("silent client still connected after 4000 ms")), 4000).unref();
			});
			await Promise.race([closed, gaveUp]);
			const elapsed = Date.now() - started;
			ok(elapsed < 2500, `expected disconnect within 2500 ms, took ${elapsed} ms`);
			ok(elapsed >= 1500, `disconnect too fast (${elapsed} ms); expected the 2000 ms connection timeout`);
			strictEqual(rings, 0, `onRing must never fire for a silent client, fired ${rings} times`);
		} finally {
			sock?.destroy();
			await closeServer(server);
		}
	});
	await check("U12: listenBell destroys a 66-byte multibyte line (33 × 2-byte é + \n); onRing never called", async () => {
		let rings = 0;
		const server = await listenBell("accent", () => {
			rings++;
			return { state: "delivered", delivered: [] };
		});
		let sock;
		try {
			sock = net.connect(bellName("accent"));
			sock.on("data", () => {}); // consume any reply so FIN processing completes
			const closed = new Promise((resolve) => {
				sock.on("close", resolve);
				sock.on("error", () => {});
			});
			sock.write("é".repeat(33) + "\n");
			const gaveUp = new Promise((_, reject) => {
				setTimeout(() => reject(new Error("multibyte client still connected after 4000 ms")), 4000).unref();
			});
			await Promise.race([closed, gaveUp]);
			await new Promise((resolve) => setTimeout(resolve, 100));
			strictEqual(rings, 0, `onRing must never fire for a 66-byte multibyte flood, fired ${rings} times`);
		} finally {
			sock?.destroy();
			await closeServer(server);
		}
	});

	await check("U12: listenBell accepts a line of exactly 64 bytes before the newline", async () => {
		let rings = 0;
		const server = await listenBell("edge64", () => {
			rings++;
			return { state: "delivered", delivered: [1] };
		});
		let sock;
		try {
			sock = net.connect(bellName("edge64"));
			sock.on("data", () => {}); // consume the reply so FIN processing completes
			const closed = new Promise((resolve) => {
				sock.on("close", resolve);
				sock.on("error", () => {});
			});
			sock.write("a".repeat(64) + "\n");
			const gaveUp = new Promise((_, reject) => {
				setTimeout(() => reject(new Error("64-byte client still connected after 4000 ms")), 4000).unref();
			});
			await Promise.race([closed, gaveUp]);
			strictEqual(rings, 1, `a 64-byte line must be accepted, onRing fired ${rings} times`);
		} finally {
			sock?.destroy();
			await closeServer(server);
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
