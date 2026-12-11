/**
 * Colleague Bots roster generation, replacement, registry `role`, syncColleagues, and `bin/bot` integration.
 *
 * State lives under a mktemp dir (WAYNE_BOTS_DIR / HOME); nothing touches ~/.wayne.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const bin = join(here, "..", "bin", "bot");
const jiti = createJiti(import.meta.url, { interopDefault: true });
const { BEGIN, END, applyColleagues, renderColleagues, syncColleagues } = await jiti.import("../bots/colleagues.ts");
const { BotConfigError, createBot, findBot } = await jiti.import("../bots/registry.ts");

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

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-colleagues-"));
try {
	await check("renderColleagues renders sorted table with (you), enabled/disabled, missing role, and is deterministic", () => {
		const bots = [
			{ id: "2", slug: "zeta", name: "Zeta", role: "ops", home: "/bots/zeta", inbox: "/bots/zeta/inbox", enabled: false },
			{ id: "1", slug: "alpha", name: "Alpha", home: "/bots/alpha", inbox: "/bots/alpha/inbox", enabled: true },
		];
		const block = renderColleagues("alpha", bots);
		const lines = block.split("\n");
		strictEqual(lines[0], BEGIN);
		strictEqual(lines.at(-1), END);
		strictEqual(lines[1], "_Generated from `bot.yaml` — run `wb bot new|edit|enable|disable|rm` to change it._");
		ok(block.includes("| Bot | Name | Role | Status | Home |"), block);
		const alphaRow = lines.find((l) => l.startsWith("| alpha "));
		const zetaRow = lines.find((l) => l.startsWith("| zeta "));
		strictEqual(alphaRow, "| alpha (you) | Alpha | — | enabled | /bots/alpha |");
		strictEqual(zetaRow, "| zeta | Zeta | ops | disabled | /bots/zeta |");
		ok(lines.indexOf(alphaRow) < lines.indexOf(zetaRow), "rows must be sorted by slug");
		strictEqual(renderColleagues("alpha", bots.slice().reverse()), block, "deterministic regardless of input order");
	});

	await check("applyColleagues handles markers, heading-only, absent heading, and malformed markers", () => {
		const block = `${BEGIN}\n| Bot |\n${END}`;

		// Case 1: markers present -> replace inclusive, preserve surrounding bytes
		const pre = "# Header\nKeep before.\n\n";
		const post = "\n\nKeep after.\n";
		const replaced = applyColleagues(`${pre}${BEGIN}\nstale\n${END}${post}`, block);
		strictEqual(replaced, `${pre}${block}${post}`);

		// Case 2: heading only -> insert right after heading (blank-line separated), preserve trailing lines
		const withHeading = "# SOUL\n\n## Colleague Bots\n\nHand-written note.\n";
		strictEqual(
			applyColleagues(withHeading, block),
			`# SOUL\n\n## Colleague Bots\n\n${block}\n\nHand-written note.\n`,
		);
		strictEqual(
			applyColleagues("# SOUL\n\n## Colleague Bots", block),
			`# SOUL\n\n## Colleague Bots\n\n${block}\n`,
		);

		// Case 3: neither -> append at end
		const plain = "# SOUL\n\nCustom text.\n";
		strictEqual(applyColleagues(plain, block), `${plain}\n## Colleague Bots\n\n${block}\n`);

		// Malformed markers: only BEGIN, only END, or END before BEGIN
		throws(() => applyColleagues(`${BEGIN}\nmissing end\n`, block), /without/);
		throws(() => applyColleagues(`missing begin\n${END}\n`, block), /without/);
		throws(() => applyColleagues(`${END}\n${BEGIN}\n`, block), /before/);
	});

	await check("registry reads optional role and rejects non-string role with BotConfigError", () => {
		const rRoot = join(tmp, "reg-bots");
		const created = createBot("lead", { name: "Lead", role: "coordinator" }, rRoot);
		strictEqual(created.role, "coordinator");
		strictEqual(findBot("lead", rRoot).role, "coordinator");
		const yamlBefore = readFileSync(join(rRoot, "lead", "bot.yaml"), "utf8");
		ok(yamlBefore.includes('role: "coordinator"'), yamlBefore);
		createBot("lead", { name: "Other", role: "different" }, rRoot);
		strictEqual(readFileSync(join(rRoot, "lead", "bot.yaml"), "utf8"), yamlBefore, "existing bot.yaml kept byte-equal");

		const plain = createBot("plain", {}, rRoot);
		strictEqual(plain.role, undefined);
		ok(!readFileSync(join(rRoot, "plain", "bot.yaml"), "utf8").includes("role:"), "role omitted when unset");

		mkdirSync(join(rRoot, "badrole"), { recursive: true });
		const badFile = join(rRoot, "badrole", "bot.yaml");
		writeFileSync(badFile, "id: b1\nname: Bad\nrole: [1, 2]\n");
		throws(() => findBot("badrole", rRoot), (e) => e instanceof BotConfigError && e.file === badFile);
	});

	await check("syncColleagues writes only changed files, skips broken profiles/markers, creates missing SOUL.md", async () => {
		const sRoot = join(tmp, "sync-bots");
		const a = createBot("alpha", { name: "Alpha", role: "lead" }, sRoot);
		const b = createBot("beta", { name: "Beta" }, sRoot);
		const badMarkers = createBot("gam", { name: "Gamma" }, sRoot);

		// Remove beta's SOUL.md to test creation; add broken bot.yaml; break gam's markers.
		unlinkSync(join(b.home, "SOUL.md"));
		mkdirSync(join(sRoot, "broken"), { recursive: true });
		writeFileSync(join(sRoot, "broken", "bot.yaml"), "id: 1\nname: {\n");
		writeFileSync(join(badMarkers.home, "SOUL.md"), `Custom\n${BEGIN}\nunclosed\n`);

		const first = syncColleagues(sRoot);
		deepStrictEqual(first.changed, ["alpha", "beta"]);
		strictEqual(first.errors.length, 2, JSON.stringify(first.errors));
		ok(first.errors.some((e) => e.includes("broken/bot.yaml")), JSON.stringify(first.errors));
		ok(first.errors.some((e) => e.includes(join(badMarkers.home, "SOUL.md"))), JSON.stringify(first.errors));

		ok(existsSync(join(b.home, "SOUL.md")), "missing SOUL.md created");
		const betaSoul = readFileSync(join(b.home, "SOUL.md"), "utf8");
		ok(betaSoul.startsWith("## Colleague Bots\n\n"), betaSoul);
		ok(betaSoul.includes("| alpha | Alpha | lead | enabled |"), betaSoul);
		ok(betaSoul.includes("| beta (you) | Beta | — | enabled |"), betaSoul);
		strictEqual(readdirSync(a.home).some((f) => f.includes(".tmp")), false, "no temp file left behind");

		// Second run: unchanged -> changed empty, mtime and inode preserved
		const statA = statSync(join(a.home, "SOUL.md"), { bigint: true });
		const statB = statSync(join(b.home, "SOUL.md"), { bigint: true });
		await new Promise((r) => setTimeout(r, 15));
		const second = syncColleagues(sRoot);
		deepStrictEqual(second.changed, []);
		const statA2 = statSync(join(a.home, "SOUL.md"), { bigint: true });
		const statB2 = statSync(join(b.home, "SOUL.md"), { bigint: true });
		strictEqual(statA2.mtimeNs, statA.mtimeNs);
		strictEqual(statA2.ino, statA.ino);
		strictEqual(statB2.mtimeNs, statB.mtimeNs);
		strictEqual(statB2.ino, statB.ino);
	});

	await check("bin/bot new --role and disable/enable refresh every bot's Colleague Bots block", () => {
		const cliRoot = join(tmp, "cli-bots");
		const env = { ...process.env, WAYNE_BOTS_DIR: cliRoot, HOME: join(tmp, "cli-home") };
		const run = (args) => spawnSync(bin, args, { encoding: "utf8", env });

		const r1 = run(["new", "a", "--name", "Alpha"]);
		strictEqual(r1.status, 0, r1.stderr);
		ok(r1.stdout.includes("colleagues: refreshed 1 bot(s)"), r1.stdout);

		const r2 = run(["new", "x", "--name", "Xray", "--role", "r"]);
		strictEqual(r2.status, 0, r2.stderr);
		ok(r2.stdout.includes("colleagues: refreshed 2 bot(s)"), r2.stdout);

		const soulA1 = readFileSync(join(cliRoot, "a", "SOUL.md"), "utf8");
		const soulX1 = readFileSync(join(cliRoot, "x", "SOUL.md"), "utf8");
		ok(soulA1.includes(`| a (you) | Alpha | — | enabled | ${join(cliRoot, "a")} |`), soulA1);
		ok(soulA1.includes(`| x | Xray | r | enabled | ${join(cliRoot, "x")} |`), soulA1);
		ok(soulX1.includes(`| x (you) | Xray | r | enabled | ${join(cliRoot, "x")} |`), soulX1);

		const r3 = run(["disable", "x"]);
		strictEqual(r3.status, 0, r3.stderr);
		ok(r3.stdout.includes("colleagues: refreshed 2 bot(s)"), r3.stdout);
		const soulA2 = readFileSync(join(cliRoot, "a", "SOUL.md"), "utf8");
		ok(soulA2.includes(`| x | Xray | r | disabled | ${join(cliRoot, "x")} |`), soulA2);
		ok(soulA2.includes("Do the smallest thing that solves the real problem"), "template content preserved");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
	console.error(`${failed} check(s) failed`);
	process.exit(1);
}
