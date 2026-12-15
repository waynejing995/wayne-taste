/**
 * U3–U14: HTTP bridge pipeline, Host/Origin loopback guard, bearer auth, log redaction,
 * body limits, request parsing, author rule, argv mapping, spawnBoard, ask, and graceful close.
 *
 * Runs under `unshare -rn` (isolated loopback + abstract doorbell sockets). State lives under
 * a mkdtemp root that HOME and WAYNE_BOTS_DIR point at; nothing touches ~/.wayne.
 */
import { deepStrictEqual, match, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { createJiti } from "./host.mjs";

if (!networkInterfaces().lo) execFileSync("ip", ["link", "set", "lo", "up"]);

const origEmitWarning = process.emitWarning;
process.emitWarning = (warning, ...args) => {
	const msg = typeof warning === "string" ? warning : warning?.message ?? "";
	if (msg.includes("SQLite is an experimental feature")) return;
	return origEmitWarning.call(process, warning, ...args);
};

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(dirname(here), "bin", "board");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-bridge-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
process.env.WAYNE_BOT = "alfred";
mkdirSync(process.env.HOME, { recursive: true });

const root = process.env.WAYNE_BOTS_DIR;
for (const slug of ["alfred", "trace-dev"]) {
	mkdirSync(join(root, slug), { recursive: true });
	writeFileSync(join(root, slug, "bot.yaml"), `id: ${slug}-id\nname: ${slug}\n`);
}

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { HOST_NAME, newToken, storeTokenHash } = await jiti.import("../remote/tokens.ts");
const { BotConfigError, SLUG, listBots } = await jiti.import("../bots/registry.ts");
const { openBoard, pendingWakes } = await jiti.import("../state/board.ts");
const {
	BridgeRefusal,
	DEFAULT_PORT,
	MAX_BODY_BYTES,
	authorFor,
	boardArgv,
	createBridge,
	parseRequest,
	replyToLine,
	serveBridge,
	spawnBoard,
} = await jiti.import("../remote/bridge.ts");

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

const token = newToken();
storeTokenHash("trace-srdc", token, root);

const allLogs = [];
const allBodies = [];

function makeBots() {
	return new Set(listBots(root).flatMap((b) => (b instanceof BotConfigError ? [] : [b.slug])));
}

function sendHttp(port, { method = "POST", path, headers = {}, body } = {}) {
	return new Promise((resolve, reject) => {
		const req = http.request(
			{
				host: "127.0.0.1",
				port,
				method,
				path,
				headers,
				agent: false,
			},
			(res) => {
				const chunks = [];
				res.on("data", (c) => chunks.push(c));
				res.on("end", () => {
					const text = Buffer.concat(chunks).toString("utf8");
					allBodies.push(text);
					let json;
					try {
						json = JSON.parse(text);
					} catch {
						json = undefined;
					}
					resolve({ status: res.statusCode, headers: res.headers, text, json });
				});
			},
		);
		req.on("error", reject);
		if (body !== undefined) req.write(body);
		req.end();
	});
}

function sendRaw(port, payload) {
	return new Promise((resolve, reject) => {
		const sock = net.connect(port, "127.0.0.1", () => {
			sock.end(payload);
		});
		const chunks = [];
		sock.on("data", (c) => chunks.push(c));
		sock.on("error", reject);
		sock.on("end", () => {
			const raw = Buffer.concat(chunks).toString("utf8");
			const sep = raw.indexOf("\r\n\r\n");
			const head = sep >= 0 ? raw.slice(0, sep) : raw;
			const body = sep >= 0 ? raw.slice(sep + 4) : "";
			allBodies.push(body);
			const status = Number(head.split("\r\n")[0].split(" ")[1]);
			resolve({ status, head, body, json: JSON.parse(body) });
		});
	});
}

function runBoardBin(args) {
	const env = { ...process.env };
	delete env.WAYNE_BOT;
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, { env });
		let stdout = "";
		let stderr = "";
		child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
		child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
		child.on("error", reject);
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});
}

