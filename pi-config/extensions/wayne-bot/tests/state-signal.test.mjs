/**
 * The delivery signal after the then-actions and agent-watch writes: every committed write to `thens` and to
 * `agent_watches` writes `inbox.changed` into the bot's inbox dir, so delivery wakes at once instead of on the next
 * heartbeat tick. The file's appearance is the signal; each check removes it first, so a stale file cannot pass.
 */
import { ok } from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { saveThens } = await jiti.import("../state/thens.ts");
const { putAgentWatch, removeAgentWatch } = await jiti.import("../state/watches.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");

let failed = 0;

/** Runs `write` against a fresh bot whose inbox dir is `<tmp>/inbox`, and checks that it signalled `inbox.changed`. */
async function signals(label, write) {
	const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "wayne-bot-signal-"));
	const botsDir = path.join(tmp, "bots");
	const inbox = path.join(tmp, "inbox");
	fs.mkdirSync(inbox);
	makeBot(botsDir, "alfred", { inbox });
	const store = openStore(inbox, "alfred", botsDir);
	const signal = path.join(inbox, "inbox.changed");
	try {
		write(store);
		ok(fs.existsSync(signal), `${label}: no inbox.changed after the committed write`);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		fs.rmSync(tmp, { recursive: true, force: true });
	}
}

const entry = { name: "one", mux: "tmux", host: "local", pane: "%1", since: "2026-12-10 09:00:00" };

await signals("U1: saving then-actions signals inbox.changed", (store) => {
	saveThens(store, (all) => {
		all.push({ row: "1", n: 1, when: "at:2026-12-11 10:00", action: "check the run" });
	});
});

await signals("U2: adding an agent watch signals inbox.changed", (store) => {
	putAgentWatch(store, entry, { append: true });
});

await signals("U3: removing an agent watch signals inbox.changed", (store) => {
	putAgentWatch(store, entry, { append: true });
	fs.rmSync(path.join(store.dir, "inbox.changed"), { force: true });
	ok(removeAgentWatch(store, entry.name), "the watch was not removed");
});

if (failed) process.exitCode = 1;
