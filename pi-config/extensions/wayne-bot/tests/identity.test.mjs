/**
 * U10: `bot new` writes AGENTS.md — the bot's identity as omp context files (D31) — from the template, never
 * overwriting an edited file, and the package carries no identity code (no identityMessage, no `context`
 * hook, nothing that cuts MEMORY.md lines).
 *
 *   node tests/identity.test.mjs
 */
import { ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti, PI } from "./host.mjs";

const PKG = dirname(dirname(fileURLToPath(import.meta.url)));

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

const { createBot } = await jiti.import("../bots/registry.ts");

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

const tmp = mkdtempSync(join(tmpdir(), "wayne-identity-"));
const root = join(tmp, "bots");
process.env.WAYNE_BOTS_DIR = root;

try {
	await check("U10: createBot writes AGENTS.md — the name, the MEMORY/SOUL rules, and both imports", () => {
		const two = createBot("two", { name: "Two" }, root);
		const file = join(two.home, "AGENTS.md");
		ok(existsSync(file), `missing ${file}`);
		const text = readFileSync(file, "utf8");
		ok(text.includes("You are Two. This folder is your home."), text);
		ok(/MEMORY\.md[^\n]*200 lines/.test(text), `the MEMORY.md rule is missing:\n${text}`);
		ok(/SOUL\.md[^\n]*only when Wayne asks/i.test(text), `the SOUL.md rule is missing:\n${text}`);
		ok(text.includes("@SOUL.md"), text);
		ok(text.includes("@MEMORY.md"), text);
		// the template keeps the placeholder, so each bot gets its own name
		const template = readFileSync(join(PKG, "templates", "AGENTS.md"), "utf8");
		ok(template.includes("<name>"), "the template must keep the <name> placeholder");
		ok(template.includes("You are <name>. This folder is your home."), template);
		const three = createBot("three", {}, root);
		const threeText = readFileSync(join(three.home, "AGENTS.md"), "utf8");
		ok(threeText.includes("You are three."), threeText);
	});

	await check("U10: a second createBot leaves an edited AGENTS.md byte-equal", () => {
		const file = join(root, "two", "AGENTS.md");
		const edited = "# MY EDITED IDENTITY\nI rewrote this.\n";
		writeFileSync(file, edited);
		createBot("two", { name: "Two" }, root);
		strictEqual(readFileSync(file, "utf8"), edited);
	});

	await check("U10: bot new reports created/kept AGENTS.md and never overwrites it", () => {
		const file = join(root, "two", "AGENTS.md");
		const edited = readFileSync(file, "utf8");
		const kept = spawnSync(join(PKG, "bin", "bot"), ["new", "two", "--name", "Two"], { encoding: "utf8", env: process.env });
		strictEqual(kept.status, 0, kept.stderr);
		ok(kept.stdout.includes(`kept ${file}`), kept.stdout);
		strictEqual(readFileSync(file, "utf8"), edited);
		const fresh = spawnSync(join(PKG, "bin", "bot"), ["new", "four"], { encoding: "utf8", env: process.env });
		strictEqual(fresh.status, 0, fresh.stderr);
		ok(fresh.stdout.includes(`created ${join(root, "four", "AGENTS.md")}`), fresh.stdout);
		ok(readFileSync(join(root, "four", "AGENTS.md"), "utf8").includes("You are four."), "the new bot's AGENTS.md carries its name");
	});

	await check("U10: the package has no identity code — no identityMessage, no context hook, no MEMORY.md cutting", () => {
		const files = [];
		const walk = (dir) => {
			for (const entry of readdirSync(dir, { withFileTypes: true })) {
				if (entry.name === "node_modules" || entry.name === ".git") continue;
				const full = join(dir, entry.name);
				if (entry.isDirectory()) walk(full);
				else if (entry.name.endsWith(".ts")) files.push(full);
			}
		};
		walk(PKG);
		ok(files.length > 10, `walked only ${files.length} .ts files`);
		for (const f of files) {
			const text = readFileSync(f, "utf8");
			ok(!text.includes("identityMessage"), `${f} references identityMessage`);
			ok(!/pi\s*\.\s*on\s*\(\s*["']context["']/.test(text), `${f} registers a context hook`);
			ok(
				!/MEMORY[^\n]{0,120}(?:split|slice|splice)\(/.test(text) && !/(?:split|slice|splice)\([^\n]{0,120}MEMORY/.test(text),
				`${f} cuts MEMORY.md lines`,
			);
		}
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
