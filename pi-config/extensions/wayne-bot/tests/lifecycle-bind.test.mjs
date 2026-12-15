/**
 * U11, U13, U14, U34, U41 (I3): the CLI wiring of agent-card binding. `dispatch` and `agent add` take `--card`: a
 * refused card is an error before anything runs or is written; a bind that fails after the watch is written is one
 * stderr line. `board update --agent` binds the card, `board show` lists an agent card's PRs, and `board wait` sets
 * `waiting` with the question.
 *
 *   node tests/lifecycle-bind.test.mjs    (run through tests/groups.mjs, isolated)
 */
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = dirname(here);
const repo = resolve(pkg, "..", "..", "..");
const TEMPLATE = join(repo, "_shared", "task-prompt.md");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-lifecycle-bind-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { addAgent, readAgents, writeAgents } = await jiti.import("../inbox/cli/agents.ts");
const { dispatch, templateRules } = await jiti.import("../inbox/cli/dispatch.ts");
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const { InboxError } = await jiti.import("../inbox/cli/ledger.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { board } = await jiti.import("../board/cli.ts");
const { readLive } = await jiti.import("../state/rows.ts");
const { openBoard, createCard, updateCard, bindAgentCard, checkBindable, showCard, agentCardFor, listCards, upsertAutoCard, inImmediate, BoardError } = await jiti.import("../state/board.ts");
const { prKey, threadKey } = await jiti.import("../state/auto-cards.ts");
const { putAgentWatch, removeAgentWatch, watchPr, syncPrSnapshots } = await jiti.import("../state/watches.ts");

const BOTS = new Set(["alfred", "other"]);

/** A probe of a pane with a live agent process, the shape `addAgent` and the startup wait read. */
const aliveProbe = () => async () => ({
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
});

const withBoard = (store, fn) => {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
	try {
		return fn(db);
	} finally {
		db.close();
	}
};
const addCard = (store, title, extra = {}) => withBoard(store, (db) => createCard(db, BOTS, "alfred", { title, owner: "alfred", ...extra }).result);
const cardRow = (store, id) => withBoard(store, (db) => showCard(db, id).card);
const cardsAll = (store) => withBoard(store, (db) => listCards(db, { all: true }));
const dismiss = (store, id) => withBoard(store, (db) => updateCard(db, BOTS, "alfred", id, { status: "dismissed" }));

/** A brief for a non-UI task: the template's two mandatory sentences, Report naming the RESULT path. */
function writeBrief(dir, result) {
	const rules = templateRules(readFileSync(TEMPLATE, "utf8"));
	const brief = [
		"Pain:",
		"- Delegated sessions must bind their card.",
		"- Quote: \"bind it\" (Wayne, here, today)",
		"",
		"Goal: Bind the card of a delegated session.",
		"",
		"Skill: none (read-only)",
		"",
		"Context:",
		"- Card binding test.",
		`- ${rules.sentences[0].text}`,
		`- ${rules.sentences[1].text}`,
		"",
		"Tasks:",
		"1. Do the thing.",
		"",
		"Verification required before completion:",
		"- Unit: the card is bound.",
		"",
		"Completion criteria:",
		"- The card is working.",
		"",
		"Report:",
		`- Write ${result}.`,
	].join("\n");
	const file = join(dir, "brief.md");
	writeFileSync(file, brief);
	return file;
}

/** Dispatch options for a tern launch in `dir`. */
function opts(dir, o) {
	const result = join(dir, "run", "RESULT.md");
	mkdirSync(join(dir, "work"), { recursive: true });
	return { brief: writeBrief(dir, result), mux: "tern", cwd: join(dir, "work"), result, row: "auto", then: "report back", template: TEMPLATE, ...o };
}

/** Fake dispatch deps: the launch returns a pane, the agent is up at once, and `register` is the real `addAgent`. */
function fakeDeps(store, { beforeRegister } = {}) {
	const calls = { exec: [], register: [] };
	const deps = {
		exec: async (argv) => {
			calls.exec.push(argv);
			return argv[0] === "tern" ? JSON.stringify({ block: 7 }) : "";
		},
		probe: aliveProbe(),
		register: async (a) => {
			calls.register.push(a);
			if (beforeRegister) await beforeRegister();
			return addAgent(store, a, aliveProbe());
		},
		sleep: async () => {},
		now: () => 0,
	};
	return { calls, deps };
}

const noCalls = {
	exec: async () => {
		throw new Error("must not exec");
	},
	probe: async () => {
		throw new Error("must not probe");
	},
	register: async () => {
		throw new Error("must not register");
	},
	sleep: async () => {},
	now: () => 0,
};

let failed = 0;
let seq = 0;
async function check(label, fn) {
	const dir = join(tmp, `case-${++seq}`);
	const botsDir = join(dir, "bots");
	const inboxDir = join(dir, "inbox");
	mkdirSync(inboxDir, { recursive: true });
	process.env.WAYNE_BOTS_DIR = botsDir;
	makeBot(botsDir, "alfred", { inbox: inboxDir });
	makeBot(botsDir, "other", { inbox: join(dir, "other-inbox") });
	const store = openStore(inboxDir, "alfred", botsDir);
	try {
		await fn(store, dir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

try {
	// U11: dispatch --card
	await check("U11: --card on an open card binds it: card line on stdout, card working under the agent key, no new card", async (store, dir) => {
		const c = addCard(store, "Open task");
		const { calls, deps } = fakeDeps(store);
		const out = await dispatch(store, opts(dir, { name: "w3", card: c.id }), deps);
		ok(out.includes(`card: #${c.id} working (agent:alfred:w3)`), out);
		strictEqual(calls.register[0].card, c.id);
		const row = cardRow(store, c.id);
		strictEqual(row.status, "working");
		strictEqual(row.sourceKey, "agent:alfred:w3");
		strictEqual(cardsAll(store).length, 1);
	});

	await check("U11: --card on a waiting and on a done card lifts each to working under its own agent", async (store, dir) => {
		const waiting = addCard(store, "Waiting task", { status: "waiting" });
		const done = addCard(store, "Done task", { status: "done" });
		const { deps } = fakeDeps(store);
		const w = await dispatch(store, opts(dir, { name: "w1", card: waiting.id }), deps);
		ok(w.includes(`card: #${waiting.id} working (agent:alfred:w1)`), w);
		const d = await dispatch(store, opts(dir, { name: "w2", card: done.id }), deps);
		ok(d.includes(`card: #${done.id} working (agent:alfred:w2)`), d);
		strictEqual(cardRow(store, waiting.id).status, "working");
		strictEqual(cardRow(store, done.id).status, "working");
		strictEqual(cardsAll(store).length, 2);
	});

	await check("U11: re-dispatch of w3 with --card 2 while #1's key is live dismisses #1 as superseded and leaves one key holder", async (store, dir) => {
		const first = addCard(store, "First");
		const second = addCard(store, "Second");
		const { deps } = fakeDeps(store);
		await dispatch(store, opts(dir, { name: "w3", card: first.id }), deps);
		// The watch is gone, the card's key is not: the re-dispatch must not find the name watched.
		writeAgents(store, []);
		const out = await dispatch(store, opts(dir, { name: "w3", card: second.id }), deps);
		ok(out.includes(`card: #${second.id} working (agent:alfred:w3)`), out);
		strictEqual(cardRow(store, first.id).status, "dismissed");
		strictEqual(cardRow(store, first.id).sourceKey, null);
		strictEqual(cardRow(store, second.id).sourceKey, "agent:alfred:w3");
		strictEqual(cardsAll(store).filter((c) => c.sourceKey === "agent:alfred:w3").length, 1);
	});

	await check("U11: a missing, dismissed or bound-elsewhere card refuses before exec, with no row and no watch written", async (store, dir) => {
		const dismissed = addCard(store, "Dismissed");
		dismiss(store, dismissed.id);
		const elsewhere = addCard(store, "Elsewhere");
		withBoard(store, (db) => bindAgentCard(db, "alfred", elsewhere.id, "alfred", "other-name", { activate: false }));
		const refusals = [
			[99, /no card #99/],
			[dismissed.id, /is dismissed/],
			[elsewhere.id, /already tracks agent:alfred:other-name/],
		];
		for (const [id, why] of refusals) {
			const { calls, deps } = fakeDeps(store);
			const rowsBefore = readLive(store).length;
			await rejects(dispatch(store, opts(dir, { name: "w9", card: id }), deps), (e) => e instanceof InboxError && why.test(e.message));
			strictEqual(calls.exec.length, 0, `card #${id}`);
			strictEqual(calls.register.length, 0, `card #${id}`);
			strictEqual(readLive(store).length, rowsBefore, `card #${id}`);
			strictEqual(readAgents(store).length, 0, `card #${id}`);
		}
	});

	await check("U11: --dry-run with --card prints the bind line and register hint, and writes nothing", async (store, dir) => {
		const c = addCard(store, "Dry");
		const out = await dispatch(store, opts(dir, { name: "w4", card: c.id, dryRun: true }), noCalls);
		ok(out.includes(`would bind card #${c.id} (open -> working)`), out);
		ok(out.includes(`--card ${c.id}`), out);
		strictEqual(cardRow(store, c.id).status, "open");
		strictEqual(readAgents(store).length, 0);
	});

	await check("U11: a card dismissed inside register leaves the watch and one new auto card; 'not bound' goes to stderr only", async (store, dir) => {
		const c = addCard(store, "Raced");
		const { deps } = fakeDeps(store, { beforeRegister: () => dismiss(store, c.id) });
		const stderr = [];
		const write = process.stderr.write;
		process.stderr.write = (chunk) => {
			stderr.push(String(chunk));
			return true;
		};
		let out;
		try {
			out = await dispatch(store, opts(dir, { name: "w5", card: c.id }), deps);
		} finally {
			process.stderr.write = write;
		}
		ok(!out.includes("card:"), out);
		ok(stderr.join("").includes(`card: #${c.id} not bound:`), stderr.join(""));
		ok(readAgents(store).some((a) => a.name === "w5"));
		strictEqual(cardsAll(store).length, 2);
		strictEqual(cardsAll(store).filter((x) => x.sourceKey === "agent:alfred:w5").length, 1);
	});

	// U34: agent add --card
	await check("U34: agent add --card on an open card prints the card line, binds it, and adds no card", async (store) => {
		const c = addCard(store, "Open");
		const out = await addAgent(store, { name: "n", mux: "tern", pane: "7", card: c.id }, aliveProbe());
		ok(out.includes(`card: #${c.id} working (agent:alfred:n)`), out);
		strictEqual(cardRow(store, c.id).status, "working");
		strictEqual(cardsAll(store).length, 1);
	});

	await check("U34: wb agent add --card on a dismissed card is refused: exit 1 and no watch written", async (store) => {
		const c = addCard(store, "Dismissed");
		dismiss(store, c.id);
		await rejects(inbox(["agent", "add", "n", "--mux", "tern", "--pane", "7", "--card", String(c.id)], store), (e) => e instanceof InboxError && /is dismissed/.test(e.message));
		strictEqual(readAgents(store).length, 0);
	});

	await check("U34: agent add --card 0 and --card x are usage errors from the command", async (store) => {
		for (const v of ["0", "x"])
			await rejects(
				inbox(["agent", "add", "n", "--mux", "tern", "--pane", "7", "--card", v], store),
				(e) => e instanceof InboxError && e.message === "--card must be a positive whole number",
			);
	});

	// U14: board show prs
	await check("U14: board show lists an agent card's PRs, open first then merged, and 'prs: none' without watches", async (store) => {
		writeFileSync(store.file("rules.yaml"), "github:\n  o/r:\n    - when: { event: merged }\n      action: log\n      tag: pr-merged\n");
		putAgentWatch(store, { name: "n", mux: "tern", host: "local", pane: "7", since: "2026-12-11 09:00:00" });
		watchPr(store, "o/r", 1, "n");
		watchPr(store, "o/r", 2, "n");
		watchPr(store, "o/r", 3, "n");
		syncPrSnapshots(store, "o/r", [{ number: 3, prState: "MERGED" }]);
		const id = withBoard(store, (db) => agentCardFor(db, "alfred", "n").id);
		const lines = (await board(["show", String(id)])).split("\n");
		const at = lines.indexOf("prs:");
		ok(at >= 0, lines.join("\n"));
		deepStrictEqual(lines.slice(at + 1, at + 4), ["  o/r#1 open -", "  o/r#2 open -", "  o/r#3 merged MERGED"]);

		putAgentWatch(store, { name: "m", mux: "tern", host: "local", pane: "8", since: "2026-12-11 09:00:00" });
		const bare = withBoard(store, (db) => agentCardFor(db, "alfred", "m").id);
		const bareOut = await board(["show", String(bare)]);
		ok(bareOut.split("\n").includes("prs: none"), bareOut);
	});

	await check("U14: a card that no agent tracks has no prs block", async (store) => {
		const plain = addCard(store, "Plain");
		const out = await board(["show", String(plain.id)]);
		ok(!out.includes("prs:"), out);
	});

	// U13: board update --agent
	await check("U13: board update --agent binds an open card to a live watch: working, the watch's card superseded, output names both", async (store) => {
		putAgentWatch(store, { name: "n", mux: "tern", host: "local", pane: "9", since: "2026-12-11 09:00:00" });
		const auto = withBoard(store, (db) => agentCardFor(db, "alfred", "n"));
		const manual = addCard(store, "Manual");
		const out = await board(["update", String(manual.id), "--agent", "n", "--author", "alfred"]);
		ok(out.includes(`bound #${manual.id} to agent:alfred:n (working)`), out);
		ok(out.includes(`superseded #${auto.id}`), out);
		strictEqual(cardRow(store, manual.id).status, "working");
		strictEqual(cardRow(store, manual.id).sourceKey, "agent:alfred:n");
		strictEqual(cardRow(store, auto.id).status, "dismissed");
	});

	await check("U13: board update --agent without a watch binds the card, survives board auto sync, and later agent add lifts it", async (store) => {
		const manual = addCard(store, "Manual");
		const out = await board(["update", String(manual.id), "--agent", "n", "--author", "alfred"]);
		ok(out.includes(`bound #${manual.id} to agent:alfred:n (open)`), out);
		strictEqual(cardRow(store, manual.id).status, "open");
		strictEqual(cardRow(store, manual.id).sourceKey, "agent:alfred:n");

		await board(["auto", "sync"]);
		strictEqual(cardRow(store, manual.id).status, "open");
		strictEqual(cardsAll(store).length, 1);

		await addAgent(store, { name: "n", mux: "tern", pane: "9" }, aliveProbe());
		strictEqual(cardRow(store, manual.id).status, "working");
		strictEqual(cardsAll(store).length, 1);
	});

	await check("U13: board update --agent on a card with no bot owner sets only agent_name", async (store) => {
		const human = withBoard(store, (db) => createCard(db, BOTS, "alfred", { title: "Human" }).result);
		const out = await board(["update", String(human.id), "--agent", "n", "--author", "alfred"]);
		ok(!out.includes("bound #"), out);
		strictEqual(cardRow(store, human.id).agentName, "n");
		strictEqual(cardRow(store, human.id).sourceKey, null);
	});

	await check("U13: board update --agent on a card bound elsewhere rolls back agent_name too", async (store) => {
		const c = addCard(store, "Taken");
		withBoard(store, (db) => bindAgentCard(db, "alfred", c.id, "alfred", "other-agent", { activate: false }));
		await rejects(board(["update", String(c.id), "--agent", "n", "--author", "alfred"]), /already tracks agent:alfred:other-agent/);
		strictEqual(cardRow(store, c.id).agentName, "other-agent");
	});

	// U41: board wait
	await check("U41: board wait <id> -- <question> sets needs_you, records the question, and prints needs_you #id and wake lines", async (store) => {
		const c = addCard(store, "Needs answer");
		const out = await board(["wait", String(c.id), "--author", "other", "--", "sign off?"]);
		const lines = out.split("\n");
		strictEqual(lines[0], `needs_you #${c.id}`);
		ok(lines.includes("wake alfred: queued (offline)"), out);
		strictEqual(cardRow(store, c.id).status, "needs_you");
		strictEqual(withBoard(store, (db) => showCard(db, c.id).comments.at(-1)?.body), "sign off?");
	});

	await check("U41: board wait <id> without a question sets needs_you and adds no comment", async (store) => {
		const c = addCard(store, "Quiet");
		const out = await board(["wait", String(c.id), "--author", "alfred"]);
		strictEqual(out, `needs_you #${c.id}`);
		strictEqual(cardRow(store, c.id).status, "needs_you");
		strictEqual(withBoard(store, (db) => showCard(db, c.id).comments.length), 0);
	});

	await check("U41: board wait on a missing card exits 1 with Error:", async () => {
		const { spawnSync } = await import("node:child_process");
		const r = spawnSync(join(pkg, "bin", "board"), ["wait", "99"], { encoding: "utf8", env: process.env });
		strictEqual(r.status, 1, r.stdout);
		ok(r.stderr.startsWith("Error: no card #99"), r.stderr);
	});

	await check("H: requireBindableCard/checkBindable refuses pr: cards", async (store, dir) => {
		const prCardId = withBoard(store, (db) =>
			upsertAutoCard(db, "alfred", { sourceKey: prKey("o/r", 1), eventKey: "failing@h1", title: "o/r#1: CI failing", kind: "alert", status: "open", owner: "alfred", prRef: "o/r#1" }).id,
		);
		withBoard(store, (db) => {
			let err;
			try {
				checkBindable(db, prCardId, "alfred", "n");
			} catch (e) {
				err = e;
			}
			ok(err instanceof BoardError, `expected BoardError, got ${err}`);
		});
		const { calls, deps } = fakeDeps(store);
		await rejects(dispatch(store, opts(dir, { name: "n", card: prCardId }), deps), (e) => e instanceof InboxError);
		strictEqual(calls.exec.length, 0);
		await rejects(board(["update", String(prCardId), "--agent", "n", "--author", "alfred"]), BoardError);
		strictEqual(cardRow(store, prCardId).agentName, null);
	});

	await check("I: checkBindable refuses taking a card bound to another live watch; allowed when closing, gone, or absent", async (store) => {
		const threadId = withBoard(store, (db) => {
			const id = upsertAutoCard(db, "alfred", { sourceKey: threadKey("c1", "r1"), eventKey: "r1", title: "Thread", kind: "work", status: "open", owner: "alfred" }).id;
			inImmediate(db, () => bindAgentCard(db, "alfred", id, "alfred", "a", { activate: false }));
			return id;
		});
		putAgentWatch(store, { name: "a", mux: "tern", host: "local", pane: "1", since: "2026-12-11 09:00:00" });

		await rejects(board(["update", String(threadId), "--agent", "b", "--author", "alfred"]), BoardError);
		withBoard(store, (db) => {
			let err;
			try {
				checkBindable(db, threadId, "alfred", "b");
			} catch (e) {
				err = e;
			}
			ok(err instanceof BoardError, `live owner refuses rebind, got ${err}`);
		});
		strictEqual(cardRow(store, threadId).agentName, "a");

		// Gone watch allows re-dispatch to b.
		putAgentWatch(store, { name: "a", mux: "tern", host: "local", pane: "1", since: "2026-12-11 09:00:00", gone: { at: "2026-12-11 09:05:00" } });
		withBoard(store, (db) => checkBindable(db, threadId, "alfred", "b"));

		// Closing watch allows re-dispatch to b.
		putAgentWatch(store, { name: "a", mux: "tern", host: "local", pane: "1", since: "2026-12-11 09:00:00", closing: { at: "t", ack: "none", note: "k" } });
		withBoard(store, (db) => checkBindable(db, threadId, "alfred", "b"));
		await board(["update", String(threadId), "--agent", "b", "--author", "alfred"]);
		strictEqual(cardRow(store, threadId).agentName, "b");

		// Absent watch allows re-dispatch to c.
		await board(["update", String(threadId), "--agent", "c", "--author", "alfred"]);
		strictEqual(cardRow(store, threadId).agentName, "c");
	});

	await check("J: board update --agent supersedes a prior bound teams-thread holder", async (store) => {
		const threadId = withBoard(store, (db) => {
			const id = upsertAutoCard(db, "alfred", { sourceKey: threadKey("c2", "r2"), eventKey: "r2", title: "Thread", kind: "work", status: "open", owner: "alfred" }).id;
			inImmediate(db, () => bindAgentCard(db, "alfred", id, "alfred", "n", { activate: true }));
			return id;
		});
		const manual = addCard(store, "Replacement");
		const out = await board(["update", String(manual.id), "--agent", "n", "--author", "alfred"]);
		ok(out.includes(`superseded #${threadId}`), out);
		strictEqual(cardRow(store, threadId).status, "dismissed");
		strictEqual(cardRow(store, manual.id).agentName, "n");
	});

	await check("K: board show lists prs block for non-agent-keyed bound cards using owner + agentName, never for pr: cards", async (store) => {
		writeFileSync(store.file("rules.yaml"), "github:\n  o/r:\n    - when: { event: merged }\n      action: log\n      tag: pr-merged\n");
		const threadId = withBoard(store, (db) => {
			const id = upsertAutoCard(db, "alfred", { sourceKey: threadKey("c3", "r3"), eventKey: "r3", title: "Thread PRs", kind: "work", status: "open", owner: "alfred" }).id;
			inImmediate(db, () => bindAgentCard(db, "alfred", id, "alfred", "n", { activate: true }));
			return id;
		});
		watchPr(store, "o/r", 11, "n");
		const lines = (await board(["show", String(threadId)])).split("\n");
		const at = lines.indexOf("prs:");
		ok(at >= 0, lines.join("\n"));
		strictEqual(lines[at + 1], "  o/r#11 open -");

		const prAlertId = withBoard(store, (db) =>
			upsertAutoCard(db, "alfred", { sourceKey: prKey("o/r", 11), eventKey: "failing@h1", title: "o/r#11: CI failing", kind: "alert", status: "open", owner: "alfred", agentName: "n", prRef: "o/r#11" }).id,
		);
		const prOut = await board(["show", String(prAlertId)]);
		ok(!prOut.includes("prs:"), `pr: card must not show agent prs block:\n${prOut}`);
	});

	// R2-3: board show must not resolve PRs from the card's mutable owner. An `agent:<bot>:<name>` card resolves
	// its PRs from the key; a bound card resolves from owner + agentName only when the owner is a bot slug;
	// otherwise there is no prs block, and a non-bot owner must not make `findBot` throw.
	await check("R2-3: a reassigned agent:-keyed card shows the agent's PRs, not the new owner's", async (store) => {
		writeFileSync(store.file("rules.yaml"), "github:\n  o/r:\n    - when: { event: merged }\n      action: log\n      tag: pr-merged\n");
		putAgentWatch(store, { name: "n", mux: "tern", host: "local", pane: "1", since: "2026-12-11 09:00:00" });
		watchPr(store, "o/r", 4, "n");
		const id = withBoard(store, (db) => agentCardFor(db, "alfred", "n").id);
		withBoard(store, (db) => updateCard(db, BOTS, "alfred", id, { owner: "other" }));
		const lines = (await board(["show", String(id)])).split("\n");
		const at = lines.indexOf("prs:");
		ok(at >= 0, lines.join("\n"));
		strictEqual(lines[at + 1], "  o/r#4 open -");
	});

	await check("R2-3: a card whose owner is not a bot shows without a prs block and does not throw", async (store) => {
		const plain = addCard(store, "Human owned", { agentName: "n", owner: null });
		const out = await board(["show", String(plain.id)]);
		ok(out.includes("owner: -"), out);
		ok(!out.includes("prs:"), out);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
