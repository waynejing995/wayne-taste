/**
 * U25: generated agent-phase and board-rule sequences preserve needs_you holds, terminal cards,
 * quiet projection, and replay idempotence.
 *
 *   env -u WAYNE_BOT_INBOX HOME=$(mktemp -d) WAYNE_BOTS_DIR=$(mktemp -d) \
 *     WAYNE_BOT_PEERS_DIR=$(mktemp -d) unshare -rn node tests/board-needs-you.prop.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { AgentTailer } = await jiti.import("../inbox/agents.ts");
const { board } = await jiti.import("../board/cli.ts");
const { inbox } = await jiti.import("../inbox/cli/main.ts");
const { readObserved } = await jiti.import("../inbox/cli/observed.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { projectAgentCard, reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { bindAgentCard, createCard, inImmediate, listCards, openBoard, updateCard } = await jiti.import("../state/board.ts");
const { getCursor, putCursor } = await jiti.import("../state/cursors.ts");
const { putAgentWatch, unwatchPr, watchPr } = await jiti.import("../state/watches.ts");
const { createBot } = await jiti.import("../bots/registry.ts");

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-needs-you-prop-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
process.env.WAYNE_BOT_PEERS_DIR = join(tmp, "peers");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;
mkdirSync(join(process.env.HOME, ".wayne", "inbox"), { recursive: true });

const BOTS = new Set(["alpha"]);
const since = "2026-12-15 00:00:00";
const sinceMs = Date.parse(since);
const statuses = ["open", "working", "waiting", "needs_you", "done", "dismissed"];
const phases = ["working", "ask", "ask-resolved", "idle", "idle-error", "result", "ended"];
const ops = fc.array(
	fc.oneof(
		fc.record({ type: fc.constant("hook"), phase: fc.constantFrom(...phases) }),
		fc.record({ type: fc.constant("explicit"), status: fc.constantFrom(...statuses) }),
		fc.constant({ type: "wait" }),
		fc.constant({ type: "bind" }),
		fc.constant({ type: "watch-close" }),
		fc.constant({ type: "watch-open" }),
		fc.record({ type: fc.constant("pr"), number: fc.constantFrom(1, 2) }),
		fc.constant({ type: "ask" }),
		fc.constant({ type: "archive-ask" }),
		fc.constant({ type: "reconcile" }),
		fc.constant({ type: "fault" }),
		fc.constant({ type: "replay" }),
	),
	{ minLength: 8, maxLength: 28 },
);

let caseNo = 0;
let eventSeq = 0;
let rowSeq = 0;

function cardsOf(store) {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
	if (!db) return [];
	try {
		return listCards(db, { all: true });
	} finally {
		db.close();
	}
}

function snapshot(db) {
	return db.prepare("SELECT id, status, hold, agent_name, source_key, source_event_key FROM board_cards ORDER BY id").all().map((r) => ({ ...r }));
}

function counts(db) {
	return {
		events: Number(db.prepare("SELECT COUNT(*) AS n FROM board_events").get()?.n ?? 0),
		wakes: Number(db.prepare("SELECT COUNT(*) AS n FROM board_wakes").get()?.n ?? 0),
	};
}

function invariant(store) {
	const rows = cardsOf(store);
	for (const card of rows) ok(card.hold === null || card.status === "needs_you", `card #${card.id}: hold=${card.hold} status=${card.status}`);
	for (const name of ["feat-x", "held-y"]) {
		const live = rows.filter((card) => card.agentName === name && !["dismissed", "done"].includes(card.status));
		ok(live.length <= 1, `${name} has ${live.length} live cards`);
	}
	return rows;
}

async function main() {
	let failed = 0;
	try {
		await fc.assert(
			fc.asyncProperty(ops, async (sequence) => {
				const n = ++caseNo;
				const root = join(tmp, `case-${n}`);
				const home = join(root, "home");
				const bots = join(root, "bots");
				const peers = join(root, "peers");
				process.env.HOME = home;
				process.env.WAYNE_BOTS_DIR = bots;
				process.env.WAYNE_BOT_PEERS_DIR = peers;
				mkdirSync(join(home, ".wayne", "inbox"), { recursive: true });
				const bot = createBot("alpha", {}, bots);
				const store = openStore(bot.inbox, "alpha", bots);
				writeFileSync(join(bot.inbox, "rules.yaml"), `github:\n  o/r:\n    - when: { event: check }\n      tag: ci-failed\n      action: notify\n    - action: ignore\nagents:\n  "*":\n    - when: { event: idle }\n      tag: agent-no-result\n      action: do\n    - when: { event: ask }\n      tag: agent-ask\n      action: do\n    - action: ignore\n`);
				mkdirSync(peers, { recursive: true });

				putAgentWatch(store, { name: "feat-x", mux: "tern", host: "local", pane: "p1", since, goal: "feat-x" });
				let db = openBoard({ root: bots, busyTimeoutMs: 5000, create: true });
				if (!db) throw new Error("board missing");
				let mainId;
				let plainId;
				let doneId;
				let dismissedId;
				try {
					mainId = createCard(db, BOTS, "alpha", { title: "bound", owner: "alpha" }).result.id;
					plainId = createCard(db, BOTS, "alpha", { title: "plain", owner: "alpha" }).result.id;
					doneId = createCard(db, BOTS, "alpha", { title: "terminal done", status: "done", agentName: "done-agent" }).result.id;
					dismissedId = createCard(db, BOTS, "alpha", { title: "terminal dismissed", status: "dismissed", agentName: "dismissed-agent" }).result.id;
					inImmediate(db, () => bindAgentCard(db, "alpha", mainId, "alpha", "feat-x", { activate: true }));
					for (const status of statuses) updateCard(db, BOTS, "alpha", mainId, { status });
					updateCard(db, BOTS, "alpha", mainId, { status: "working" });
				} finally {
					db.close();
				}

				const eventsFile = join(home, ".wayne", "inbox", "agent-events.jsonl");
				let tailer = new AgentTailer({
					store,
					inbox: (args) => inbox(args, store),
					result: async () => ({ version: "", status: "", open: "", mtime: 0, retro: false }),
					warn: () => {},
				});
				tailer.start();
				await tailer.poke();
				const watchedPrs = new Set();
				const askIds = [];

				const appendHook = async (phase, fault = false) => {
					const beforeRows = cardsOf(store).map((card) => ({ id: card.id, status: card.status, hold: card.hold }));
					const quietDb = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
					let beforeCounts;
					try {
						beforeCounts = counts(quietDb);
						if (fault) quietDb.exec(`CREATE TRIGGER injected_projection_fault BEFORE UPDATE OF status ON board_cards WHEN NEW.hold IS NULL BEGIN SELECT RAISE(ABORT, 'injected projection fault'); END`);
					} finally {
						quietDb.close();
					}
					const kind = phase === "idle-error" ? "idle" : phase;
					const seq = ++eventSeq;
					const body = { v: 1, ts: new Date(sinceMs + seq * 1000).toISOString(), name: "feat-x", host: "local", pid: 4242, session: "sess-1", seq, type: kind };
					if (phase === "ask") body.ask = { id: `q-${seq}`, kind: "ask", question: `Q${seq}?` };
					if (phase === "idle-error") body.error = `E${seq}`;
					if (phase === "result") body.text = `result ${seq}`;
					if (phase === "idle" || phase === "idle-error") body.text = `idle ${seq}`;
					appendFileSync(eventsFile, `${JSON.stringify(body)}\n`);
					await tailer.poke();
					if (fault) {
						const cleanup = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
						cleanup.exec("DROP TRIGGER injected_projection_fault");
						cleanup.close();
					}
					const verify = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
					try {
						if (phase !== "ended") deepStrictEqual(counts(verify), beforeCounts, `projection changed board events/wakes for ${phase}`);
						for (const terminal of [doneId, dismissedId]) {
							const before = beforeRows.find((r) => r.id === terminal);
							const after = verify.prepare("SELECT status, hold FROM board_cards WHERE id = ?").get(terminal);
							deepStrictEqual({ ...after }, { status: before.status, hold: before.hold });
						}
						const plain = verify.prepare("SELECT status, hold FROM board_cards WHERE id = ?").get(plainId);
						deepStrictEqual({ ...plain }, { status: beforeRows.find((r) => r.id === plainId).status, hold: beforeRows.find((r) => r.id === plainId).hold });
					} finally {
						verify.close();
					}
					return beforeRows;
				};

				try {
					for (const op of sequence) {
						const heldBefore = cardsOf(store).filter((card) => card.hold !== null).map((card) => ({ id: card.id, status: card.status, hold: card.hold }));
						if (op.type === "hook") {
							await appendHook(op.phase);
						} else if (op.type === "explicit") {
							const current = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
							updateCard(current, BOTS, "alpha", mainId, { status: op.status });
							current.close();
						} else if (op.type === "wait") {
							await board(["wait", String(mainId), "--", "Need a decision?"], { bot: "alpha" });
						} else if (op.type === "bind") {
							putAgentWatch(store, { name: "feat-x", mux: "tern", host: "local", pane: "p1", since, goal: "feat-x" });
							const current = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
							const status = current.prepare("SELECT status FROM board_cards WHERE id = ?").get(mainId).status;
							if (status !== "dismissed") inImmediate(current, () => bindAgentCard(current, "alpha", mainId, "alpha", "feat-x", { activate: true }));
							current.close();
						} else if (op.type === "watch-close") {
							putAgentWatch(store, { name: "feat-x", mux: "tern", host: "local", pane: "p1", since, goal: "feat-x", closing: { at: "t", ack: "none", note: "done" } });
						} else if (op.type === "watch-open") {
							putAgentWatch(store, { name: "feat-x", mux: "tern", host: "local", pane: "p1", since, goal: "feat-x" });
						} else if (op.type === "pr") {
							const number = op.number;
							if (watchedPrs.has(number)) {
								unwatchPr(store, "o/r", number);
								watchedPrs.delete(number);
							} else {
								watchPr(store, "o/r", number, "feat-x", "generated");
								watchedPrs.add(number);
							}
						} else if (op.type === "ask") {
							const liveBound = cardsOf(store).some((card) => card.id === mainId && card.agentName === "feat-x" && !["done", "dismissed"].includes(card.status));
							if (!liveBound) continue;
							const id = String(++rowSeq);
							const out = await inbox(["add", "--source", "agents", "--place", "feat-x", "--key", `agents:feat-x:s1:idle:${id}`, "--subject", "feat-x idle", "--note", `turn ended with no new RESULT. Last output: ask ${id}`, "--field", "event=idle", "--field", "state=no-result"], store);
							const made = /^(do|notify) (\d+) /.exec(out);
							if (made) {
								askIds.push(made[2]);
								await inbox(["done", made[2], "--verdict", "waiting-user", "--note", `Question ${id}?`], store);
							}
						} else if (op.type === "archive-ask") {
							const id = askIds.shift();
							if (id) await inbox(["done", id, "--verdict", "nothing-pending", "--note", "answered"], store);
						} else if (op.type === "reconcile") {
							reconcileAutoCards(bots, { dryRun: false });
						} else if (op.type === "fault") {
							const current = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
							if (current.prepare("SELECT hold FROM board_cards WHERE id = ?").get(mainId).hold === null) {
								updateCard(current, BOTS, "alpha", mainId, { status: "working" });
							}
							current.close();
							putCursor(store, "observed", { watches: {} });
							const held = cardsOf(store).find((card) => card.id === mainId)?.hold !== null;
							const error = console.error;
							const lines = [];
							console.error = (...parts) => lines.push(parts.join(" "));
							tailer.stop();
							tailer = new AgentTailer({ store, inbox: (args) => inbox(args, store), result: async () => ({ version: "", status: "", open: "", mtime: 0, retro: false }), warn: (line) => lines.push(String(line)) });
							tailer.start();
							try {
								await appendHook("idle", !held);
							} finally {
								console.error = error;
							}
							if (!held) ok(lines.some((line) => line.includes("injected projection fault")));

						} else if (op.type === "replay") {
							tailer.stop();
							const offset = getCursor(store, "agent-events")?.hosts?.local?.offset ?? 0;
							tailer = new AgentTailer({ store, inbox: (args) => inbox(args, store), result: async () => ({ version: "", status: "", open: "", mtime: 0, retro: false }), warn: () => {} });
							tailer.start();
							await tailer.poke();
							const beforeOpen = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
							const before = snapshot(beforeOpen);
							beforeOpen.close();
							await appendHook("working");
							const afterFirst = cardsOf(store).map((card) => ({ id: card.id, status: card.status, hold: card.hold }));
							tailer.stop();
							putCursor(store, "agent-events", { hosts: { local: { offset } } });
							tailer = new AgentTailer({ store, inbox: (args) => inbox(args, store), result: async () => ({ version: "", status: "", open: "", mtime: 0, retro: false }), warn: () => {} });
							tailer.start();
							await tailer.poke();
							deepStrictEqual(cardsOf(store).map((card) => ({ id: card.id, status: card.status, hold: card.hold })), afterFirst, "suffix replay changed cards");
							const expected = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
							const beforeReopen = snapshot(expected);
							expected.close();
							const reopened = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
							deepStrictEqual(snapshot(reopened), beforeReopen, "DB reopen changed card state");
							reopened.close();
						}

						if (["hook", "watch-close", "pr", "reconcile", "fault", "replay"].includes(op.type)) {
							for (const held of heldBefore.filter((card) => card.id === mainId)) {
								const after = cardsOf(store).find((card) => card.id === held.id);
								deepStrictEqual(after && { id: after.id, status: after.status, hold: after.hold }, held, `${op.type} changed held card #${held.id}`);
							}
						}
						if (["replay", "reconcile"].includes(op.type)) {
							const direct = openBoard({ root: bots, busyTimeoutMs: 5000, create: false });
							const plain = { ...direct.prepare("SELECT status, hold FROM board_cards WHERE id = ?").get(plainId) };
							strictEqual(projectAgentCard(direct, "alpha", "not-bound", readObserved(store).watches["feat-x"]), undefined);
							deepStrictEqual({ ...direct.prepare("SELECT status, hold FROM board_cards WHERE id = ?").get(plainId) }, plain);
							direct.close();
						}
						invariant(store);
					}
				} finally {
					tailer.stop();
					rmSync(root, { recursive: true, force: true });
				}
			}),
			{ numRuns: 40 },
		);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
	console.log(failed === 0 ? "PASS U25: 40 generated board state-machine runs" : `FAIL U25: ${failed}`);
}

main().catch((error) => {
	console.error(error);
	process.exitCode = 1;
});
