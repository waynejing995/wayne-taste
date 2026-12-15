/**
 * U20, U21 (I6): daemon fires due card wakes on every tick before checkRings,
 * with D6 fallback and log-once failure reporting.
 *
 *   WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/daemon-wake.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { createBot, leaseIds } = await jiti.import("../bots/registry.ts");
const { listenBell } = await jiti.import("../board/bell.ts");
const { claim } = await jiti.import("pi-ext-m365/lease");
const { openBoard, createCard } = await jiti.import("../state/board.ts");
const { startDaemon } = await jiti.import("../daemon/run.ts");

const temp = mkdtempSync(join(tmpdir(), "wayne-bot-wake-"));
const baseHome = join(temp, "home");
const peers = join(temp, "peers");
mkdirSync(baseHome, { recursive: true });
mkdirSync(peers, { recursive: true });
process.env.HOME = baseHome;
process.env.WAYNE_BOT_PEERS_DIR = peers;
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;
delete process.env.WAYNE_INBOX_DIR;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

async function waitHosted(daemon, slug) {
	const deadline = Date.now() + 3000;
	while (!daemon.status().bots.some((b) => b.slug === slug && b.state === "hosted") && Date.now() < deadline) {
		await sleep(25);
	}
	strictEqual(daemon.status().bots.find((b) => b.slug === slug)?.state, "hosted");
	await sleep(50);
}

try {
	await check("U20a: owned due card fires scheduled_wake, logs, and rings bell in same tick", async () => {
		const root = join(temp, "u20a", "bots");
		mkdirSync(root, { recursive: true });
		process.env.WAYNE_BOTS_DIR = root;
		delete process.env.WAYNE_BOT;

		const alfred = createBot("alfred", { name: "Alfred" }, root);
		let wall = Date.parse("2026-12-15T10:00:00.000Z");
		const logs = [];
		let rings = 0;
		let bell;
		let homeLease;
		let daemon;
		try {
			bell = await listenBell("alfred", () => {
				rings++;
				return { state: "idle-empty", delivered: [] };
			}, root);
			const claimed = await claim({
				chatId: leaseIds(alfred).home,
				label: "u20a home",
				pid: process.pid,
				sessionId: "u20a",
				cwd: alfred.home,
				since: new Date().toISOString(),
			});
			ok("lease" in claimed, `expected home lease, got ${JSON.stringify(claimed)}`);
			homeLease = claimed.lease;

			daemon = await startDaemon({
				root,
				now: () => ({ wall, mono: 1000 }),
				setInterval: () => 1,
				clearInterval: () => {},
				judge: async () => ({ verdict: "SKIP", summary: "stub" }),
				log: (line) => logs.push(line),
			});
			await waitHosted(daemon, "alfred");

			const db = openBoard({ root, busyTimeoutMs: 200, create: true });
			let cardId;
			try {
				const dueAt = new Date(wall + 60_000).toISOString();
				cardId = createCard(db, new Set(["alfred"]), "alfred", {
					title: "owned wake",
					owner: "alfred",
					wake: { set: { wakeAt: dueAt, wakeCron: null } },
				}).result.id;
			} finally {
				db.close();
			}
			strictEqual(cardId, 1);

			wall += 60_000;
			daemon.tick();

			const ringDeadline = Date.now() + 2000;
			while (rings < 1 && Date.now() < ringDeadline) await sleep(20);
			strictEqual(rings, 1, `expected alfred's bell to ring once, got ${rings}; logs=${JSON.stringify(logs)}`);
			ok(logs.includes("wake #1 → alfred (one-shot)"), `expected log line in ${JSON.stringify(logs)}`);

			const verifyDb = openBoard({ root, busyTimeoutMs: 200, create: false });
			try {
				const events = verifyDb.prepare("SELECT kind, actor FROM board_events WHERE card_id = 1 AND kind = 'scheduled_wake'").all();
				strictEqual(events.length, 1);
				strictEqual(events[0].actor, "wayne-botd");
				const wakes = verifyDb.prepare("SELECT target_bot FROM board_wakes WHERE card_id = 1").all();
				deepStrictEqual(wakes.map((w) => w.target_bot), ["alfred"]);
			} finally {
				verifyDb.close();
			}
		} finally {
			await daemon?.stop("SIGTERM");
			bell?.close();
			homeLease?.close();
		}
	});

	await check("U20b: unowned due card wakes WAYNE_BOT when enabled", async () => {
		const root = join(temp, "u20b", "bots");
		mkdirSync(root, { recursive: true });
		process.env.WAYNE_BOTS_DIR = root;
		process.env.WAYNE_BOT = "alfred";

		createBot("aardvark", { name: "Aardvark" }, root);
		createBot("alfred", { name: "Alfred" }, root);
		let wall = Date.parse("2026-12-15T10:00:00.000Z");
		const logs = [];
		let daemon;
		try {
			daemon = await startDaemon({
				root,
				now: () => ({ wall, mono: 1000 }),
				setInterval: () => 1,
				clearInterval: () => {},
				judge: async () => ({ verdict: "SKIP", summary: "stub" }),
				log: (line) => logs.push(line),
			});
			await waitHosted(daemon, "alfred");

			const db = openBoard({ root, busyTimeoutMs: 200, create: true });
			let cardId;
			try {
				cardId = createCard(db, new Set(["aardvark", "alfred"]), "aardvark", {
					title: "unowned wake default enabled",
					wake: { set: { wakeAt: new Date(wall + 60_000).toISOString(), wakeCron: null } },
				}).result.id;
			} finally {
				db.close();
			}

			wall += 60_000;
			daemon.tick();

			ok(logs.includes(`wake #${cardId} → alfred (one-shot)`), `expected wake to alfred in ${JSON.stringify(logs)}`);
			const verifyDb = openBoard({ root, busyTimeoutMs: 200, create: false });
			try {
				const wakes = verifyDb.prepare("SELECT target_bot FROM board_wakes WHERE card_id = ?").all(cardId);
				deepStrictEqual(wakes.map((w) => w.target_bot), ["alfred"]);
			} finally {
				verifyDb.close();
			}
		} finally {
			await daemon?.stop("SIGTERM");
			delete process.env.WAYNE_BOT;
		}
	});

	await check("U20c: unowned due card falls back to first enabled slug when WAYNE_BOT is disabled", async () => {
		const root = join(temp, "u20c", "bots");
		mkdirSync(root, { recursive: true });
		process.env.WAYNE_BOTS_DIR = root;
		process.env.WAYNE_BOT = "wayne";

		createBot("wayne", { name: "Wayne" }, root);
		const wayneYaml = join(root, "wayne", "bot.yaml");
		writeFileSync(wayneYaml, readFileSync(wayneYaml, "utf8").replace("enabled: true", "enabled: false"));
		createBot("zeta", { name: "Zeta" }, root);
		createBot("alfred", { name: "Alfred" }, root);

		let wall = Date.parse("2026-12-15T10:00:00.000Z");
		const logs = [];
		let daemon;
		try {
			daemon = await startDaemon({
				root,
				now: () => ({ wall, mono: 1000 }),
				setInterval: () => 1,
				clearInterval: () => {},
				judge: async () => ({ verdict: "SKIP", summary: "stub" }),
				log: (line) => logs.push(line),
			});
			await waitHosted(daemon, "alfred");

			const db = openBoard({ root, busyTimeoutMs: 200, create: true });
			let cardId;
			try {
				cardId = createCard(db, new Set(["alfred", "zeta"]), "zeta", {
					title: "unowned wake disabled default",
					wake: { set: { wakeAt: new Date(wall + 60_000).toISOString(), wakeCron: null } },
				}).result.id;
			} finally {
				db.close();
			}

			wall += 60_000;
			daemon.tick();

			ok(logs.includes(`wake #${cardId} → alfred (one-shot)`), `expected wake to alfred in ${JSON.stringify(logs)}`);
			const verifyDb = openBoard({ root, busyTimeoutMs: 200, create: false });
			try {
				const wakes = verifyDb.prepare("SELECT target_bot FROM board_wakes WHERE card_id = ?").all(cardId);
				deepStrictEqual(wakes.map((w) => w.target_bot), ["alfred"]);
			} finally {
				verifyDb.close();
			}
		} finally {
			await daemon?.stop("SIGTERM");
			delete process.env.WAYNE_BOT;
		}
	});

	await check("U21: bogus wake_cron rolls back card A alone, logs once across ticks, card B still fires", async () => {
		const root = join(temp, "u21", "bots");
		mkdirSync(root, { recursive: true });
		process.env.WAYNE_BOTS_DIR = root;
		delete process.env.WAYNE_BOT;

		createBot("alfred", { name: "Alfred" }, root);
		let wall = Date.parse("2026-12-15T10:00:00.000Z");
		const logs = [];
		let daemon;
		try {
			daemon = await startDaemon({
				root,
				now: () => ({ wall, mono: 1000 }),
				setInterval: () => 1,
				clearInterval: () => {},
				judge: async () => ({ verdict: "SKIP", summary: "stub" }),
				log: (line) => logs.push(line),
			});
			await waitHosted(daemon, "alfred");

			const db = openBoard({ root, busyTimeoutMs: 200, create: true });
			const dueAt = new Date(wall + 60_000).toISOString();
			let idA;
			let idB;
			try {
				idA = createCard(db, new Set(["alfred"]), "alfred", {
					title: "card A bogus cron",
					owner: "alfred",
				}).result.id;
				db.prepare("UPDATE board_cards SET wake_at = ?, wake_cron = 'bogus' WHERE id = ?").run(dueAt, idA);
				idB = createCard(db, new Set(["alfred"]), "alfred", {
					title: "card B valid",
					owner: "alfred",
					wake: { set: { wakeAt: dueAt, wakeCron: null } },
				}).result.id;
			} finally {
				db.close();
			}

			wall += 60_000;
			daemon.tick();
			wall += 15_000;
			daemon.tick();

			ok(logs.includes(`wake #${idB} → alfred (one-shot)`), `expected card B wake in ${JSON.stringify(logs)}`);
			const aFailLogs = logs.filter((line) => line.startsWith(`wake #${idA} failed: `));
			strictEqual(aFailLogs.length, 1, `expected exactly one failure log for A across two ticks, got ${JSON.stringify(logs)}`);

			const verifyDb = openBoard({ root, busyTimeoutMs: 200, create: false });
			try {
				const aEvents = verifyDb.prepare("SELECT * FROM board_events WHERE card_id = ? AND kind = 'scheduled_wake'").all(idA);
				strictEqual(aEvents.length, 0);
				const aWakes = verifyDb.prepare("SELECT * FROM board_wakes WHERE card_id = ?").all(idA);
				strictEqual(aWakes.length, 0);
				const aRow = verifyDb.prepare("SELECT wake_at, wake_cron FROM board_cards WHERE id = ?").get(idA);
				strictEqual(aRow.wake_at, dueAt);
				strictEqual(aRow.wake_cron, "bogus");

				const bEvents = verifyDb.prepare("SELECT * FROM board_events WHERE card_id = ? AND kind = 'scheduled_wake'").all(idB);
				strictEqual(bEvents.length, 1);
				const bWakes = verifyDb.prepare("SELECT target_bot FROM board_wakes WHERE card_id = ?").all(idB);
				deepStrictEqual(bWakes.map((w) => w.target_bot), ["alfred"]);
				const bRow = verifyDb.prepare("SELECT wake_at, wake_cron FROM board_cards WHERE id = ?").get(idB);
				strictEqual(bRow.wake_at, null);
				strictEqual(bRow.wake_cron, null);
			} finally {
				verifyDb.close();
			}
		} finally {
			await daemon?.stop("SIGTERM");
		}
	});

	await check("U21b: alternating errors A -> B -> A log each distinct message once until card fires, then reset", async () => {
		const root = join(temp, "u21b", "bots");
		mkdirSync(root, { recursive: true });
		process.env.WAYNE_BOTS_DIR = root;
		delete process.env.WAYNE_BOT;

		createBot("alfred", { name: "Alfred" }, root);
		const alfredYaml = join(root, "alfred", "bot.yaml");
		const setEnabled = (enabled) => {
			const text = readFileSync(alfredYaml, "utf8");
			writeFileSync(alfredYaml, text.replace(/enabled: (true|false)/, `enabled: ${enabled}`));
		};

		let wall = Date.parse("2026-12-15T10:00:00.000Z");
		const logs = [];
		let daemon;
		try {
			daemon = await startDaemon({
				root,
				now: () => ({ wall, mono: 1000 }),
				setInterval: () => 1,
				clearInterval: () => {},
				judge: async () => ({ verdict: "SKIP", summary: "stub" }),
				log: (line) => logs.push(line),
			});
			await waitHosted(daemon, "alfred");

			const db = openBoard({ root, busyTimeoutMs: 200, create: true });
			const dueAt = new Date(wall + 60_000).toISOString();
			let id;
			try {
				id = createCard(db, new Set(["alfred"]), "alfred", {
					title: "alternating wake errors",
				}).result.id;
				db.prepare("UPDATE board_cards SET wake_at = ?, wake_cron = 'bogus' WHERE id = ?").run(dueAt, id);
			} finally {
				db.close();
			}

			// Error A: no enabled bot to wake
			setEnabled(false);
			wall += 60_000;
			daemon.tick();

			// Error B: bogus cron once a bot is enabled
			setEnabled(true);
			wall += 15_000;
			daemon.tick();

			// Error A again: should not re-log A before card fires
			setEnabled(false);
			wall += 15_000;
			daemon.tick();

			const prefix = `wake #${id} failed: `;
			const beforeFire = logs.filter((line) => line.startsWith(prefix));
			strictEqual(beforeFire.length, 2, `expected 2 distinct error logs before fire, got ${JSON.stringify(beforeFire)}`);
			strictEqual(beforeFire.filter((line) => line === `${prefix}no enabled bot to wake`).length, 1);

			// Fix cron + enable bot -> card fires and clears wakeErrorsLogged for id
			setEnabled(true);
			const fixDb = openBoard({ root, busyTimeoutMs: 200, create: false });
			try {
				fixDb.prepare("UPDATE board_cards SET wake_cron = '*/5 * * * *' WHERE id = ?").run(id);
			} finally {
				fixDb.close();
			}
			wall += 15_000;
			daemon.tick();
			ok(logs.includes(`wake #${id} → alfred (cron)`), `expected cron fire log in ${JSON.stringify(logs)}`);

			// Break again -> Error A must log again since firing cleared the entry
			const breakDb = openBoard({ root, busyTimeoutMs: 200, create: false });
			try {
				breakDb.prepare("UPDATE board_cards SET owner = NULL, wake_at = ?, wake_cron = 'bogus' WHERE id = ?").run(new Date(wall).toISOString(), id);
			} finally {
				breakDb.close();
			}
			setEnabled(false);
			wall += 15_000;
			daemon.tick();

			const afterFire = logs.filter((line) => line.startsWith(prefix));
			strictEqual(afterFire.length, 3, `expected error A logged again after reset, got ${JSON.stringify(afterFire)}`);
			strictEqual(afterFire[2], `${prefix}no enabled bot to wake`);
		} finally {
			await daemon?.stop("SIGTERM");
		}
	});
} finally {
	rmSync(temp, { recursive: true, force: true });
}

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed ? 1 : 0);
