/**
 * U20 (S20): Caller scan over the repository and temp copies of the live host files.
 * Copies that already hold zero needle hits are migrated; otherwise host-migration.patch
 * must apply and leave zero hits. Never writes to the live files.
 */
import { strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const WAYNE_BOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = resolve(WAYNE_BOT, "..", "..", "..");
const NEEDLE = "extensions/" + "m365/bin/";
const PATCH =
	process.env.WAYNE_HOST_MIGRATION_PATCH ||
	"/root/.wayne/projects/waynejing995/wayne-taste/runs/inbox-bot/host-migration.patch";

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.error(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

function rgFiles(...paths) {
	const r = spawnSync("rg", ["-l", "--hidden", NEEDLE, "-g", "!.git/**", "-g", "!**/__pycache__/**", ...paths], { encoding: "utf8" });
	if (r.error) throw r.error;
	if (r.status !== 0 && r.status !== 1) throw new Error(`rg exited ${r.status}: ${r.stderr}`);
	return r.stdout.trim() ? r.stdout.trim().split("\n") : [];
}

await check("U20: repository has zero callers pointing at legacy bin path", () => {
	const hits = rgFiles(REPO);
	strictEqual(hits.length, 0, `unexpected caller(s) in repo:\n${hits.join("\n")}`);
});

await check("U20: temp copies of host files have zero callers pointing at legacy bin path, applying host-migration.patch only when a copy still has one", () => {
	const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-u20-"));
	try {
		const contextCopy = join(tmp, "root", ".wayne", "CONTEXT.md");
		const skillsCopy = join(tmp, "root", ".omp", "agent", "managed-skills");
		const claudeCopy = join(tmp, "work", "workspace_daily", "CLAUDE.md");
		const toolsCopy = join(tmp, "work", "workspace_daily", "tools");

		mkdirSync(join(tmp, "root", ".wayne"), { recursive: true });
		mkdirSync(join(tmp, "root", ".omp", "agent"), { recursive: true });
		mkdirSync(join(tmp, "work", "workspace_daily"), { recursive: true });

		cpSync("/root/.wayne/CONTEXT.md", contextCopy);
		cpSync("/root/.omp/agent/managed-skills", skillsCopy, { recursive: true });
		cpSync("/work/workspace_daily/CLAUDE.md", claudeCopy);
		cpSync("/work/workspace_daily/tools", toolsCopy, { recursive: true });

		const copies = [contextCopy, skillsCopy, claudeCopy, toolsCopy];
		if (rgFiles(...copies).length === 0) return;

		strictEqual(existsSync(PATCH), true, `missing host-migration.patch at ${PATCH}`);
		const init = spawnSync("git", ["-C", tmp, "init", "-q"], { encoding: "utf8" });
		strictEqual(init.status, 0, init.stderr);

		const chk = spawnSync("git", ["-C", tmp, "apply", "--check", PATCH], { encoding: "utf8" });
		strictEqual(chk.status, 0, `git apply --check failed:\n${chk.stderr}`);

		const app = spawnSync("git", ["-C", tmp, "apply", PATCH], { encoding: "utf8" });
		strictEqual(app.status, 0, `git apply failed:\n${app.stderr}`);

		const hits = rgFiles(...copies);
		strictEqual(hits.length, 0, `unexpected caller(s) after patch:\n${hits.join("\n")}`);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

if (failed > 0) process.exit(1);
