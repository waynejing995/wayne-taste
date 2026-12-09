import { strictEqual } from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { fakePanes } from "../inbox/tests/pane.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { runStates } = await jiti.import("../state/schedule.ts");

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.message}`);
	}
}

await check("inbox schedule add keeps the comment and section that follow the schedule block", async () => {
	const dir = mkdtempSync(join(tmpdir(), "rules-block-"));
	const homeDir = mkdtempSync(join(tmpdir(), "rules-block-home-"));
	process.env.WAYNE_INBOX_DIR = dir;
	process.env.HOME = homeDir;
	const store = openStore(dir, "alfred", join(dir, "bots"));
	try {
		fakePanes(process.env.HOME);
		const tail = "# Keep agents header\nagents:\n  \"*\": []\n";
		writeFileSync(join(dir, "rules.yaml"), `# my rules\nschedule: []\n${tail}`);
		await inbox(["schedule", "add", "hello", "--every", "5", "--kind", "shell", "--action", '["true"]'], store);
		const row = (await inbox(["ask", "fix w1", "--key", "w1"], store)).split(" ")[1];
		await inbox(["agent", "add", "w1", "--mux", "tmux", "--pane", "s:1", "--row", row, "--then", "check w1's fix and tell Wayne"], store);
		const text = readFileSync(join(dir, "rules.yaml"), "utf8");
		strictEqual(text.startsWith("# my rules\n# Scheduled jobs."), true, text);
		strictEqual(text.includes(tail), true, text);
		strictEqual(text.includes("next_fire"), false, "run state stays out of rules.yaml");
		strictEqual(text.includes("agent_watch"), false, "agent watches stay out of rules.yaml");
		strictEqual(text.indexOf("- name: hello") < text.indexOf(tail), true, "the schedule block stays where it was");
		strictEqual(typeof runStates(store).get("hello")?.next_fire, "string", "next_fire is in the job's run state");
	} finally {
		rmSync(dir, { recursive: true, force: true });
		rmSync(homeDir, { recursive: true, force: true });
	}
});

process.exit(failed === 0 ? 0 : 1);
