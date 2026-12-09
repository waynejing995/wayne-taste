import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openStore } from "../inbox/cli/store.ts";
import { makeBot } from "./helpers/bot-fixture.mjs";

const root = mkdtempSync(join(tmpdir(), "wayne-bot-board-cli-"));
const inboxRoot = join(root, "inbox");
mkdirSync(inboxRoot, { recursive: true });
writeFileSync(join(inboxRoot, "rules.yaml"), "schedule: []\n");
// The CLI resolves the inbox's owner from the bots root: $WAYNE_BOTS_DIR when the runner set one, else ~/.wayne/bots under HOME.
const botsRoot = process.env.WAYNE_BOTS_DIR ?? join(root, ".wayne", "bots");
makeBot(botsRoot, "alfred", { inbox: inboxRoot });
afterAll(() => rmSync(root, { recursive: true, force: true }));

const pkg = resolve(fileURLToPath(import.meta.url), "..", "..");
const env = { ...process.env, HOME: root, ...openStore(inboxRoot, "alfred", botsRoot).env() };

function inbox(args: string[]) {
	return spawnSync(join(pkg, "bin", "inbox"), args, { encoding: "utf8", env });
}

describe("inbox board CLI", () => {
	test("inbox board --help and missing board config return clean messages/errors", () => {
		const help = inbox(["board", "list", "--help"]);
		expect(help.status).toBe(0);
		expect(help.stdout).toContain("Usage: inbox board list");

		const missing = inbox(["board", "list"]);
		expect(missing.status).toBe(1);
		expect(missing.stderr).toContain("No personal channel with a board config found");

		for (const argv of [["board", "upsert", "   ", "--status", "waiting"], ["board", "done", ""]]) {
			const empty = inbox(argv);
			expect(empty.status).toBe(1);
			expect(empty.stderr).toContain("thread-id must not be empty");
		}
	});
});
