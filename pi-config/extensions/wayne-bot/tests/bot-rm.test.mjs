/**
 * `bot rm`: each refusal leaves the profile dir intact; a dry run changes nothing; `--yes` removes the profile dir,
 * keeps an inbox dir outside it, and drops the bot from another bot's Colleague Bots roster.
 *
 * Runs `bin/bot` against a mktemp bots root. Leases go through an injected reader (`removeBot`'s `lease` dep), so the
 * test never sees a live lease. The default-bot refusal uses WAYNE_BOT, the unknown-slug case the CLI error text.
 */
import { ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { removeBot } from "../bots/remove.ts";
import { BEGIN } from "../bots/colleagues.ts";
import { createBot } from "../bots/registry.ts";
import { openStore } from "../inbox/cli/store.ts";
import { openSqlite } from "../inbox/cli/sqlite.ts";
import { withRead } from "../state/db.ts";
import { readLive } from "../state/rows.ts";

const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "bot");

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

const noLeases = { lease: { describeOwner: () => "", listOwners: async () => [] } };
const ROW = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink\n1\tk\tsubj\t2026-12-07 00:00\ttest\tlog\tlog\topen\t\tnote\t\n";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-rm-"));
try {
	const root = join(tmp, "bots");
	const env = { ...process.env, WAYNE_BOTS_DIR: root, WAYNE_BOT: "wayne", HOME: join(tmp, "home") };
	const run = (args, e = env) => spawnSync(bin, args, { encoding: "utf8", env: e });
	const home = (slug) => join(root, slug);

	/** A disabled bot with its own inbox under its home, for the refusal and removal cases. */
	const disabledBot = (slug, extra = {}) => {
		createBot(slug, { name: slug, role: `${slug} role` }, root);
		const yaml = join(home(slug), "bot.yaml");
		writeFileSync(yaml, readFileSync(yaml, "utf8").replace("enabled: true", "enabled: false"));
		return slug;
	};

	await check("bot rm: an enabled bot is refused and its profile dir stays", async () => {
		createBot("alpha", { name: "Alpha" }, root);
		await removeBot("alpha", { yes: true }, { root, ...noLeases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => ok(e.message.includes("refuses to remove alpha: it is enabled; run 'wb bot disable alpha' first"), e.message),
		);
		ok(existsSync(join(home("alpha"), "bot.yaml")), "profile dir must stay");
	});

	await check("bot rm: a held home lease (injected owners) is refused and nothing is removed", async () => {
		const slug = disabledBot("beta");
		const leases = {
			lease: {
				describeOwner: (o) => `pid ${o.pid}, session ${o.sessionId}`,
				listOwners: async () => [{ chatId: `wayne-inbox:${join(home(slug), "inbox")}`, pid: process.pid + 1, sessionId: "s1", cwd: "/x", since: "t" }],
			},
		};
		await removeBot(slug, { yes: true }, { root, ...leases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => ok(e.message.includes("a live lease is held") && e.message.includes("pid"), e.message),
		);
		ok(existsSync(join(home(slug), "bot.yaml")), "profile dir must stay");
	});

	await check("bot rm: a home lease held by this process is refused and the profile dir stays", async () => {
		const slug = disabledBot("self");
		const leases = {
			lease: {
				describeOwner: (o) => `pid ${o.pid}, session ${o.sessionId}`,
				listOwners: async () => [{ chatId: `wayne-inbox:${join(home(slug), "inbox")}`, pid: process.pid, sessionId: "self", cwd: "/x", since: "t" }],
			},
		};
		await removeBot(slug, { yes: true }, { root, ...leases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => ok(e.message.includes("a live lease is held") && e.message.includes("pid"), e.message),
		);
		ok(existsSync(join(home(slug), "bot.yaml")), "profile dir must stay");
	});

	await check("bot rm: a held heartbeat lease is refused too", async () => {
		const slug = "beta";
		const leases = {
			lease: {
				describeOwner: () => "pid 1",
				listOwners: async () => [{ chatId: `wayne-inbox-schedule:${join(home(slug), "inbox")}`, pid: process.pid + 1, sessionId: "s2", cwd: "/x", since: "t" }],
			},
		};
		await removeBot(slug, { yes: true }, { root, ...leases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => ok(e.message.includes("refuses to remove beta"), e.message),
		);
		ok(existsSync(join(home(slug), "bot.yaml")), "profile dir must stay");
	});

	await check("bot rm: unarchived inbox rows are refused with their count; archived rows do not block", async () => {
		const slug = "gamma";
		disabledBot(slug);
		const ledger = join(home(slug), "inbox", "ledger.tsv");
		writeFileSync(ledger, ROW + "2\tk2\tsubj2\t2026-12-07 00:00\ttest\tlog\tlog\topen\t\tnote\t\n");
		// First access imports the TSV into wayne-bot.sqlite; readLive then sees the two live rows.
		strictEqual(readLive(openStore(join(home(slug), "inbox"), slug, root)).length, 2);
		await removeBot(slug, { yes: true }, { root, ...noLeases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => ok(e.message.includes("refuses to remove gamma: 2 unarchived inbox row(s)") && e.message.includes("inbox --bot gamma done"), e.message),
		);
		ok(existsSync(join(home(slug), "bot.yaml")), "profile dir must stay");
	});

	await check("bot rm: an unimported legacy bot's refusal and dry run write nothing", async () => {
		const freshRoot = join(tmp, "peek-bots");
		const stateDb = join(freshRoot, "wayne-bot.sqlite");
		const disabled = (slug) => {
			createBot(slug, { name: slug }, freshRoot);
			const yaml = join(freshRoot, slug, "bot.yaml");
			writeFileSync(yaml, readFileSync(yaml, "utf8").replace("enabled: true", "enabled: false"));
			return join(freshRoot, slug);
		};

		// lambda: an unarchived legacy row refuses both the dry run and --yes, changing nothing.
		const lambdaHome = disabled("lambda");
		writeFileSync(join(lambdaHome, "inbox", "ledger.tsv"), ROW);
		const ledgerBefore = readFileSync(join(lambdaHome, "inbox", "ledger.tsv"), "utf8");
		const rulesBefore = readFileSync(join(lambdaHome, "inbox", "rules.yaml"), "utf8");
		for (const yes of [false, true]) {
			await removeBot("lambda", { yes }, { root: freshRoot, ...noLeases }).then(
				() => {
					throw new Error("expected refusal");
				},
				(e) => ok(e.message.includes("refuses to remove lambda: 1 unarchived inbox row(s)") && e.message.includes("inbox --bot lambda done"), e.message),
			);
			ok(!existsSync(stateDb), `refusal (yes: ${yes}) must not create wayne-bot.sqlite`);
			ok(!existsSync(join(lambdaHome, "inbox", "ledger.tsv.migrated")), "refusal must not leave a .migrated sidecar");
			ok(!existsSync(join(lambdaHome, "inbox", "ledger.tsv.lock")), "refusal must not leave a lock");
			strictEqual(readFileSync(join(lambdaHome, "inbox", "ledger.tsv"), "utf8"), ledgerBefore, "refusal must not touch ledger.tsv");
			strictEqual(readFileSync(join(lambdaHome, "inbox", "rules.yaml"), "utf8"), rulesBefore, "refusal must not touch rules.yaml");
			ok(existsSync(join(lambdaHome, "bot.yaml")), "profile dir must stay");
		}

		// kappa: an archive-only legacy bot. The dry run prints the plan and still writes nothing.
		const kappaHome = disabled("kappa");
		writeFileSync(join(kappaHome, "inbox", "archive.tsv"), ROW);
		const archiveBefore = readFileSync(join(kappaHome, "inbox", "archive.tsv"), "utf8");
		const plan = await removeBot("kappa", { yes: false }, { root: freshRoot, ...noLeases });
		ok(plan.includes(`would remove ${kappaHome}`), plan);
		ok(plan.includes("1 unimported legacy archived row(s) would be imported into"), plan);
		ok(!existsSync(stateDb), "dry run must not create wayne-bot.sqlite");
		strictEqual(readFileSync(join(kappaHome, "inbox", "archive.tsv"), "utf8"), archiveBefore, "dry run must not touch archive.tsv");
		ok(existsSync(join(kappaHome, "bot.yaml")), "dry run must not touch the profile dir");

		// Removal: the legacy archive is imported before the profile dir goes, so its rows survive.
		const out = await removeBot("kappa", { yes: true }, { root: freshRoot, ...noLeases });
		ok(out.includes("removed kappa"), out);
		ok(!existsSync(kappaHome), "profile dir must be gone");
		strictEqual(withRead(freshRoot, undefined, (db) => db.prepare("SELECT COUNT(*) AS n FROM inbox_rows WHERE bot_slug = ? AND archived = 1").get("kappa").n), 1);

		// mu: an unimported legacy inbox.sqlite is peeked read-only; refusal leaves both inbox.sqlite and freshRoot2 untouched.
		const freshRoot2 = join(tmp, "peek-sqlite-bots");
		const stateDb2 = join(freshRoot2, "wayne-bot.sqlite");
		createBot("mu", { name: "mu" }, freshRoot2);
		writeFileSync(join(freshRoot2, "mu", "bot.yaml"), readFileSync(join(freshRoot2, "mu", "bot.yaml"), "utf8").replace("enabled: true", "enabled: false"));
		const muInboxSqlite = join(freshRoot2, "mu", "inbox", "inbox.sqlite");
		const legacyDb = openSqlite(muInboxSqlite);
		legacyDb.exec("CREATE TABLE rows (id INTEGER, archived INTEGER)");
		legacyDb.prepare("INSERT INTO rows (id, archived) VALUES (1, 0), (2, 1)").run();
		legacyDb.close();
		const sqliteBefore = readFileSync(muInboxSqlite);
		await removeBot("mu", { yes: false }, { root: freshRoot2, ...noLeases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => ok(e.message.includes("refuses to remove mu: 1 unarchived inbox row(s)"), e.message),
		);
		ok(!existsSync(stateDb2), "legacy inbox.sqlite refusal must not create wayne-bot.sqlite");
		ok(!existsSync(`${muInboxSqlite}.migrated`), "legacy inbox.sqlite refusal must not create .migrated");
		ok(readFileSync(muInboxSqlite).equals(sqliteBefore), "legacy inbox.sqlite must stay byte-identical");
	});

	await check("bot rm: the default bot is refused even when disabled", async () => {
		createBot("wayne", { name: "Wayne", inbox: join(tmp, "wayne-inbox") }, root);
		const yaml = join(home("wayne"), "bot.yaml");
		writeFileSync(yaml, readFileSync(yaml, "utf8").replace("enabled: true", "enabled: false"));
		await removeBot("wayne", { yes: true }, { root, ...noLeases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => ok(e.message.includes("refuses to remove wayne: it is the default bot"), e.message),
		);
		ok(existsSync(join(home("wayne"), "bot.yaml")), "profile dir must stay");
	});

	await check("bot rm: another bot's inbox or home nested under this home is refused and neither dir is deleted", async () => {
		const nestRoot = join(tmp, "nest-bots");
		const alphaHome = join(nestRoot, "alpha");
		const betaInbox = join(alphaHome, "beta-inbox");
		const gammaHome = join(alphaHome, "gamma");
		createBot("alpha", { name: "Alpha" }, nestRoot);
		createBot("beta", { name: "Beta", inbox: betaInbox }, nestRoot);
		// gamma's home is its inbox, and that path sits inside alpha's home, so both checks name the same dir.
		createBot("gamma", { name: "Gamma", inbox: gammaHome }, nestRoot);
		for (const slug of ["alpha", "beta", "gamma"]) {
			const yaml = join(nestRoot, slug, "bot.yaml");
			writeFileSync(yaml, readFileSync(yaml, "utf8").replace("enabled: true", "enabled: false"));
		}
		mkdirSync(gammaHome, { recursive: true });
		writeFileSync(join(betaInbox, "marker"), "keep");
		writeFileSync(join(gammaHome, "marker"), "keep");
		await removeBot("alpha", { yes: true }, { root: nestRoot, ...noLeases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => {
				ok(e.message.includes("refuses to remove alpha"), e.message);
				ok(e.message.includes("beta") && e.message.includes(`inbox ${betaInbox}`), e.message);
				ok(e.message.includes("gamma") && e.message.includes(`inbox ${gammaHome}`), e.message);
			},
		);
		ok(existsSync(join(alphaHome, "bot.yaml")), "alpha profile dir must stay");
		ok(existsSync(join(betaInbox, "marker")), "nested inbox must stay");
		ok(existsSync(join(gammaHome, "marker")), "nested gamma inbox must stay");
		ok(existsSync(join(nestRoot, "gamma", "bot.yaml")), "gamma profile dir must stay");
		ok(existsSync(join(nestRoot, "beta", "bot.yaml")), "beta profile dir must stay");
	});

	await check("bot rm: a dry run reports the inbox goes with it when inbox is the home", async () => {
		const sameRoot = join(tmp, "same-bots");
		const sameHome = join(sameRoot, "iota");
		createBot("iota", { name: "Iota", inbox: sameHome }, sameRoot);
		const yaml = join(sameHome, "bot.yaml");
		writeFileSync(yaml, readFileSync(yaml, "utf8").replace("enabled: true", "enabled: false"));
		const out = await removeBot("iota", { yes: false }, { root: sameRoot, ...noLeases });
		ok(out.includes(`inbox ${sameHome} goes with it`), out);
		ok(existsSync(yaml), "dry run must not touch the dir");
	});

	await check("bot rm: an inbox dir shared with another profile is refused, both ways", async () => {
		// Its own root: two disabled sharers of one dir make `bot ls` fail loud, which is not this case's subject.
		const sharedRoot = join(tmp, "shared-bots");
		const shared = join(tmp, "shared-inbox");
		createBot("delta", { name: "Delta", inbox: shared }, sharedRoot);
		createBot("epsilon", { name: "Epsilon", inbox: shared }, sharedRoot);
		for (const slug of ["delta", "epsilon"]) {
			const yaml = join(sharedRoot, slug, "bot.yaml");
			writeFileSync(yaml, readFileSync(yaml, "utf8").replace("enabled: true", "enabled: false"));
		}
		await removeBot("delta", { yes: true }, { root: sharedRoot, ...noLeases }).then(
			() => {
				throw new Error("expected refusal");
			},
			(e) => ok(e.message.includes("refuses to remove delta: its inbox") && e.message.includes("shared with epsilon"), e.message),
		);
		ok(existsSync(join(sharedRoot, "delta", "bot.yaml")), "profile dir must stay");
		ok(existsSync(join(shared, "rules.yaml")), "shared inbox must stay");
	});

	await check("bot rm: a dry run prints the plan and changes nothing", async () => {
		const slug = disabledBot("zeta");
		const before = readFileSync(join(home(slug), "bot.yaml"), "utf8");
		const r = run(["rm", slug]);
		strictEqual(r.status, 0, r.stderr);
		for (const want of [`would remove ${home(slug)}`, "goes with it", "archived row(s)", "rerun with --yes to remove"]) ok(r.stdout.includes(want), `${want} not in\n${r.stdout}`);
		strictEqual(readFileSync(join(home(slug), "bot.yaml"), "utf8"), before);
		ok(existsSync(join(home(slug), "SOUL.md")), "dry run must not touch the dir");
	});

	await check("bot rm --yes removes the profile dir, keeps an outside inbox, and refreshes the roster", async () => {
		const outside = join(tmp, "outside-inbox");
		createBot("eta", { name: "Eta", inbox: outside, role: "eta role" }, root);
		createBot("theta", { name: "Theta", role: "theta role" }, root);
		// eta is disabled so it can go; theta's roster must list eta before the removal.
		const etaYaml = join(home("eta"), "bot.yaml");
		writeFileSync(etaYaml, readFileSync(etaYaml, "utf8").replace("enabled: true", "enabled: false"));
		// `bot new` refreshes every roster; the disable above did not, so sync now to see eta listed.
		strictEqual(run(["new", "theta"]).status, 0);
		ok(readFileSync(join(home("theta"), "SOUL.md"), "utf8").includes("| eta | Eta | eta role | disabled |"), "eta listed before removal");

		const out = await removeBot("eta", { yes: true }, { root, ...noLeases });
		ok(out.includes("removed eta"), out);
		ok(out.includes("colleagues: refreshed"), out);
		ok(!existsSync(home("eta")), "profile dir must be gone");
		ok(existsSync(join(outside, "rules.yaml")), "outside inbox must stay");
		const soul = readFileSync(join(home("theta"), "SOUL.md"), "utf8");
		ok(!soul.includes("| eta |"), "theta's roster must drop eta");
		ok(soul.includes("| theta (you) |"), "theta's roster keeps itself");
		ok(soul.includes(BEGIN), "managed block stays");
	});

	await check("bot rm: an unknown slug errors and removes nothing", async () => {
		const r = run(["rm", "nobody"]);
		strictEqual(r.status, 1);
		ok(r.stderr.includes("Error: no bot 'nobody'; nothing to remove"), r.stderr);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
	console.error(`${failed} check(s) failed`);
	process.exit(1);
}
