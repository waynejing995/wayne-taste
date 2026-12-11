/**
 * `bot edit`: name and role rewrites in bot.yaml (comments, key order and unknown keys kept), role clearing,
 * the Colleague Bots roster refresh in every SOUL.md, no-op edits, and the error paths.
 *
 * State lives under a mktemp dir (WAYNE_BOTS_DIR / HOME); nothing touches ~/.wayne.
 */
import { ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { BEGIN, END } from "../bots/colleagues.ts";
import { createJiti } from "./host.mjs";

const bin = join(dirname(fileURLToPath(import.meta.url)), "..", "bin", "bot");
const jiti = createJiti(import.meta.url, { interopDefault: true });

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

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-edit-"));
try {
	const root = join(tmp, "bots");
	const env = { ...process.env, WAYNE_BOTS_DIR: root, HOME: join(tmp, "home") };
	const run = (args) => spawnSync(bin, args, { encoding: "utf8", env });
	const yamlOf = (slug) => readFileSync(join(root, slug, "bot.yaml"), "utf8");
	const soulOf = (slug) => readFileSync(join(root, slug, "SOUL.md"), "utf8");
	const blockCount = (text) => text.split(BEGIN).length - 1;

	strictEqual(run(["new", "alpha", "--name", "Alpha", "--role", "ops"]).status, 0);
	strictEqual(run(["new", "beta", "--name", "Beta"]).status, 0);
	// A hand-written profile: comment, order and an unknown key must survive an edit.
	writeFileSync(
		join(root, "beta", "bot.yaml"),
		`# beta: hand-kept profile\nid: beta-id\nname: "Beta"  # display\nzeta: keep-me\ninbox: ${JSON.stringify(join(root, "beta", "inbox"))}\nenabled: true\n`,
	);

	await check("bot edit --name persists the name; other keys, comments and key order survive", async () => {
		const r = run(["edit", "beta", "--name", "  Beta Two  "]);
		strictEqual(r.status, 0, r.stderr);
		ok(r.stdout.includes("edited beta: name Beta -> Beta Two"), r.stdout);
		const yaml = yamlOf("beta");
		ok(yaml.startsWith("# beta: hand-kept profile\nid: beta-id\n"), yaml);
		ok(yaml.includes(`name: "Beta Two" # display`), yaml);
		ok(yaml.includes("zeta: keep-me"), yaml);
		ok(yaml.indexOf("zeta:") < yaml.indexOf("inbox:"), yaml);
		const { findBot } = await jiti.import("../bots/registry.ts");
		const b = findBot("beta", root);
		strictEqual(b.name, "Beta Two");
		strictEqual(b.id, "beta-id");
		strictEqual(b.enabled, true);
	});

	await check("bot edit --role sets the role; the roster in another bot's SOUL.md shows it once", () => {
		const r = run(["edit", "beta", "--role", "backend"]);
		strictEqual(r.status, 0, r.stderr);
		ok(r.stdout.includes("role - -> backend"), r.stdout);
		ok(r.stdout.includes("colleagues: refreshed"), r.stdout);
		ok(soulOf("beta").includes("_Generated from `bot.yaml` — run `wb bot new|edit|enable|disable|rm` to change it._"), "roster header names bot edit");
		const soul = soulOf("alpha");
		strictEqual(blockCount(soul), 1, soul);
		const row = soul.split("\n").find((l) => l.startsWith("| beta "));
		strictEqual(row, `| beta | Beta Two | backend | enabled | ${join(root, "beta")} |`);
	});

	await check("bot edit repeated edits do not duplicate the Colleague Bots block", () => {
		strictEqual(run(["edit", "beta", "--name", "Beta Three"]).status, 0);
		strictEqual(run(["edit", "beta", "--role", "frontend"]).status, 0);
		for (const slug of ["alpha", "beta"]) {
			const soul = soulOf(slug);
			strictEqual(blockCount(soul), 1, `${slug}: ${soul}`);
			strictEqual(soul.split(END).length - 1, 1, `${slug}: ${soul}`);
		}
		const row = soulOf("alpha").split("\n").find((l) => l.startsWith("| beta "));
		ok(row.includes("| Beta Three | frontend |"), row);
	});

	await check("bot edit --role '' removes the role key and the roster shows the dash", () => {
		const r = run(["edit", "alpha", "--role", ""]);
		strictEqual(r.status, 0, r.stderr);
		ok(r.stdout.includes("role ops -> -"), r.stdout);
		ok(!/^role:/m.test(yamlOf("alpha")), yamlOf("alpha"));
		const row = soulOf("beta").split("\n").find((l) => l.startsWith("| alpha "));
		strictEqual(row, `| alpha | Alpha | — | enabled | ${join(root, "alpha")} |`);
	});

	await check("bot edit with the same values is a no-op: bot.yaml byte-equal, prints no change", () => {
		const before = yamlOf("beta");
		const r = run(["edit", "beta", "--name", "Beta Three", "--role", "frontend"]);
		strictEqual(r.status, 0, r.stderr);
		ok(r.stdout.includes("edited beta: no change"), r.stdout);
		strictEqual(yamlOf("beta"), before);
	});

	await check("bot edit without --name or --role is an error; bot.yaml unchanged", () => {
		const before = yamlOf("beta");
		const r = run(["edit", "beta"]);
		strictEqual(r.status, 1);
		ok(r.stderr.includes("edit needs --name or --role"), r.stderr);
		strictEqual(yamlOf("beta"), before);
	});

	await check("bot edit with an empty --name is an error; bot.yaml unchanged", () => {
		const before = yamlOf("beta");
		const r = run(["edit", "beta", "--name", "   "]);
		strictEqual(r.status, 1);
		ok(r.stderr.includes("--name must not be empty"), r.stderr);
		strictEqual(yamlOf("beta"), before);
	});

	await check("bot edit of an unknown slug is an error and creates nothing", () => {
		const r = run(["edit", "ghost", "--name", "Ghost"]);
		strictEqual(r.status, 1);
		ok(r.stderr.includes("no bot 'ghost'"), r.stderr);
		ok(!existsSync(join(root, "ghost")), "no profile folder for ghost");
	});

	await check("bot edit of a broken bot.yaml is an error and leaves the file as it was", () => {
		const broken = join(root, "broken");
		run(["new", "broken"]);
		writeFileSync(join(broken, "bot.yaml"), "id: 3\nname: {\n");
		const before = readFileSync(join(broken, "bot.yaml"), "utf8");
		const r = run(["edit", "broken", "--name", "X"]);
		strictEqual(r.status, 1);
		ok(r.stderr.includes(join(broken, "bot.yaml")), r.stderr);
		strictEqual(readFileSync(join(broken, "bot.yaml"), "utf8"), before);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

if (failed) {
	console.error(`${failed} check(s) failed`);
	process.exit(1);
}
