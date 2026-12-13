/**
 * U15, U32: Daemon control socket protocol (`daemon/control.ts`) under `unshare -rn`.
 *
 * Tests `controlName`, `listenControl`, `ControlBusy`, and `callDaemon` across
 * status/tick requests, invalid/unknown requests, oversized lines, silent clients,
 * handler exceptions, duplicate binds, close+rebind, distinct roots, offline/timeouts,
 * and malformed server replies.
 */
import { deepStrictEqual, notStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import * as net from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-daemon-control-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });
mkdirSync(process.env.WAYNE_BOTS_DIR, { recursive: true });

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { ControlBusy, callDaemon, controlName, listenControl } = await jiti.import("../daemon/control.ts");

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

function sendRawLine(name, payload) {
	return new Promise((resolve, reject) => {
		const sock = net.connect(name, () => {
			sock.write(payload);
		});
		let body = "";
		sock.setEncoding("utf8");
		sock.on("data", (chunk) => {
			body += chunk;
		});
		sock.on("end", () => resolve({ closed: true, body }));
		sock.on("close", () => resolve({ closed: true, body }));
		sock.on("error", (e) => {
			if (e.code === "ECONNRESET" || e.code === "EPIPE") {
				resolve({ closed: true, body, reset: true });
			} else {
				reject(e);
			}
		});
	});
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
	await check("U15: listenControl serves status, tick with slug, and catches throwing handler", async () => {
		const root = join(tmp, "root-u15-happy");
		mkdirSync(root, { recursive: true });
		const seen = [];
		const statusReply = {
			ok: true,
			pid: 4242,
			startedAt: "2026-12-13T00:00:00.000Z",
			root,
			build: "test-build",
			bots: [{ slug: "a", state: "hosted" }],
			configErrors: [],
		};
		const server = await listenControl(root, (req) => {
			seen.push(req);
			if (req.cmd === "status") return statusReply;
			if (req.cmd === "tick" && req.slug === "boom") throw new Error("tick failed");
			return { ok: true, ticked: req.slug ? [req.slug] : [], standby: [] };
		});
		try {
			const s = await callDaemon(root, { cmd: "status" });
			deepStrictEqual(s, statusReply);

			const t = await callDaemon(root, { cmd: "tick", slug: "a" });
			deepStrictEqual(t, { ok: true, ticked: ["a"], standby: [] });
			deepStrictEqual(seen, [{ cmd: "status" }, { cmd: "tick", slug: "a" }]);

			const errReply = await callDaemon(root, { cmd: "tick", slug: "boom" });
			deepStrictEqual(errReply, { ok: false, error: "tick failed" });
		} finally {
			await closeServer(server);
		}
	});

	await check("U15: invalid JSON, non-object, unknown cmd, and non-string tick.slug return ok:false without calling handler", async () => {
		const root = join(tmp, "root-u15-invalid");
		mkdirSync(root, { recursive: true });
		let calls = 0;
		const server = await listenControl(root, () => {
			calls++;
			return { ok: true, ticked: [], standby: [] };
		});
		try {
			const name = controlName(root);
			for (const payload of [
				"{bad-json\n",
				"[]\n",
				"null\n",
				"123\n",
				'{"cmd":"unknown"}\n',
				'{"cmd":"tick","slug":123}\n',
			]) {
				const res = await sendRawLine(name, payload);
				const parsed = JSON.parse(res.body.trim());
				strictEqual(parsed.ok, false, `expected ok:false for ${payload.trim()}, got ${res.body}`);
				strictEqual(typeof parsed.error, "string");
				ok(parsed.error.length > 0);
			}
			strictEqual(calls, 0, `handler should not be called on invalid requests, got ${calls}`);
		} finally {
			await closeServer(server);
		}
	});

	await check("U15: 1025-byte line is closed with no reply; 1024 bytes before newline is accepted", async () => {
		const root = join(tmp, "root-u15-size");
		mkdirSync(root, { recursive: true });
		let calls = 0;
		const server = await listenControl(root, (req) => {
			calls++;
			return { ok: true, ticked: req.cmd === "tick" && req.slug ? [req.slug] : [], standby: [] };
		});
		try {
			const name = controlName(root);
			const overRes = await sendRawLine(name, `${"x".repeat(1025)}\n`);
			strictEqual(overRes.closed, true);
			strictEqual(overRes.body, "", `expected no reply for 1025-byte line, got: ${JSON.stringify(overRes.body)}`);
			strictEqual(calls, 0);

			const overNoNl = await sendRawLine(name, "y".repeat(1025));
			strictEqual(overNoNl.closed, true);
			strictEqual(overNoNl.body, "", `expected no reply for 1025 bytes without newline, got: ${JSON.stringify(overNoNl.body)}`);
			strictEqual(calls, 0);

			// Exactly 1024 bytes before '\n': valid JSON padded with spaces
			const base = '{"cmd":"tick","slug":"edge"}';
			const padded = base + " ".repeat(1024 - base.length) + "\n";
			strictEqual(Buffer.byteLength(padded) - 1, 1024);
			const edgeRes = await sendRawLine(name, padded);
			deepStrictEqual(JSON.parse(edgeRes.body.trim()), { ok: true, ticked: ["edge"], standby: [] });
			strictEqual(calls, 1);
		} finally {
			await closeServer(server);
		}
	});

	await check("U15: connection with no newline for 2 s is destroyed with no reply", async () => {
		const root = join(tmp, "root-u15-timeout");
		mkdirSync(root, { recursive: true });
		let calls = 0;
		const server = await listenControl(root, () => {
			calls++;
			return { ok: true, ticked: [], standby: [] };
		});
		let sock;
		try {
			const started = Date.now();
			sock = net.connect(controlName(root), () => {
				sock.write('{"cmd":"status"'); // deliberately no newline
			});
			let body = "";
			sock.setEncoding("utf8");
			sock.on("data", (chunk) => {
				body += chunk;
			});
			const closed = new Promise((resolve) => {
				sock.on("close", resolve);
				sock.on("error", () => {});
			});
			const gaveUp = new Promise((_, reject) => {
				setTimeout(() => reject(new Error("silent client still connected after 4000 ms")), 4000).unref();
			});
			await Promise.race([closed, gaveUp]);
			const elapsed = Date.now() - started;
			ok(elapsed >= 1500 && elapsed < 3000, `expected ~2000 ms disconnect, took ${elapsed} ms`);
			strictEqual(body, "");
			strictEqual(calls, 0);
		} finally {
			sock?.destroy();
			await closeServer(server);
		}
	});

	await check("U32: controlName resolves realpath/ENOENT; duplicate listenControl rejects ControlBusy; close allows rebind; distinct roots bind both; unbound is offline", async () => {
		const realRoot = join(tmp, "root-a");
		const linkRoot = join(tmp, "root-a-link");
		const otherRoot = join(tmp, "root-b");
		const missingA = join(tmp, "missing-x", "..", "missing-y");
		const missingB = join(tmp, "missing-y");
		mkdirSync(realRoot, { recursive: true });
		mkdirSync(otherRoot, { recursive: true });
		symlinkSync(realRoot, linkRoot);

		strictEqual(controlName(linkRoot), controlName(realRoot));
		strictEqual(controlName(missingA), controlName(missingB));
		notStrictEqual(controlName(realRoot), controlName(otherRoot));
		const uid = process.getuid?.() ?? 0;
		const expectedHash = createHash("sha1").update(realpathSync(realRoot)).digest("hex");
		strictEqual(controlName(realRoot), `\0wayne-botd:${uid}:${expectedHash}`);

		deepStrictEqual(await callDaemon(realRoot, { cmd: "status" }), { offline: true });

		const s1 = await listenControl(realRoot, () => ({ ok: true, ticked: ["r1"], standby: [] }));
		let s2;
		try {
			await rejects(
				() => listenControl(linkRoot, () => ({ ok: true, ticked: [], standby: [] })),
				(err) => err instanceof ControlBusy,
			);

			s2 = await listenControl(otherRoot, () => ({ ok: true, ticked: ["r2"], standby: [] }));
			deepStrictEqual(await callDaemon(realRoot, { cmd: "tick" }), { ok: true, ticked: ["r1"], standby: [] });
			deepStrictEqual(await callDaemon(otherRoot, { cmd: "tick" }), { ok: true, ticked: ["r2"], standby: [] });
		} finally {
			await closeServer(s1);
			if (s2) await closeServer(s2);
		}

		// After closing s1, a new server binds the same root.
		const s3 = await listenControl(realRoot, () => ({ ok: true, ticked: ["r3"], standby: [] }));
		try {
			deepStrictEqual(await callDaemon(realRoot, { cmd: "tick" }), { ok: true, ticked: ["r3"], standby: [] });
		} finally {
			await closeServer(s3);
		}
		deepStrictEqual(await callDaemon(realRoot, { cmd: "status" }), { offline: true });
	});

	await check("U32: callDaemon rejects on timeout and unparseable reply", async () => {
		const silentRoot = join(tmp, "root-silent-srv");
		const badRoot = join(tmp, "root-bad-srv");
		mkdirSync(silentRoot, { recursive: true });
		mkdirSync(badRoot, { recursive: true });

		const silentSrv = await listenRaw(controlName(silentRoot), () => {});
		try {
			await rejects(
				() => callDaemon(silentRoot, { cmd: "status" }, 200),
				(err) => err instanceof Error && err.message === "wayne-botd did not answer within 200 ms",
			);
		} finally {
			await silentSrv.closeAll();
		}

		const badSrv = await listenRaw(controlName(badRoot), (c) => {
			c.once("data", () => c.end("not-json\n"));
		});
		try {
			await rejects(
				() => callDaemon(badRoot, { cmd: "status" }, 500),
				(err) => err instanceof Error,
			);
		} finally {
			await badSrv.closeAll();
		}
	});

	await check("U32: listenControl loads under bin/strip-types.mjs and stays ref'd (keeps process alive)", () => {
		const pkgDir = dirname(dirname(fileURLToPath(import.meta.url)));
		const keepRoot = join(tmp, "root-keepalive");
		mkdirSync(keepRoot, { recursive: true });
		const res = spawnSync(
			process.execPath,
			[
				"--import",
				join(pkgDir, "bin", "strip-types.mjs"),
				"--input-type=module",
				"-e",
				`import { listenControl } from "./daemon/control.ts"; await listenControl(${JSON.stringify(keepRoot)}, () => ({ ok: true, ticked: [], standby: [] }));`,
			],
			{ cwd: pkgDir, encoding: "utf8", timeout: 250 },
		);
		strictEqual(res.error?.code, "ETIMEDOUT", `expected process to stay alive while server listens; exited with status=${res.status}, stderr=${res.stderr}`);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
