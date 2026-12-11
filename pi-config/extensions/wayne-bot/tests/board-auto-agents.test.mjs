/**
 * U18-U21 (I3): agent cards — `addAgent`/`putAgentWatch` opens one work/working card with `agent_name`,
 * a repeated put with the same `since` keeps it unchanged, `closeAgent` (both gone and live `closing`) and
 * `removeAgentWatch` close it to `done`, re-adding with a new `since` reopens it, and `dispatch --dry-run`
 * creates zero card rows.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto-agents.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = dirname(here);
const repo = resolve(pkg, "..", "..", "..");
const TEMPLATE = join(repo, "_shared", "task-prompt.md");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-agents-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { addAgent, closeAgent, readAgents } = await jiti.import("../inbox/cli/agents.ts");
const { dispatch, templateRules } = await jiti.import("../inbox/cli/dispatch.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const autoCards = await jiti.import("../state/auto-cards.ts");
const { openBoard, listCards } = await jiti.import("../state/board.ts");
const { listAgentWatches, putAgentWatch, removeAgentWatch } = await jiti.import("../state/watches.ts");

const aliveProbe = (o = {}) => async () => ({
	alive: true,
	agent: "omp",
	agent_pid: 4242,
	state: "",
	session: "/s.jsonl",
	smtime: 1000,
	waiting: false,
	text: "",
	rmtime: 0,
	rfile: "",
	rhash: "",
	rstatus: "",
	ropen_text: "",
	rverified: "",
	now: 1300,
	events: 1,
	...o,
});

const idleProbe = (o = {}) => aliveProbe({ waiting: true, ...o });
const goneProbe = () => async () => ({
	alive: false,
	agent: "",
	agent_pid: 0,
	state: "",
	session: "",
	smtime: 0,
	waiting: false,
	text: "",
	rmtime: 0,
	rfile: "",
	rhash: "",
	rstatus: "",
	ropen_text: "",
	rverified: "",
	now: 1300,
});

/** Every card of the store's board, done and dismissed included; empty when no board file exists yet. */
const cardsOf = (store) => {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
	if (!db) return [];
	try {
		return listCards(db, { all: true });
	} finally {
		db.close();
	}
};

