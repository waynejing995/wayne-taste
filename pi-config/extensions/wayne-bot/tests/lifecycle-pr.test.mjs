/**
 * U4-U9, U12, U37, U38 (I2): agent-card done gate and PR settlement in the state layer.
 * `settleAgentCard` decides the agent card on every watch/PR change; merged/closed PRs settle their
 * watch once with one comment; unwatch closes the `pr:` card when no bot watches; watch adds a comment.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/lifecycle-pr.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-lifecycle-pr-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { addEvent, recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { agentCardAction, agentKey, channelCardAction, drainInbound, keptCardStatus, prKey, reconcileAutoCards, rowCardSpec, threadKey } = await jiti.import("../state/auto-cards.ts");
const { agentCardFor, bindAgentCard, createCard, inImmediate, openBoard, showCard, upsertAutoCard } = await jiti.import("../state/board.ts");
const { MIGRATE_V2, SCHEMA_V1, SCHEMA_VERSION, openState, stateDbPath } = await jiti.import("../state/db.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");
const { bindCardToAgent, closePrWatch, listAgentWatches, ownerPrWatches, putAgentWatch, removeAgentWatch, syncPrSnapshots, unwatchPr, watchPr } = await jiti.import("../state/watches.ts");

const REPO = "o/r";
const RULES = "github:\n  o/r:\n    - action: ignore\n";
const BOTS = new Set(["alpha", "beta", "wayne"]);

let failed = 0;
async function check(label, fn) {
	const dir = mkdtempSync(join(tmp, "case-"));
	const botsDir = join(dir, "bots");
	const inboxDir = join(dir, "inbox");
	mkdirSync(inboxDir, { recursive: true });
	process.env.WAYNE_BOTS_DIR = botsDir;
	makeBot(botsDir, "alpha", { inbox: inboxDir });
	writeFileSync(join(inboxDir, "rules.yaml"), RULES);
	const store = openStore(inboxDir, "alpha", botsDir);
	try {
		await fn(store, dir, botsDir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? (e.stack ?? e.message) : e}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

const entryOf = (name, o = {}) => ({ name, mux: "tern", host: "local", pane: "1", goal: `goal ${name}`, since: `2026-01-01 00:00:0${o.n ?? 1}`, ...o });

const boardDb = (store, create = false) => openBoard({ root: store.root, busyTimeoutMs: 5000, create });

const agentCard = (store, name, bot = "alpha") => {
	const db = boardDb(store);
	if (!db) return undefined;
	try {
		return agentCardFor(db, bot, name);
	} finally {
		db.close();
	}
};

const commentsOf = (store, cardId) => {
	const db = boardDb(store, true);
	try {
		return db.prepare("SELECT author, body FROM board_comments WHERE card_id = ? ORDER BY id").all(cardId).map((r) => ({ author: r.author, body: r.body }));
	} finally {
		db.close();
	}
};

const prCard = (store, n) => {
	const db = boardDb(store);
	if (!db) return undefined;
	try {
		return db.prepare("SELECT id, status, source_key FROM board_cards WHERE source_key = ?").get(prKey(REPO, n));
	} finally {
		db.close();
	}
};

const userVersion = (root) => {
	const db = openState(root, { write: false, busyTimeoutMs: 5000 });
	if (!db) return undefined;
	try {
		return Number(db.prepare("PRAGMA user_version").get()?.user_version);
	} finally {
		db.close();
	}
};

const snap = (number, o = {}) => ({ number, prState: "OPEN", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "h1", ...o });

try {
	await check("U4: closing with 3 open PRs keeps the card waiting and comments once; each merge keeps it until the last closes it", async (store) => {
		putAgentWatch(store, entryOf("n"));
		for (const n of [1, 2, 3]) watchPr(store, REPO, n, "n");
		const card = agentCard(store, "n");
		strictEqual(card.status, "working");

		putAgentWatch(store, { ...entryOf("n"), closing: { at: "t", ack: "a", note: "k" } });
		const closing = agentCard(store, "n");
		strictEqual(closing.status, "waiting", "open PRs keep the closing agent's card waiting");
		const waiting = commentsOf(store, card.id).filter((c) => c.body.startsWith("agent closed; waiting on"));
		deepStrictEqual(waiting, [{ author: "alpha", body: "agent closed; waiting on 3 open PR(s): o/r#1, o/r#2, o/r#3" }]);

		syncPrSnapshots(store, REPO, [snap(1, { prState: "MERGED" })]);
		strictEqual(agentCard(store, "n").status, "waiting");
		strictEqual(commentsOf(store, card.id).filter((c) => c.body === "PR o/r#1 merged" && c.author === "github-prs").length, 1);
		syncPrSnapshots(store, REPO, [snap(2, { prState: "MERGED" })]);
		strictEqual(agentCard(store, "n").status, "waiting");
		syncPrSnapshots(store, REPO, [snap(3, { prState: "MERGED" })]);
		strictEqual(agentCard(store, "n").status, "done", "the last open PR merged closes the card");
		strictEqual(commentsOf(store, card.id).filter((c) => c.body.startsWith("agent closed; waiting on")).length, 1, "the waiting comment is not repeated");
	});

	await check("U4: removeAgentWatch with 3 open PRs keeps the card waiting and comments once", async (store) => {
		putAgentWatch(store, entryOf("n"));
		for (const n of [1, 2, 3]) watchPr(store, REPO, n, "n");
		const card = agentCard(store, "n");
		strictEqual(removeAgentWatch(store, "n"), true);
		strictEqual(agentCard(store, "n").status, "waiting", "open PRs keep the card waiting after the watch is gone");
		deepStrictEqual(commentsOf(store, card.id).filter((c) => c.body.startsWith("agent closed; waiting on")), [
			{ author: "alpha", body: "agent closed; waiting on 3 open PR(s): o/r#1, o/r#2, o/r#3" },
		]);
		strictEqual(removeAgentWatch(store, "n"), false, "a second remove changes nothing");
		strictEqual(commentsOf(store, card.id).filter((c) => c.body.startsWith("agent closed; waiting on")).length, 1);
	});

	await check("U5: watching 3 PRs comments the agent card three times and ownerPrWatches lists them open with pr_state null; an owner with no card gets no comment", async (store) => {
		putAgentWatch(store, entryOf("n"));
		const card = agentCard(store, "n");
		for (const n of [3, 1, 2]) watchPr(store, REPO, n, "n");
		deepStrictEqual(
			commentsOf(store, card.id).map((c) => c.body),
			["watching PR o/r#3", "watching PR o/r#1", "watching PR o/r#2"],
		);
		const watches = ownerPrWatches(store, "n");
		strictEqual(watches.length, 3);
		deepStrictEqual(watches.map((w) => w.number), [1, 2, 3]);
		ok(watches.every((w) => w.closed_at === null && w.pr_state === null), JSON.stringify(watches));

		watchPr(store, REPO, 9, "nobody");
		const db = boardDb(store, true);
		try {
			strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_comments WHERE body = 'watching PR o/r#9'").get().n, 0, "no agent card, no comment");
		} finally {
			db.close();
		}
	});

	await check("U5: ownerPrWatches lists open watches before closed ones, each by repo then number", async (store) => {
		watchPr(store, REPO, 2, "n");
		watchPr(store, "o/r", 1, "n");
		unwatchPr(store, REPO, 2);
		watchPr(store, REPO, 4, "n");
		const watches = ownerPrWatches(store, "n");
		deepStrictEqual(
			watches.map((w) => [w.closed_at === null ? "open" : "closed", w.repo, w.number]),
			[["open", "o/r", 1], ["open", "o/r", 4], ["closed", "o/r", 2]],
		);
		strictEqual(watches[2].pr_state, null);
	});

	await check("U6: a MERGED snapshot, a merged ledger event and a repeated MERGED snapshot close the watch once with one comment; a CLOSED snapshot says closed without merge", async (store) => {
		putAgentWatch(store, entryOf("n"));
		watchPr(store, REPO, 5, "n");
		// The owner's card is working, so the failing CI is absorbed as a comment and no pr card opens [R18].
		syncPrSnapshots(store, REPO, [snap(5, { ciState: "FAILURE" })]);
		strictEqual(prCard(store, 5), undefined, "the live owner absorbs the CI failure");
		const card = agentCard(store, "n");

		syncPrSnapshots(store, REPO, [snap(5, { prState: "MERGED" })]);
		addEvent(store, { source: "github", place: REPO, key: "github:o/r#5:merged", subject: "r#5", fields: ["event=merged", "number=5"] });
		syncPrSnapshots(store, REPO, [snap(5, { prState: "MERGED" })]);

		strictEqual(prCard(store, 5), undefined, "the merge settles the absorbed PR without opening a pr card");
		const db = boardDb(store, true);
		try {
			const watch = db.prepare("SELECT close_reason, closed_at FROM pr_watches WHERE repo = ? AND number = 5").get(REPO);
			strictEqual(watch.close_reason, "merged");
			ok(watch.closed_at, "the watch is closed");
		} finally {
			db.close();
		}
		strictEqual(commentsOf(store, card.id).filter((c) => c.body === "PR o/r#5 merged" && c.author === "github-prs").length, 1, "exactly one merged comment");

		watchPr(store, REPO, 6, "n");
		syncPrSnapshots(store, REPO, [snap(6, { prState: "CLOSED" })]);
		syncPrSnapshots(store, REPO, [snap(6, { prState: "CLOSED" })]);
		const closed = boardDb(store, true);
		try {
			strictEqual(closed.prepare("SELECT close_reason FROM pr_watches WHERE number = 6").get().close_reason, "closed");
		} finally {
			closed.close();
		}
		strictEqual(commentsOf(store, card.id).filter((c) => c.body === "PR o/r#6 closed without merge").length, 1);
	});

	await check("U7: all three PRs merged while the watch is live leaves the card working; closing then marks it done with no waiting comment", async (store) => {
		putAgentWatch(store, entryOf("n"));
		for (const n of [1, 2, 3]) watchPr(store, REPO, n, "n");
		const card = agentCard(store, "n");
		for (const n of [1, 2, 3]) syncPrSnapshots(store, REPO, [snap(n, { prState: "MERGED" })]);
		strictEqual(agentCard(store, "n").status, "working", "a live watch keeps the card after every PR merged");

		putAgentWatch(store, { ...entryOf("n"), closing: { at: "t", ack: "a", note: "k" } });
		strictEqual(agentCard(store, "n").status, "done");
		strictEqual(commentsOf(store, card.id).filter((c) => c.body.startsWith("agent closed; waiting on")).length, 0, "no open PR, no waiting comment");
	});

	await check("U8: reconcile keeps a closing watch with an open PR, closes one with none, keeps an absent watch with open PRs, and keeps a bound open card with no watch", async (store, _dir, botsDir) => {
		const root = store.root;
		const db = openState(root, { write: true, busyTimeoutMs: 5000 });
		db.close();
		const write = (sql, ...params) => {
			const conn = openState(root, { write: true, busyTimeoutMs: 5000 });
			try {
				conn.prepare(sql).run(...params);
			} finally {
				conn.close();
			}
		};
		const body = (name, closing) => JSON.stringify({ name, mux: "tern", host: "local", pane: "1", goal: name, since: "2026-01-01 00:00:01", ...(closing ? { closing: { at: "t", ack: "a", note: "k" } } : {}) });
		write("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES ('alpha', 'kept', 0, ?)", body("kept", true));
		write("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES ('alpha', 'stale', 1, ?)", body("stale", true));
		write("INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at) VALUES ('alpha', 'o/r', 1, 'kept', '', '2026-01-01T00:00:00.000Z')");
		write("INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at) VALUES ('alpha', 'o/r', 2, 'gone', '', '2026-01-01T00:00:00.000Z')");
		const board = boardDb(store, true);
		try {
			inImmediate(board, () => {
				upsertAutoCard(board, "alpha", { sourceKey: agentKey("alpha", "kept"), eventKey: "2026-01-01 00:00:01", title: "kept", kind: "work", status: "working", owner: "alpha", agentName: "kept" });
				upsertAutoCard(board, "alpha", { sourceKey: agentKey("alpha", "stale"), eventKey: "2026-01-01 00:00:01", title: "stale", kind: "work", status: "working", owner: "alpha", agentName: "stale" });
				upsertAutoCard(board, "alpha", { sourceKey: agentKey("alpha", "gone"), eventKey: "2026-01-01 00:00:01", title: "gone", kind: "work", status: "working", owner: "alpha", agentName: "gone" });
				const bound = upsertAutoCard(board, "alpha", { sourceKey: "teams-thread:c:open", eventKey: "open", title: "bound open", kind: "work", status: "open", owner: "alpha" });
				bindAgentCard(board, "alpha", bound.id, "alpha", "bound", { activate: false });
			});
		} finally {
			board.close();
		}

		reconcileAutoCards(root, { dryRun: false });
		strictEqual(agentCard(store, "kept").status, "waiting", "a closing watch with an open PR stays waiting");
		strictEqual(agentCard(store, "stale").status, "done", "a closing watch with no open PR is closed by reconcile");
		strictEqual(agentCard(store, "gone").status, "waiting", "an absent watch with an open PR stays waiting");
		const boundCard = agentCard(store, "bound");
		strictEqual(boundCard.status, "open", "a bound open card with no watch stays open");
		strictEqual(boundCard.sourceKey, "teams-thread:c:open");
		void botsDir;
	});

	await check("U9: the sole watcher unwatching closes the pr card; a second bot watching keeps it; unwatching a closing agent's last open PR closes the agent card", async (store, dir, botsDir) => {
		const inboxB = join(dir, "inbox-b");
		mkdirSync(inboxB, { recursive: true });
		writeFileSync(join(inboxB, "rules.yaml"), RULES);
		makeBot(botsDir, "beta", { inbox: inboxB });
		const beta = openStore(inboxB, "beta", botsDir);

		watchPr(store, REPO, 7, "n");
		syncPrSnapshots(store, REPO, [snap(7, { ciState: "FAILURE" })]);
		strictEqual(prCard(store, 7).status, "open");
		unwatchPr(store, REPO, 7);
		strictEqual(prCard(store, 7).status, "done", "the sole watcher unwatching closes the pr card");

		watchPr(store, REPO, 8, "n");
		watchPr(beta, REPO, 8, "n");
		syncPrSnapshots(store, REPO, [snap(8, { ciState: "FAILURE" })]);
		strictEqual(prCard(store, 8).status, "open");
		unwatchPr(store, REPO, 8);
		strictEqual(prCard(store, 8).status, "open", "another bot still watches, so the pr card stays");

		watchPr(store, REPO, 9, "closer");
		putAgentWatch(store, entryOf("closer"));
		putAgentWatch(store, { ...entryOf("closer"), closing: { at: "t", ack: "a", note: "k" } });
		strictEqual(agentCard(store, "closer").status, "waiting");
		unwatchPr(store, REPO, 9);
		strictEqual(agentCard(store, "closer").status, "done", "unwatching the last open PR of a closing agent closes its card");
	});

	await check("U12: every new state operation leaves user_version SCHEMA_VERSION on a fresh root and on a v2 fixture DB", async (store, dir) => {
		putAgentWatch(store, entryOf("seed"));
		strictEqual(userVersion(store.root), SCHEMA_VERSION, "a fresh root migrates to SCHEMA_VERSION on the first write");
		putAgentWatch(store, entryOf("n"));
		watchPr(store, REPO, 1, "n");
		syncPrSnapshots(store, REPO, [snap(1)]);
		unwatchPr(store, REPO, 1);
		removeAgentWatch(store, "n");
		reconcileAutoCards(store.root, { dryRun: false });
		strictEqual(userVersion(store.root), SCHEMA_VERSION);

		const fixture = join(dir, "v2");
		mkdirSync(fixture, { recursive: true });
		makeBot(fixture, "alpha");
		const built = openSqlite(stateDbPath(fixture));
		built.exec("PRAGMA foreign_keys=OFF");
		built.exec(SCHEMA_V1);
		built.exec(MIGRATE_V2);
		built.exec("PRAGMA user_version = 2");
		built.exec("PRAGMA foreign_keys=ON");
		built.close();
		const fixtureInbox = join(fixture, "alpha", "inbox");
		mkdirSync(fixtureInbox, { recursive: true });
		writeFileSync(join(fixtureInbox, "rules.yaml"), RULES);
		const fixtureStore = openStore(fixtureInbox, "alpha", fixture);
		putAgentWatch(fixtureStore, entryOf("n"));
		watchPr(fixtureStore, REPO, 1, "n");
		strictEqual(userVersion(fixture), SCHEMA_VERSION, "an operation on a v2 fixture migrates it to SCHEMA_VERSION and leaves it there");
	});

	await check("U37: bindCardToAgent with a live watch lifts the bound open card to working; a closing watch and no watch leave the status", async (store) => {
		putAgentWatch(store, entryOf("live"));
		putAgentWatch(store, { ...entryOf("closing"), closing: { at: "t", ack: "a", note: "k" } });
		const db = boardDb(store, true);
		try {
			const live = inImmediate(db, () => {
				const card = upsertAutoCard(db, "alpha", { sourceKey: "teams-thread:c:fresh", eventKey: "fresh", title: "fresh", kind: "work", status: "open", owner: "alpha" });
				return { id: card.id, bound: bindCardToAgent(db, "alpha", card.id, "alpha", "live") };
			});
			const liveId = live.id;
			strictEqual(live.bound.status, "working");
			strictEqual(showCard(db, liveId).card.status, "working");
			strictEqual(showCard(db, liveId).card.sourceKey, "teams-thread:c:fresh", "the lift keeps the bound card's own key");
			ok(live.bound.lifted === true, "the live watch lifts the bound open card");

			const closing = inImmediate(db, () => {
				const card = upsertAutoCard(db, "alpha", { sourceKey: "teams-thread:c:closing", eventKey: "closing", title: "closing", kind: "work", status: "open", owner: "alpha" });
				return { id: card.id, bound: bindCardToAgent(db, "alpha", card.id, "alpha", "closing") };
			});
			strictEqual(closing.bound.status, "open", "a closing watch binds without lifting");
			strictEqual(showCard(db, closing.id).card.status, "open");

			const none = inImmediate(db, () => {
				const card = upsertAutoCard(db, "alpha", { sourceKey: "teams-thread:c:none", eventKey: "none", title: "none", kind: "work", status: "open", owner: "alpha" });
				return { id: card.id, bound: bindCardToAgent(db, "alpha", card.id, "alpha", "none") };
			});
			strictEqual(none.bound.status, "open", "no watch binds without lifting");
			strictEqual(showCard(db, none.id).card.status, "open");
		} finally {
			db.close();
		}
		void BOTS;
	});

	await check("U38: a Wayne root drains to an open teams-thread card; bind activates it to working, settle closes it, and a resolved event closes a live one", async (store, dir, botsDir) => {
		makeBot(botsDir, "wayne");
		const root = store.root;
		const db0 = openState(root, { write: true, busyTimeoutMs: 5000 });
		db0.prepare("INSERT INTO board_inbound (id, body, created_at) VALUES (?, ?, ?)").run(
			"0001-wayne",
			JSON.stringify({ type: "root", by: "wayne", teamId: "t", channelId: "c", rootId: "r1", title: "Wayne asked", author: "wayne" }),
			"2026-01-01T00:00:00.000Z",
		);
		db0.close();
		const lines = drainInbound(root);
		ok(lines.some((l) => l.includes(threadKey("c", "r1"))), lines.join("\n"));
		const drained = boardDb(store, true);
		let cardId;
		try {
			const card = drained.prepare("SELECT id, status, source_key FROM board_cards WHERE source_key = ?").get(threadKey("c", "r1"));
			strictEqual(card.status, "open", "a Wayne root opens, it does not start working");
			cardId = card.id;
			const bound = inImmediate(drained, () => bindAgentCard(drained, "wayne", card.id, "alpha", "n", { activate: true }));
			strictEqual(bound.status, "working");
			strictEqual(drained.prepare("SELECT source_key FROM board_cards WHERE id = ?").get(card.id).source_key, threadKey("c", "r1"), "binding keeps the thread key");
			strictEqual(agentCardFor(drained, "alpha", "n")?.id, card.id, "agentCardFor finds the bound card by owner and agent name");
		} finally {
			drained.close();
		}

		putAgentWatch(store, entryOf("n"));
		const closing = boardDb(store, true);
		try {
			inImmediate(closing, () => bindAgentCard(closing, "alpha", cardId, "alpha", "n", { activate: false }));
		} finally {
			closing.close();
		}
		putAgentWatch(store, { ...entryOf("n"), closing: { at: "t", ack: "a", note: "k" } });
		const dbx = boardDb(store, true);
		const settled = dbx.prepare("SELECT status, source_key, agent_name FROM board_cards WHERE id = ?").get(cardId);
		dbx.close();
		deepStrictEqual({ ...settled }, { status: "done", source_key: threadKey("c", "r1"), agent_name: "n" }, "the done gate closes the bound card");

		const db1 = openState(root, { write: true, busyTimeoutMs: 5000 });
		db1.prepare("INSERT INTO board_inbound (id, body, created_at) VALUES (?, ?, ?)").run(
			"0002-live",
			JSON.stringify({ type: "root", by: "wayne", teamId: "t", channelId: "c", rootId: "r2", title: "Still open", author: "wayne" }),
			"2026-01-01T00:00:01.000Z",
		);
		db1.prepare("INSERT INTO board_inbound (id, body, created_at) VALUES (?, ?, ?)").run(
			"0003-resolved",
			JSON.stringify({ type: "resolved", teamId: "t", channelId: "c", rootId: "r2", author: "wayne" }),
			"2026-01-01T00:00:02.000Z",
		);
		db1.close();
		drainInbound(root);
		const after = boardDb(store, true);
		try {
			strictEqual(after.prepare("SELECT status FROM board_cards WHERE source_key = ?").get(threadKey("c", "r2")).status, "done", "a resolved event closes a live thread card");
		} finally {
			after.close();
		}
		void dir;
	});

	await check("U38: an agent ask row tagged ask-wayne yields no card and leaves the agent card working; an explicit inbox ask still yields decision/waiting", async (store) => {
		writeFileSync(join(store.dir, "rules.yaml"), `${RULES}agents:\n  n:\n    - when: { event: ask }\n      action: do\n      tag: ask-wayne\n`);
		putAgentWatch(store, entryOf("n"));
		strictEqual(agentCard(store, "n").status, "working");
		const askRow = { source: "agents", key: "agents:n:ask:42", tag: "ask-wayne", subject: "Which branch?", link: "" };
		strictEqual(rowCardSpec("alpha", "9", askRow), undefined, "an agent ask event yields no card");
		addEvent(store, { source: "agents", place: "n", key: "agents:n:ask:42", subject: "Which branch?", fields: ["event=ask"] });
		strictEqual(agentCard(store, "n").status, "working", "the ask row does not touch the agent card");
		const db = boardDb(store, true);
		try {
			strictEqual(db.prepare("SELECT COUNT(*) AS n FROM board_cards WHERE source_key LIKE 'inbox-row:%'").get().n, 0, "the ask row wrote no card");
		} finally {
			db.close();
		}

		recordDirect(store, "ask-wayne", "notify", "plain-ask", "Ship it?", "ask", "", "", "alpha");
		const asked = boardDb(store, true);
		try {
			const row = asked.prepare("SELECT kind, status, hold FROM board_cards WHERE source_key LIKE 'inbox-row:%'").get();
			const card = { kind: row.kind, status: row.status, hold: row.hold };
			deepStrictEqual(card, { kind: "decision", status: "needs_you", hold: "rule" }, "an explicit inbox ask yields decision/needs_you with hold rule");
		} finally {
			asked.close();
		}
	});

	await check("U38: channelCardAction yields open for a Wayne root and needs_you for a bot decision root", async () => {
		const wayne = channelCardAction({ type: "root", by: "wayne", teamId: "t", channelId: "c", rootId: "r", title: "Wayne asked", author: "wayne" });
		strictEqual(wayne.upsert.status, "open");
		strictEqual(wayne.upsert.kind, "work");
		const bot = channelCardAction({ type: "root", by: "bot", teamId: "t", channelId: "c", rootId: "r", title: "Need a call", board: "decision", author: "alpha" });
		strictEqual(bot.upsert.status, "needs_you");
		strictEqual(bot.upsert.kind, "decision");
	});

	await check("U17: keptCardStatus holds gone/closing/absent with open PR at waiting, skips held, and closes PR back to open (gone) or done (closing)", async (store) => {
		strictEqual(keptCardStatus({ keep: true }, 1, "working"), "waiting");
		strictEqual(keptCardStatus({ keep: true }, 1, "open"), "waiting");
		strictEqual(keptCardStatus({ keep: true }, 1, "done"), "waiting");
		strictEqual(keptCardStatus({ keep: true }, 1, "needs_you", null), "waiting");
		strictEqual(keptCardStatus({ keep: true }, 1, "needs_you", "wayne"), undefined);
		strictEqual(keptCardStatus({ keep: true }, 1, "waiting"), undefined);

		// Gone watch with open PR -> waiting; PR closes -> open
		putAgentWatch(store, entryOf("gone-pr"));
		watchPr(store, REPO, 11, "gone-pr");
		putAgentWatch(store, { ...entryOf("gone-pr"), gone: { at: "t" } });
		strictEqual(agentCard(store, "gone-pr").status, "waiting");
		syncPrSnapshots(store, REPO, [snap(11, { prState: "MERGED" })]);
		strictEqual(agentCard(store, "gone-pr").status, "open");

		// Done card with stopped watch + PR watched later -> waiting; PR closes -> done
		putAgentWatch(store, entryOf("done-pr"));
		putAgentWatch(store, { ...entryOf("done-pr"), closing: { at: "t", ack: "a", note: "k" } });
		strictEqual(agentCard(store, "done-pr").status, "done");
		watchPr(store, REPO, 12, "done-pr");
		strictEqual(agentCard(store, "done-pr").status, "waiting");
		syncPrSnapshots(store, REPO, [snap(12, { prState: "CLOSED" })]);
		strictEqual(agentCard(store, "done-pr").status, "done");
	});

	await check("agentCardAction: live upserts, gone keeps or reopens, closing or absent keeps only with open PRs or an open card", async () => {
		const live = agentCardAction("alpha", entryOf("n"), 0, undefined);
		strictEqual(live.upsert.sourceKey, agentKey("alpha", "n"));
		strictEqual(live.upsert.status, "working");
		deepStrictEqual(agentCardAction("alpha", { ...entryOf("n"), gone: true }, 2, "working"), { keep: true });
		deepStrictEqual(agentCardAction("alpha", { ...entryOf("n"), gone: true }, 0, "working"), { reopen: true });
		deepStrictEqual(agentCardAction("alpha", { ...entryOf("n"), gone: true }, 0, "done"), { keep: true });
		deepStrictEqual(agentCardAction("alpha", { ...entryOf("n"), closing: { at: "t", ack: "a", note: "k" } }, 1, "working"), { keep: true });
		deepStrictEqual(agentCardAction("alpha", undefined, 0, "open"), { keep: true });
		deepStrictEqual(agentCardAction("alpha", undefined, 0, "working"), { close: true });
		deepStrictEqual(agentCardAction("alpha", undefined, 3, "working"), { keep: true });
		ok(!("waiting" in agentCardAction("alpha", entryOf("n"), 0, "waiting")));
	});

	await check("closePrWatch returns whether this call closed the row, and a repeat closes nothing", async (store) => {
		putAgentWatch(store, entryOf("n"));
		watchPr(store, REPO, 4, "n");
		const db = openState(store.root, { write: true, busyTimeoutMs: 5000 });
		try {
			db.exec("BEGIN IMMEDIATE");
			strictEqual(closePrWatch(db, store, REPO, 4, "merged"), true);
			strictEqual(closePrWatch(db, store, REPO, 4, "merged"), false, "the row is already closed");
			db.exec("COMMIT");
		} finally {
			db.close();
		}
		strictEqual(commentsOf(store, agentCard(store, "n").id).filter((c) => c.body === "PR o/r#4 merged").length, 1);
	});
	await check("I2fix: a putAgentWatch bind failure rolls back the half bind inside its savepoint", async (store) => {
		// Card #A is the live agent card holding agent:alpha:n.
		putAgentWatch(store, entryOf("n"));
		const a = agentCard(store, "n");
		strictEqual(a.status, "working");

		// Manual card B passes the bindability check; a trigger aborts only B's UPDATE, after the supersede of #A.
		const db = boardDb(store, true);
		let b;
		try {
			b = createCard(db, BOTS, "alpha", { title: "Manual B" }).result;
			db.exec(`CREATE TRIGGER fail_b_bind BEFORE UPDATE ON board_cards WHEN NEW.id = ${b.id} BEGIN SELECT RAISE(ABORT, 'trigger refuses bind'); END`);
		} finally {
			db.close();
		}

		const errors = [];
		const origErr = console.error;
		console.error = (...args) => errors.push(args.join(" "));
		let result;
		try {
			result = putAgentWatch(store, entryOf("n", { pane: "2" }), { card: b.id });
		} finally {
			console.error = origErr;
		}

		ok(result.bindError !== undefined, "bindError is returned");
		ok(/trigger refuses bind/.test(result.bindError), `bindError names the failure: ${result.bindError}`);

		const after = boardDb(store, true);
		try {
			const aRow = after.prepare("SELECT status, source_key FROM board_cards WHERE id = ?").get(a.id);
			strictEqual(aRow.status, "working", "the superseded holder rolled back to live");
			strictEqual(aRow.source_key, "agent:alpha:n");
			const bRow = after.prepare("SELECT status, source_key, agent_name FROM board_cards WHERE id = ?").get(b.id);
			strictEqual(bRow.status, "open");
			strictEqual(bRow.source_key, null);
			strictEqual(bRow.agent_name, null);
		} finally {
			after.close();
		}
		const watches = listAgentWatches(store);
		strictEqual(watches.length, 1);
		strictEqual(watches[0].name, "n");
		strictEqual(watches[0].pane, "2", "the watch write committed");
		strictEqual(errors.filter((l) => l.includes("wayne-bot: auto card agent-bind failed")).length, 1, "one agent-bind failed stderr line");
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