function listeningIpv4Address(port) {
	const hexPort = port.toString(16).toUpperCase().padStart(4, "0");
	const lines = readFileSync("/proc/net/tcp", "utf8").split("\n").slice(1);
	for (const line of lines) {
		const cols = line.trim().split(/\s+/);
		if (cols.length < 4) continue;
		const [local, , state] = [cols[1], cols[2], cols[3]];
		if (state === "0A" && local.endsWith(`:${hexPort}`)) {
			const ipHex = local.split(":")[0];
			if (ipHex === "0100007F") return "127.0.0.1";
			return ipHex;
		}
	}
	return undefined;
}

try {
	await check("U3: loopback bind, /healthz, allowed Host/Origin, 404 and 405", async () => {
		strictEqual(DEFAULT_PORT, 18741);
		strictEqual(MAX_BODY_BYTES, 65536);

		let calls = 0;
		const srv = await serveBridge({
			port: 0,
			deps: {
				runner: async () => {
					calls++;
					return { code: 0, signal: null, stdout: "", stderr: "" };
				},
				root,
				bots: makeBots,
				log: (l) => allLogs.push(l),
			},
		});
		try {
			ok(srv.port > 0);
			strictEqual(listeningIpv4Address(srv.port), "127.0.0.1");

			const health = await sendHttp(srv.port, {
				method: "GET",
				path: "/healthz",
				headers: { Host: `127.0.0.1:${srv.port}` },
			});
			strictEqual(health.status, 200);
			deepStrictEqual(health.json, { ok: true });

			const whoami = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/whoami",
				headers: {
					Host: `localhost:${srv.port}`,
					Origin: `http://127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: "{}",
			});
			strictEqual(whoami.status, 200);
			deepStrictEqual(whoami.json, { ok: true, author: "trace-srdc:cli" });

			const v6Host = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/whoami",
				headers: {
					Host: `[::1]:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: "{}",
			});
			strictEqual(v6Host.status, 200);

			const notFound = await sendHttp(srv.port, {
				method: "POST",
				path: "/nope",
				headers: { Host: `127.0.0.1:${srv.port}` },
				body: "{}",
			});
			strictEqual(notFound.status, 404);

			const wrongMethod = await sendHttp(srv.port, {
				method: "GET",
				path: "/v1/list",
				headers: { Host: `127.0.0.1:${srv.port}` },
			});
			strictEqual(wrongMethod.status, 405);
			strictEqual(calls, 0);
		} finally {
			await srv.close();
		}
	});

	await check("U4: bad Host, missing Host, and non-loopback Origin return 403 without calling runner", async () => {
		let calls = 0;
		const srv = await serveBridge({
			port: 0,
			deps: {
				runner: async () => {
					calls++;
					return { code: 0, signal: null, stdout: "", stderr: "" };
				},
				root,
				bots: makeBots,
				log: (l) => allLogs.push(l),
			},
		});
		try {
			for (const badHost of ["evil.com", "10.0.0.1:18741"]) {
				const r = await sendHttp(srv.port, {
					method: "POST",
					path: "/v1/list",
					headers: {
						Host: badHost,
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: "{}",
				});
				strictEqual(r.status, 403, badHost);
				strictEqual(r.json?.ok, false);
				match(r.json?.error ?? "", /forbidden host/);
			}

			const missingHost = await sendRaw(
				srv.port,
				`POST /v1/list HTTP/1.0\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}`,
			);
			strictEqual(missingHost.status, 403);
			match(missingHost.json?.error ?? "", /forbidden host/);

			for (const badOrigin of ["http://evil.com", "null"]) {
				const r = await sendHttp(srv.port, {
					method: "POST",
					path: "/v1/list",
					headers: {
						Host: `127.0.0.1:${srv.port}`,
						Origin: badOrigin,
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: "{}",
				});
				strictEqual(r.status, 403, badOrigin);
				strictEqual(r.json?.ok, false);
				match(r.json?.error ?? "", /forbidden origin/);
			}
			strictEqual(calls, 0);
		} finally {
			await srv.close();
		}
	});

	await check("U5: missing, non-Bearer, or wrong token returns 401 with WWW-Authenticate: Bearer", async () => {
		let calls = 0;
		const srv = await serveBridge({
			port: 0,
			deps: {
				runner: async () => {
					calls++;
					return { code: 0, signal: null, stdout: "", stderr: "" };
				},
				root,
				bots: makeBots,
				log: (l) => allLogs.push(l),
			},
		});
		try {
			const cases = [undefined, "Basic abc", "Bearer wrong"];
			for (const auth of cases) {
				const headers = {
					Host: `127.0.0.1:${srv.port}`,
					"Content-Type": "application/json",
				};
				if (auth !== undefined) headers.Authorization = auth;
				const r = await sendHttp(srv.port, { method: "POST", path: "/v1/list", headers, body: "{}" });
				strictEqual(r.status, 401, String(auth));
				strictEqual(r.headers["www-authenticate"], "Bearer");
				strictEqual(r.json?.ok, false);
				strictEqual(r.json?.error, "unauthorized");
			}
			strictEqual(calls, 0);
		} finally {
			await srv.close();
		}
	});

	await check("U7: body size limit 413, Content-Type 415/200, invalid/non-object JSON 400", async () => {
		const srv = await serveBridge({
			port: 0,
			deps: {
				runner: async () => ({ code: 0, signal: null, stdout: "", stderr: "" }),
				root,
				bots: makeBots,
				log: (l) => allLogs.push(l),
			},
		});
		try {
			const oversized = Buffer.alloc(65537, "a");
			const r413 = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/list",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: oversized,
			});
			strictEqual(r413.status, 413);

			const r415 = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/list",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "text/plain",
				},
				body: "{}",
			});
			strictEqual(r415.status, 415);

			const rCharset = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/whoami",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json; charset=utf-8",
				},
				body: "{}",
			});
			strictEqual(rCharset.status, 200);

			for (const badBody of ["[1]", "{bad"]) {
				const r400 = await sendHttp(srv.port, {
					method: "POST",
					path: "/v1/list",
					headers: {
						Host: `127.0.0.1:${srv.port}`,
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: badBody,
				});
				strictEqual(r400.status, 400, badBody);
			}
		} finally {
			await srv.close();
		}
	});

	await check("U8: authorFor rules and parseRequest rejection of unknown author field", () => {
		strictEqual(authorFor("trace-srdc", undefined), "trace-srdc:cli");
		strictEqual(authorFor("trace-srdc", "fix-demo"), "trace-srdc:fix-demo");
		strictEqual(authorFor("trace-srdc", "trace-srdc:fix-demo"), "trace-srdc:fix-demo");

		throws(
			() => authorFor("trace-srdc", "other:x"),
			(e) => e instanceof BridgeRefusal && e.status === 403,
		);

		for (const bad of ["", "a".repeat(65), "a b", "a\nb"]) {
			throws(
				() => authorFor("trace-srdc", bad),
				(e) => e instanceof BridgeRefusal && e.status === 400,
				`bare bad label: ${JSON.stringify(bad)}`,
			);
			throws(
				() => authorFor("trace-srdc", `trace-srdc:${bad}`),
				(e) => e instanceof BridgeRefusal && e.status === 400,
				`prefixed bad label: ${JSON.stringify(bad)}`,
			);
		}

		throws(
			() => parseRequest("comment", { id: 1, body: "x", author: "alfred" }),
			(e) => e instanceof BridgeRefusal && e.status === 400 && e.message.includes("author"),
		);
	});

	await check("U8b: an empty kind is refused with 400 on create and update, like an empty status", () => {
		for (const { verb, ...body } of [{ verb: "create", title: "x", kind: "" }, { verb: "update", id: 1, kind: "" }]) {
			throws(
				() => parseRequest(verb, body),
				(e) => e instanceof BridgeRefusal && e.status === 400 && e.message.includes("kind must be non-empty"),
				`${verb}: kind ""`,
			);
		}
	});

	await check("U9: fast-check property on authorFor host prefix and SLUG exclusion", () => {
		const hostChar = fc.constantFrom(
			..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-".split(""),
		);
		const firstHostChar = fc.constantFrom(
			..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789".split(""),
		);
		const hostArb = fc
			.tuple(firstHostChar, fc.array(hostChar, { minLength: 0, maxLength: 20 }))
			.map(([first, rest]) => first + rest.join(""))
			.filter((h) => HOST_NAME.test(h));

		fc.assert(
			fc.property(hostArb, fc.option(fc.string(), { nil: undefined }), (host, from) => {
				try {
					const author = authorFor(host, from);
					const colon = author.indexOf(":");
					ok(colon > 0, `expected ':' in ${author}`);
					ok(!SLUG.test(author), `author ${author} must not match SLUG`);
					strictEqual(author.slice(0, colon), host);
				} catch (e) {
					ok(e instanceof BridgeRefusal, `unexpected error ${e}`);
				}
			}),
			{ numRuns: 300 },
		);
	});

	await check("U10: boardArgv table-driven mapping matches design runner table", () => {
		const author = "trace-srdc:fix-demo";
		const cases = [
			{ req: { verb: "list" }, expected: ["board", "ls"] },
			{ req: { verb: "list", status: "open" }, expected: ["board", "ls", "--status", "open"] },
			{ req: { verb: "list", owner: "alfred" }, expected: ["board", "ls", "--owner", "alfred"] },
			{ req: { verb: "list", all: true }, expected: ["board", "ls", "--all"] },
			{ req: { verb: "list", kind: "decision" }, expected: ["board", "ls", "--kind", "decision"] },
			{
				req: { verb: "list", status: "waiting", owner: "alfred", all: true },
				expected: ["board", "ls", "--status", "waiting", "--owner", "alfred", "--all"],
			},
			{ req: { verb: "show", id: 12 }, expected: ["board", "show", "--", "12"] },
			{
				req: {
					verb: "create",
					title: "Fix bug",
					owner: "alfred",
					watchers: ["trace-dev", "wayne"],
					links: ["https://a", "PR#1"],
					summary: "sum",
					status: "waiting",
				},
				expected: [
					"board",
					"create",
					"--owner",
					"alfred",
					"--watchers",
					"trace-dev,wayne",
					"--link",
					"https://a",
					"--link",
					"PR#1",
					"--summary",
					"sum",
					"--status",
					"waiting",
					"--author",
					author,
					"--",
					"Fix bug",
				],
			},
			{
				req: { verb: "create", title: "Track", kind: "review", agentName: "a1", prRef: "o/r#7" },
				expected: ["board", "create", "--kind", "review", "--agent", "a1", "--pr", "o/r#7", "--author", author, "--", "Track"],
			},
			{
				req: {
					verb: "update",
					id: 9,
					title: "New title",
					status: "working",
					owner: "",
					watchers: ["alfred"],
					links: ["L1", "L2"],
					summary: "S",
				},
				expected: [
					"board",
					"update",
					"--title",
					"New title",
					"--status",
					"working",
					"--owner",
					"",
					"--watchers",
					"alfred",
					"--link",
					"L1",
					"--link",
					"L2",
					"--summary",
					"S",
					"--author",
					author,
					"--",
					"9",
				],
			},
			{
				req: { verb: "update", id: 9, kind: "work", agentName: "a2", prRef: "" },
				expected: ["board", "update", "--kind", "work", "--agent", "a2", "--pr", "", "--author", author, "--", "9"],
			},
			{
				req: { verb: "comment", id: 5, body: "--not-a-flag" },
				expected: ["board", "comment", "--author", author, "--", "5", "--not-a-flag"],
			},
		];

		for (const c of cases) {
			const argv = boardArgv(c.req, author);
			deepStrictEqual(argv, c.expected);
			if (c.req.verb === "list" || c.req.verb === "show") {
				ok(!argv.includes("--author"), `${c.req.verb} must not include --author`);
			} else {
				const idx = argv.indexOf("--author");
				ok(idx >= 0, `${c.req.verb} must include --author`);
				strictEqual(argv[idx + 2], "--", `${c.req.verb}: --author A must be directly before --`);
			}
		}
	});

	await check("U23: wake fields parse on create and update; boardArgv puts --wake-* before --author; wakeClear must be a boolean; unknown wake keys are refused", () => {
		const author = "devbox:fix-demo";
		const upd = parseRequest("update", { id: 9, wakeAt: "+2h", wakeNote: "x" });
		deepStrictEqual(boardArgv(upd, author), ["board", "update", "--wake-at", "+2h", "--wake-note", "x", "--author", author, "--", "9"]);
		deepStrictEqual(boardArgv(parseRequest("update", { id: 9, wakeClear: true }), author), [
			"board",
			"update",
			"--wake-clear",
			"--author",
			author,
			"--",
			"9",
		]);
		deepStrictEqual(boardArgv(parseRequest("create", { title: "Wake", wakeCron: "0 9 * * *" }), author), [
			"board",
			"create",
			"--wake-cron",
			"0 9 * * *",
			"--author",
			author,
			"--",
			"Wake",
		]);
		deepStrictEqual(parseRequest("update", { id: 9, wakeNote: "" }).wakeNote, "");
		throws(
			() => parseRequest("update", { id: 9, wakeClear: "yes" }),
			(e) => e instanceof BridgeRefusal && e.status === 400 && e.message.includes("wakeClear must be a boolean"),
		);
		throws(
			() => parseRequest("update", { id: 9, wakeFoo: "x" }),
			(e) => e instanceof BridgeRefusal && e.status === 400,
		);
		throws(
			() => parseRequest("create", { title: "x", wakeAt: "" }),
			(e) => e instanceof BridgeRefusal && e.status === 400 && e.message.includes("wakeAt must be non-empty"),
		);
	});

	await check("U11: spawnBoard strips WAYNE_BOT, stores '--status done' as title, maps exit 1 to 422 and code 2 / SIGKILL to 500", async () => {
		const srv = await serveBridge({
			port: 0,
			deps: { runner: spawnBoard, root, bots: makeBots, log: (l) => allLogs.push(l) },
		});
		try {
			const created = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/create",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ title: "--status done" }),
			});
			strictEqual(created.status, 200, created.text);
			strictEqual(created.json?.ok, true);
			match(created.json?.stdout ?? "", /^created #1\b/m);

			const show = await runBoardBin(["show", "1"]);
			strictEqual(show.status, 0, show.stderr);
			ok(show.stdout.split("\n").includes("#1 --status done"), show.stdout);
			match(show.stdout, /created .* by trace-srdc:cli/);

			const missing = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/comment",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ id: 99, body: "hi" }),
			});
			strictEqual(missing.status, 422);
			strictEqual(missing.json?.ok, false);
			ok((missing.json?.stderr ?? "").includes("Error: no card #99"), missing.json?.stderr);
		} finally {
			await srv.close();
		}

		for (const runResult of [
			{ code: 2, signal: null, stdout: "", stderr: "unexpected" },
			{ code: null, signal: "SIGKILL", stdout: "", stderr: "" },
		]) {
			const srv2 = await serveBridge({
				port: 0,
				deps: {
					runner: async () => runResult,
					root,
					bots: makeBots,
					log: (l) => allLogs.push(l),
				},
			});
			try {
				const r = await sendHttp(srv2.port, {
					method: "POST",
					path: "/v1/list",
					headers: {
						Host: `127.0.0.1:${srv2.port}`,
						Authorization: `Bearer ${token}`,
						"Content-Type": "application/json",
					},
					body: "{}",
				});
				strictEqual(r.status, 500);
				strictEqual(r.json?.ok, false);
			} finally {
				await srv2.close();
			}
		}
	});

	await check("U12/U31: ask creates needs_you card with author hold, sets reply-to + mention, wakes alfred once, validates to and card/title", async () => {
		// Reset wayne-bot sqlite so card 1 is fresh for U12.
		rmSync(join(root, "wayne-bot.sqlite"), { force: true });
		rmSync(join(root, "wayne-bot.sqlite-wal"), { force: true });
		rmSync(join(root, "wayne-bot.sqlite-shm"), { force: true });

		const srv = await serveBridge({
			port: 0,
			deps: { runner: spawnBoard, root, bots: makeBots, log: (l) => allLogs.push(l) },
		});
		try {
			const ask1 = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/ask",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ title: "deploy blocker", question: "need approval" }),
			});
			strictEqual(ask1.status, 200, ask1.text);
			strictEqual(ask1.json?.ok, true);
			strictEqual(ask1.json?.card, 1);

			const show1 = await runBoardBin(["show", "1"]);
			strictEqual(show1.status, 0, show1.stderr);
			const lines1 = show1.stdout.split("\n");
			ok(lines1.includes("status: needs_you"), show1.stdout);
			ok(lines1.includes("held by: trace-srdc:cli"), show1.stdout);
			ok(lines1.includes("owner: -"), show1.stdout);
			const c1Idx = lines1.findIndex((l) => l.startsWith("#1 trace-srdc:cli "));
			ok(c1Idx >= 0, show1.stdout);
			ok(lines1[c1Idx].endsWith(": [reply-to host=trace-srdc]"), lines1[c1Idx]);
			strictEqual(lines1[c1Idx + 1], "@alfred need approval");

			const db = openBoard({ root, busyTimeoutMs: 5000, create: false });
			try {
				const wakes = pendingWakes(db, "alfred");
				strictEqual(wakes.length, 1);
				strictEqual(wakes[0].kind, "comment");
			} finally {
				db.close();
			}

			const ask2 = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/ask",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ card: 1, question: "@alfred again" }),
			});
			strictEqual(ask2.status, 200, ask2.text);
			const show2 = await runBoardBin(["show", "1"]);
			const c2Idx = show2.stdout.split("\n").findIndex((l) => l.startsWith("#2 trace-srdc:cli "));
			ok(c2Idx >= 0, show2.stdout);
			const c2SecondLine = show2.stdout.split("\n")[c2Idx + 1];
			strictEqual(c2SecondLine, "@alfred again");

			const ask3 = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/ask",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ card: 1, to: "trace-dev", question: "x" }),
			});
			strictEqual(ask3.status, 200, ask3.text);
			const show3 = await runBoardBin(["show", "1"]);
			const c3Idx = show3.stdout.split("\n").findIndex((l) => l.startsWith("#3 trace-srdc:cli "));
			ok(c3Idx >= 0, show3.stdout);
			strictEqual(show3.stdout.split("\n")[c3Idx + 1], "@trace-dev x");

			const badBot = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/ask",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ card: 1, to: "nobody", question: "x" }),
			});
			strictEqual(badBot.status, 400);
			strictEqual((await runBoardBin(["list", "--all"])).stdout.trim().split("\n").length, 1);

			const both = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/ask",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ card: 1, title: "dup", question: "x" }),
			});
			strictEqual(both.status, 400);

			const neither = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/ask",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ question: "x" }),
			});
			strictEqual(neither.status, 400);

			const linkOnCard = await sendHttp(srv.port, {
				method: "POST",
				path: "/v1/ask",
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ card: 1, question: "x", links: ["L"] }),
			});
			strictEqual(linkOnCard.status, 400, linkOnCard.text);
			strictEqual(linkOnCard.json?.error, "links apply only with title");
			const show4 = await runBoardBin(["show", "1"]);
			ok(!show4.stdout.split("\n").some((l) => l.startsWith("#4 ")), show4.stdout);
		} finally {
			await srv.close();
		}
	});

	await check("U9: bridge passes kind, agentName, prRef to bin/board; list --kind filters; update prRef empty clears; invalid kind returns the board error", async () => {
		// Reset wayne-bot sqlite so card 1 is fresh for this check.
		rmSync(join(root, "wayne-bot.sqlite"), { force: true });
		rmSync(join(root, "wayne-bot.sqlite-wal"), { force: true });
		rmSync(join(root, "wayne-bot.sqlite-shm"), { force: true });

		const srv = await serveBridge({
			port: 0,
			deps: { runner: spawnBoard, root, bots: makeBots, log: (l) => allLogs.push(l) },
		});
		const post = (path, body) =>
			sendHttp(srv.port, {
				method: "POST",
				path,
				headers: {
					Host: `127.0.0.1:${srv.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
			});
		try {
			const created = await post("/v1/create", { title: "review card", kind: "review", agentName: "a1", prRef: "o/r#7" });
			strictEqual(created.status, 200, created.text);
			match(created.json?.stdout ?? "", /^created #1$/m);

			const listed = await post("/v1/list", { kind: "review" });
			strictEqual(listed.status, 200, listed.text);
			strictEqual(listed.json?.stdout.trim(), "#1  open  review  -  review card");

			const otherKind = await post("/v1/list", { kind: "alert" });
			strictEqual(otherKind.status, 200, otherKind.text);
			strictEqual(otherKind.json?.stdout.trim(), "");

			const cleared = await post("/v1/update", { id: 1, prRef: "" });
			strictEqual(cleared.status, 200, cleared.text);
			const shown = await runBoardBin(["show", "1"]);
			strictEqual(shown.status, 0, shown.stderr);
			ok(shown.stdout.split("\n").includes("kind: review"), shown.stdout);
			ok(shown.stdout.split("\n").includes("agent: a1 (not watched)"), shown.stdout);
			ok(shown.stdout.split("\n").includes("pr: -"), shown.stdout);

			const bad = await post("/v1/create", { title: "x", kind: "bogus" });
			strictEqual(bad.status, 422, bad.text);
			strictEqual(bad.json?.ok, false);
			ok((bad.json?.stderr ?? "").includes("unknown kind bogus"), bad.json?.stderr);
		} finally {
			await srv.close();
		}
	});

	await check("U13: ask meta validation and fast-check property on replyToLine", () => {
		throws(
			() => parseRequest("ask", { card: 1, question: "q", meta: { mux: "screen" } }),
			(e) => e instanceof BridgeRefusal && e.status === 400,
		);
		throws(
			() => parseRequest("ask", { card: 1, question: "q", meta: { pane: "a\nb" } }),
			(e) => e instanceof BridgeRefusal && e.status === 400,
		);
		throws(
			() => parseRequest("ask", { card: 1, question: "q", meta: { session: "x".repeat(129) } }),
			(e) => e instanceof BridgeRefusal && e.status === 400,
		);

		const hostFirst = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789".split(""));
		const hostChar = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789._-".split(""));
		const hostArb = fc
			.tuple(hostFirst, fc.array(hostChar, { minLength: 0, maxLength: 16 }))
			.map(([a, b]) => a + b.join(""));

		const paneChar = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789_.:/@%-".split(""));
		const paneArb = fc.array(paneChar, { minLength: 1, maxLength: 32 }).map((a) => a.join(""));
		const sessChar = fc.constantFrom(..."abcdefghijklmnopqrstuvwxyz0123456789_.:/@-".split(""));
		const sessArb = fc.array(sessChar, { minLength: 1, maxLength: 32 }).map((a) => a.join(""));
		const metaArb = fc.option(
			fc.record(
				{
					mux: fc.constantFrom("tern", "tmux", "herdr"),
					pane: paneArb,
					session: sessArb,
				},
				{ requiredKeys: [] },
			),
			{ nil: undefined },
		);

		fc.assert(
			fc.property(hostArb, metaArb, (host, meta) => {
				const line = replyToLine(host, meta);
				ok(!line.includes("\n") && !line.includes("\r"), `multiline: ${line}`);
				ok(line.startsWith(`[reply-to host=${host}`), line);
				ok(line.endsWith("]"), line);
				strictEqual(line.includes("mux="), meta?.mux !== undefined, line);
				strictEqual(line.includes("pane="), meta?.pane !== undefined, line);
				strictEqual(line.includes("session="), meta?.session !== undefined, line);
			}),
			{ numRuns: 200 },
		);
	});

	await check("U6: logs and response bodies never contain the token; 200 lines show trace-srdc", () => {
		const joinedLogs = allLogs.join("\n");
		const joinedBodies = allBodies.join("\n");
		ok(!joinedLogs.includes(token), "token leaked into logs");
		ok(!joinedBodies.includes(token), "token leaked into response bodies");
		const lines200 = allLogs.filter((l) => l.includes(" 200 ") && !l.includes("/healthz"));
		ok(lines200.length > 0, "expected authenticated 200 log lines");
		for (const l of lines200) {
			ok(l.includes("trace-srdc"), `missing host in 200 log line: ${l}`);
		}
	});

	await check("U14: ask partial failure returns 422 with created #N first; serveBridge.close waits for in-flight", async () => {
		const srv1 = await serveBridge({
			port: 0,
			deps: {
				runner: async (argv) => {
					if (argv[0] === "board" && argv[1] === "create") return { code: 0, signal: null, stdout: "created #7\n", stderr: "" };
					return { code: 1, signal: null, stdout: "", stderr: "Error: x\n" };
				},
				root,
				bots: makeBots,
				log: (l) => allLogs.push(l),
			},
		});
		try {
			const r = await sendHttp(srv1.port, {
				method: "POST",
				path: "/v1/ask",
				headers: {
					Host: `127.0.0.1:${srv1.port}`,
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ title: "partial", question: "help" }),
			});
			strictEqual(r.status, 422);
			strictEqual(r.json?.ok, false);
			strictEqual(r.json?.stdout?.split("\n")[0], "created #7");
			ok((r.json?.stderr ?? "").includes("Error: x"));
		} finally {
			await srv1.close();
		}

		let releaseRunner;
		let enteredRunner;
		const runnerEntered = new Promise((r) => (enteredRunner = r));
		const runnerHold = new Promise((r) => (releaseRunner = r));
		const srv2 = await serveBridge({
			port: 0,
			deps: {
				runner: async () => {
					enteredRunner();
					await runnerHold;
					return { code: 0, signal: null, stdout: "ok\n", stderr: "" };
				},
				root,
				bots: makeBots,
				log: (l) => allLogs.push(l),
			},
		});

		const inFlight = sendHttp(srv2.port, {
			method: "POST",
			path: "/v1/list",
			headers: {
				Host: `127.0.0.1:${srv2.port}`,
				Authorization: `Bearer ${token}`,
				"Content-Type": "application/json",
			},
			body: "{}",
		});
		await runnerEntered;

		let closed = false;
		const closePromise = srv2.close().then(() => {
			closed = true;
		});

		// New connection must be refused while server is closing.
		await new Promise((resolve, reject) => {
			const sock = net.connect(srv2.port, "127.0.0.1");
			sock.once("connect", () => {
				sock.destroy();
				reject(new Error("expected new connection to be refused during close"));
			});
			sock.once("error", (err) => {
				strictEqual(err.code, "ECONNREFUSED");
				resolve();
			});
		});

		strictEqual(closed, false, "close() must not resolve while request is in flight");
		releaseRunner();
		const res = await inFlight;
		strictEqual(res.status, 200);
		await closePromise;
		strictEqual(closed, true);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
