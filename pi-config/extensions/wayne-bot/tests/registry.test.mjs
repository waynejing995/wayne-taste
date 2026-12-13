/**
 * U5, U7: the bot registry — listBots/findBot/defaultBotSlug/createBot/leaseIds.
 *
 * State lives under a mktemp dir (WAYNE_BOTS_DIR passed explicitly); nothing touches ~/.wayne.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { BotConfigError, BotNotFound, createBot, defaultBotSlug, findBot, leaseIds, listBots } = await jiti.import("../bots/registry.ts");
const { bot: botCli } = await jiti.import("../bots/cli.ts");
const { Heartbeat } = await jiti.import("../bots/heartbeat.ts");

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

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-registry-"));
try {
	const root = join(tmp, "bots");

	await check("U5: a missing bots root lists no bots", () => {
		deepStrictEqual(listBots(join(tmp, "none")), []);
	});

	await check("U5: listBots reads root/*/bot.yaml with defaults, sorted by slug", () => {
		// `wayne` sets every key; `two` sets only the required ones.
		mkdirSync(join(root, "wayne"), { recursive: true });
		writeFileSync(join(root, "wayne", "bot.yaml"), "id: id-one\nname: Wayne\ninbox: /tmp/wayne-inbox\nenabled: false\n");
		mkdirSync(join(root, "two"), { recursive: true });
		writeFileSync(join(root, "two", "bot.yaml"), "id: id-two\nname: Two\n");
		mkdirSync(join(root, "Not_a-slug"), { recursive: true });
		writeFileSync(join(root, "Not_a-slug", "bot.yaml"), "id: x\nname: x\n");
		mkdirSync(join(root, "no-yaml"), { recursive: true });

		const bots = listBots(root);
		deepStrictEqual(
			bots.map((b) => [b.slug, b.name]),
			[
				["two", "Two"],
				["wayne", "Wayne"],
			],
		);
		const [two, wayne] = bots;
		strictEqual(two.inbox, join(root, "two", "inbox"));
		strictEqual(two.enabled, true);
		strictEqual(two.home, join(root, "two"));
		strictEqual(wayne.inbox, "/tmp/wayne-inbox");
		strictEqual(wayne.enabled, false);
	});

	await check("U5: defaultBotSlug is $WAYNE_BOT else wayne", () => {
		const saved = process.env.WAYNE_BOT;
		delete process.env.WAYNE_BOT;
		strictEqual(defaultBotSlug(), "wayne");
		process.env.WAYNE_BOT = "other";
		strictEqual(defaultBotSlug(), "other");
		if (saved === undefined) delete process.env.WAYNE_BOT;
		else process.env.WAYNE_BOT = saved;
	});

	await check("U5: findBot finds, and throws BotConfigError or BotNotFound", () => {
		strictEqual(findBot("wayne", root).name, "Wayne");
		throws(() => findBot("none-such", root), BotNotFound);
		mkdirSync(join(root, "broken"), { recursive: true });
		writeFileSync(join(root, "broken", "bot.yaml"), "id: [1]\nname: Broken\n");
		try {
			findBot("broken", root);
			throw new Error("findBot(broken) did not throw");
		} catch (e) {
			ok(e instanceof BotConfigError, `expected BotConfigError, got ${e}`);
			strictEqual(e.file, join(root, "broken", "bot.yaml"));
		}
	});

	await check("U5: createBot seeds the profile and the inbox, and never overwrites", () => {
		const slug = "probe-bot";
		const home = join(root, slug);
		mkdirSync(home, { recursive: true });
		const soul = "pre-existing soul bytes\n";
		writeFileSync(join(home, "SOUL.md"), soul);

		const bot = createBot(slug, { name: "Probe" }, root);
		strictEqual(bot.name, "Probe");
		strictEqual(bot.inbox, join(home, "inbox"));
		strictEqual(bot.enabled, true);
		ok(bot.id && bot.id.length > 10, `id ${bot.id}`);
		ok(existsSync(join(home, "bot.yaml")), "bot.yaml");
		strictEqual(readFileSync(join(home, "SOUL.md"), "utf8"), soul);
		strictEqual(readFileSync(join(home, "MEMORY.md"), "utf8"), readFileSync(join(here, "..", "templates", "MEMORY.md"), "utf8"));
		strictEqual(readFileSync(join(home, "inbox", "rules.yaml"), "utf8"), readFileSync(join(here, "..", "inbox", "templates", "rules.yaml"), "utf8"));
		ok(existsSync(join(home, "inbox", "cursors")), "cursors/");

		// Idempotent: a second run keeps every file byte-equal.
		const again = createBot(slug, { name: "Renamed" }, root);
		strictEqual(again.name, "Probe");
		strictEqual(again.id, bot.id);
		strictEqual(readFileSync(join(home, "SOUL.md"), "utf8"), soul);
	});

	await check("U5: createBot with --inbox seeds that dir, and rejects bad slugs", () => {
		const dir = join(tmp, "elsewhere-inbox");
		const bot = createBot("moved", { inbox: dir }, root);
		strictEqual(bot.inbox, dir);
		ok(existsSync(join(dir, "rules.yaml")), "rules.yaml in the given dir");
		for (const slug of ["Two", "1x", "a".repeat(32), "-x", "x_y"]) throws(() => createBot(slug, {}, root), BotConfigError);
		// The full allowed shape: a lowercase letter then up to 30 of [a-z0-9-].
		createBot("a".repeat(31), {}, root);
		ok(!existsSync(join(root, "Two")), "a rejected slug creates nothing");
	});

	await check("U7: leaseIds derive from the inbox dir only", () => {
		const a = { id: "1", slug: "a", name: "A", home: join(root, "a"), inbox: "/x/inbox", enabled: true };
		const b = { id: "2", slug: "b", name: "B", home: join(root, "b"), inbox: "/x/inbox", enabled: true };
		deepStrictEqual(leaseIds(a), leaseIds(b));
		deepStrictEqual(leaseIds(a), { heartbeat: "wayne-inbox-schedule:/x/inbox", home: "wayne-inbox:/x/inbox" });
	});

	await check("U6: broken bot.yaml variants isolate only broken bot; Heartbeat ticks wayne/two and handles disable/enable", async () => {
		const u6Root = join(tmp, "u6-bots");
		const origBotsDir = process.env.WAYNE_BOTS_DIR;
		process.env.WAYNE_BOTS_DIR = u6Root;
		try {
			createBot("wayne", { name: "Wayne" }, u6Root);
			createBot("two", { name: "Two" }, u6Root);
			const brokenFile = join(u6Root, "broken", "bot.yaml");
			mkdirSync(dirname(brokenFile), { recursive: true });

			const variants = [
				"name: [unterminated\n",
				"name: Broken\n",
				"id: b-1\n",
				"id: 123\nname: Broken\n",
				"id: b-1\nname: [Broken]\n",
			];
			for (const yamlText of variants) {
				writeFileSync(brokenFile, yamlText);
				const entries = listBots(u6Root);
				const slugs = entries.filter((e) => !(e instanceof BotConfigError)).map((e) => e.slug);
				const errs = entries.filter((e) => e instanceof BotConfigError);
				deepStrictEqual(slugs, ["two", "wayne"]);
				strictEqual(errs.length, 1);
				strictEqual(errs[0].file, brokenFile);
				ok(errs[0].message.includes("broken/bot.yaml"), errs[0].message);
			}

			const ticked = [];
			const closed = [];
			const statuses = [];
			const hb = new Heartbeat({
				bots: () => listBots(u6Root),
				claim: async () => ({ close: () => {} }),
				host: (b) => ({
					bot: b,
					tick() {
						ticked.push(b.slug);
					},
					close() {
						closed.push(b.slug);
					},
				}),
				now: () => ({ wall: 1_700_000_000_000, mono: 10_000 }),
				status: (line) => statuses.push(line),
				setInterval: () => 1,
				clearInterval: () => {},
			});

			hb.tick("timer");
			await new Promise((r) => setTimeout(r, 30));
			ok(ticked.includes("wayne") && ticked.includes("two") && !ticked.includes("broken"), ticked.join(","));
			ok(statuses.at(-1)?.includes("broken/bot.yaml"), statuses.at(-1));

			// Disable two -> tick closes two's host
			await botCli(["disable", "two"]);
			ticked.length = 0;
			hb.tick("timer");
			ok(closed.includes("two"), closed.join(","));
			deepStrictEqual(hb.hosted().map((h) => h.bot), ["wayne"]);
			deepStrictEqual(ticked, ["wayne"]);

			// Enable two -> tick re-hosts and ticks two
			await botCli(["enable", "two"]);
			ticked.length = 0;
			hb.tick("timer");
			await new Promise((r) => setTimeout(r, 30));
			ok(hb.hosted().some((h) => h.bot === "two"), JSON.stringify(hb.hosted()));
			ok(ticked.includes("two"), ticked.join(","));

			hb.stop();
		} finally {
			if (origBotsDir === undefined) delete process.env.WAYNE_BOTS_DIR;
			else process.env.WAYNE_BOTS_DIR = origBotsDir;
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
	console.error(`${failed} check(s) failed`);
	process.exit(1);
}