let failed = 0;
async function check(label, fn) {
	const dir = mkdtempSync(join(tmp, "case-"));
	const botsDir = join(dir, "bots");
	const inboxDir = join(dir, "inbox");
	mkdirSync(inboxDir, { recursive: true });
	process.env.WAYNE_BOTS_DIR = botsDir;
	process.env.WAYNE_INBOX_DIR = inboxDir;
	makeBot(botsDir, "alfred", { inbox: inboxDir });
	const store = openStore(inboxDir, "alfred", botsDir);
	try {
		await fn(store, dir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

try {
	await check("U18: addAgent opens one work/working card with agent_name, and repeating the same since keeps it unchanged", async (store) => {
		await addAgent(store, { name: "worker-1", mux: "tmux", pane: "s:1", goal: "Fix flaky test" }, aliveProbe());
		const [entry] = readAgents(store);
		ok(entry?.since, "addAgent stamps since");

		const cards1 = cardsOf(store);
		strictEqual(cards1.length, 1);
		const c1 = cards1[0];
		strictEqual(c1.title, "Fix flaky test");
		strictEqual(c1.kind, "work");
		strictEqual(c1.status, "working");
		strictEqual(c1.agentName, "worker-1");
		strictEqual(c1.owner, "alfred");
		strictEqual(c1.createdBy, "alfred");
		strictEqual(c1.sourceKey, "agent:alfred:worker-1");
		strictEqual(c1.sourceEventKey, entry.since);

		// Repeating putAgentWatch with the same since leaves the single card unchanged.
		putAgentWatch(store, { ...entry, pane: "s:2" });
		const cards2 = cardsOf(store);
		strictEqual(cards2.length, 1);
		strictEqual(cards2[0].id, c1.id);
		strictEqual(cards2[0].status, "working");
		strictEqual(cards2[0].updatedAt, c1.updatedAt);

		// Spec helper: legacy entries without since use "legacy", and absent goal falls back to entry name.
		deepStrictEqual(autoCards.agentCardSpec("alfred", { name: "legacy-bot", mux: "tern", host: "local", pane: "7" }), {
			sourceKey: "agent:alfred:legacy-bot",
			eventKey: "legacy",
			title: "legacy-bot",
			kind: "work",
			status: "working",
			owner: "alfred",
			agentName: "legacy-bot",
			liftOpen: true,
		});
	});

	await check("U19: closeAgent --ack gone, live pane closing put, and removeAgentWatch all mark the agent card done", async (store) => {
		// 1. closeAgent --ack on a gone session removes the watch and closes its card.
		await addAgent(store, { name: "gone-one", mux: "tmux", pane: "s:1", goal: "Ship fix" }, aliveProbe());
		strictEqual(cardsOf(store).length, 1);
		strictEqual(cardsOf(store)[0].status, "working");
		const resGone = await closeAgent(store, "gone-one", { ack: "none", note: "exited cleanly" }, goneProbe());
		strictEqual(resGone, "closed gone-one");
		strictEqual(listAgentWatches(store).length, 0);
		strictEqual(cardsOf(store).find((c) => c.agentName === "gone-one")?.status, "done");

		// 2. closeAgent --ack on a live idle pane sets `closing` and calls putAgentWatch -> card becomes done.
		await addAgent(store, { name: "live-one", mux: "tmux", pane: "s:2", goal: "Review PR" }, aliveProbe());
		strictEqual(cardsOf(store).find((c) => c.agentName === "live-one")?.status, "working");
		const resLive = await closeAgent(store, "live-one", { ack: "none", note: "verified output" }, idleProbe());
		ok(resLive.startsWith("closing live-one:"), resLive);
		strictEqual(listAgentWatches(store).length, 1);
		ok(listAgentWatches(store)[0].closing, "watch stays with closing set");
		strictEqual(cardsOf(store).find((c) => c.agentName === "live-one")?.status, "done");

		// 3. addAgent undo path (removeAgentWatch after putAgentWatch) closes the card; a mismatched since deletes nothing and leaves it working.
		putAgentWatch(store, { name: "undo-one", mux: "tern", host: "local", pane: "9", since: "2026-12-10 09:00:00", goal: "Undo test" });
		strictEqual(cardsOf(store).find((c) => c.agentName === "undo-one")?.status, "working");
		strictEqual(removeAgentWatch(store, "undo-one", "wrong-since"), false);
		strictEqual(cardsOf(store).find((c) => c.agentName === "undo-one")?.status, "working");
		strictEqual(removeAgentWatch(store, "undo-one"), true);
		strictEqual(cardsOf(store).find((c) => c.agentName === "undo-one")?.status, "done");
	});

	await check("U20: re-adding the same agent name with a new since after done reopens its card", async (store) => {
		putAgentWatch(store, { name: "worker-r", mux: "tmux", host: "local", pane: "s:1", since: "2026-11-10 10:00:00", goal: "First run" });
		const firstCards = cardsOf(store);
		strictEqual(firstCards.length, 1);
		const cardId = firstCards[0].id;
		strictEqual(firstCards[0].status, "working");

		await closeAgent(store, "worker-r", { ack: "none", note: "done first run" }, goneProbe());
		strictEqual(cardsOf(store)[0].status, "done");

		await addAgent(store, { name: "worker-r", mux: "tmux", pane: "s:2", goal: "Second run" }, aliveProbe());
		const [reopenedEntry] = readAgents(store);
		ok(reopenedEntry.since && reopenedEntry.since !== "2026-11-10 10:00:00", "new since stamped");

		const after = cardsOf(store);
		strictEqual(after.length, 1, "no duplicate card row");
		strictEqual(after[0].id, cardId, "same card row reopened");
		strictEqual(after[0].status, "working");
		strictEqual(after[0].sourceEventKey, reopenedEntry.since);
	});

	await check("U21: dispatch --dry-run produces zero card rows", async (store, dir) => {
		const rules = templateRules(await import("node:fs").then((fs) => fs.readFileSync(TEMPLATE, "utf8")));
		const result = join(dir, "run", "RESULT.md");
		const cwd = join(dir, "work");
		mkdirSync(cwd, { recursive: true });
		const briefPath = join(dir, "brief.md");
		const brief = [
			"Pain:",
			"- Dry run must not write board state.",
			"- Quote: \"no side effects\" (Wayne, here, today)",
			"",
			"Goal: Keep dry run free of side effects.",
			"",
			"Skill: none (read-only)",
			"",
			"Context:",
			"- Dry run test.",
			`- ${rules.sentences[0].text}`,
			`- ${rules.sentences[1].text}`,
			"",
			"Tasks:",
			"1. Print the plan only.",
			"",
			"Verification required before completion:",
			"- Unit: zero board cards written.",
			"",
			"Completion criteria:",
			"- Output printed cleanly.",
			"",
			"Report:",
			`- Write ${result}.`,
		].join("\n");
		writeFileSync(briefPath, brief);

		const deps = {
			exec: async () => {
				throw new Error("dry-run must not exec");
			},
			probe: async () => {
				throw new Error("dry-run must not probe");
			},
			register: async () => {
				throw new Error("dry-run must not register");
			},
			sleep: async () => {},
			now: () => 0,
		};

		const out = await dispatch(
			store,
			{ brief: briefPath, name: "dry-w1", mux: "tern", cwd, result, row: "auto", then: "report back", template: TEMPLATE, dryRun: true },
			deps,
		);
		ok(out.includes("stage:") && out.includes("launch:") && out.includes("register:"), out);
		strictEqual(cardsOf(store).length, 0);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
