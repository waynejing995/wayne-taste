import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = mkdtempSync(join(tmpdir(), "wayne-bot-board-cli-"));
const inboxDir = join(root, "inbox");
mkdirSync(inboxDir, { recursive: true });
writeFileSync(join(inboxDir, "rules.yaml"), "schedule: []\n");
process.env.HOME = root;
process.env.WAYNE_INBOX_DIR = inboxDir;
afterAll(() => rmSync(root, { recursive: true, force: true }));

const { inbox } = await import("../inbox/cli/main.ts");

describe("inbox board CLI", () => {
	test("inbox board --help and missing board config return clean messages/errors", async () => {
		const help = await inbox(["board", "list", "--help"]);
		expect(help).toContain("Usage: inbox board list");
		let caught: unknown;
		try {
			await inbox(["board", "list"]);
		} catch (e) {
			caught = e;
		}
		expect(caught).toBeInstanceOf(Error);
		expect((caught as Error).message).toContain("No personal channel with a board config found");
		for (const argv of [["board", "upsert", "   ", "--status", "waiting"], ["board", "done", ""]]) {
			let emptyErr: unknown;
			try {
				await inbox(argv);
			} catch (e) {
				emptyErr = e;
			}
			expect(emptyErr).toBeInstanceOf(Error);
			expect((emptyErr as Error).message).toBe("thread-id must not be empty");
		}
	});
});
