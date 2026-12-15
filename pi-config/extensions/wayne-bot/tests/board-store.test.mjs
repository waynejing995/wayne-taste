/**
 * U1-U6, U20 (store half): the board store — schema v1, wake targets, mentions, atomic mutations.
 *
 * The board file lives under a mkdtemp root (HOME and WAYNE_BOTS_DIR point there); nothing
 * touches ~/.wayne and nothing reaches the network.
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = dirname(here);

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const store = await jiti.import("../state/board.ts");
const { MIGRATE_V2, MIGRATE_V3, SCHEMA_V1, openState, stateDbPath, SCHEMA_VERSION } = await jiti.import("../state/db.ts");
const { reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const {
	BoardError, openBoard, extractMentions,
	createCard, updateCard, addComment,
	bindAgentCard, cardColumns, listCards, openCardsFor, setAgentCardStatus, setCardHold, showCard,
	pendingWakes, markDelivered, wakeDelivered,
} = store;

const BOTS = new Set(["alfred", "trace-dev", "engai"]);
const count = (db, table) => db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n;
let rootSeq = 0;
function freshBoard() {
	const root = join(tmp, "roots", `r${++rootSeq}`);
	const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	return { root, db };
}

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

try {
	await check("U1: open creates schema v1 in WAL; card and comment read back with arrays intact", () => {
		strictEqual(stateDbPath("/x"), "/x/wayne-bot.sqlite");
		strictEqual(stateDbPath(), join(process.env.WAYNE_BOTS_DIR, "wayne-bot.sqlite"));
		strictEqual(store.boardPath, undefined);
		strictEqual(openBoard({ root: join(tmp, "missing"), busyTimeoutMs: 100, create: false }), undefined);
		const { db } = freshBoard();
		const change = createCard(db, BOTS, "trace-dev", { title: "Fix CI flake", owner: "alfred", watchers: ["engai"], links: ["JIRA-1", "PR-9"], summary: "keep an eye" });
		ok(change.eventId, "create with targets has an event");
		deepStrictEqual(change.targets, ["alfred", "engai"]);
		strictEqual(change.result.id, 1);
		addComment(db, BOTS, "engai", 1, "first");
		const shown = showCard(db, 1);
		strictEqual(shown.card.title, "Fix CI flake");
		strictEqual(shown.card.status, "open");
		strictEqual(shown.card.owner, "alfred");
		strictEqual(shown.card.createdBy, "trace-dev");
		deepStrictEqual(shown.card.watchers, ["engai"]);
		deepStrictEqual(shown.card.links, ["JIRA-1", "PR-9"]);
		strictEqual(shown.card.summary, "keep an eye");
		strictEqual(shown.comments.length, 1);
		strictEqual(shown.comments[0].author, "engai");
		strictEqual(shown.comments[0].body, "first");
		deepStrictEqual(shown.comments[0].mentions, []);
		strictEqual(db.prepare("PRAGMA journal_mode").get().journal_mode, "wal");
		strictEqual(db.prepare("PRAGMA user_version").get().user_version, SCHEMA_VERSION);
		db.close();
	});

	await check("U1: needs_you cards list with author hold", () => {
		const { db } = freshBoard();
		const created = createCard(db, BOTS, "trace-dev", { title: "Need answer", status: "needs_you" });
		strictEqual(created.result.status, "needs_you");
		strictEqual(created.result.hold, "trace-dev");
		deepStrictEqual(listCards(db, { status: "needs_you" }).map((card) => card.id), [created.result.id]);
		deepStrictEqual(openCardsFor(db, "alfred").map((card) => card.id), [created.result.id]);
		db.close();
	});

	await check("U2: comments are append-only in the file; statuses are constrained; validation throws BoardError", () => {
		const { db } = freshBoard();
		createCard(db, BOTS, "alfred", { title: "a" });
		addComment(db, BOTS, "alfred", 1, "hello");
		throws(() => db.exec("UPDATE board_comments SET body='x'"), /comments are append-only/);
		throws(() => db.exec("DELETE FROM board_comments"), /comments are append-only/);
		throws(() => db.exec("INSERT INTO board_cards (title, status, created_by, created_at, updated_at) VALUES ('x', 'blocked', 'a', 't', 't')"), /CHECK/i);
		throws(() => updateCard(db, BOTS, "alfred", 1, { status: "blocked" }), BoardError);
		throws(() => createCard(db, BOTS, "alfred", { title: "a", owner: "nope" }), BoardError);
		throws(() => createCard(db, BOTS, "alfred", { title: "a", watchers: ["nope"] }), BoardError);
		throws(() => createCard(db, BOTS, "alfred", { title: "   " }), BoardError);
		throws(() => updateCard(db, BOTS, "alfred", 99, { status: "open" }), BoardError);
		throws(() => addComment(db, BOTS, "alfred", 99, "x"), BoardError);
		throws(() => addComment(db, BOTS, "alfred", 1, "   "), BoardError);
		db.close();
	});

	await check("U4: hold constraint rejects raw status-only release", () => {
		const { db } = freshBoard();
		const held = createCard(db, BOTS, "alfred", { title: "held", status: "needs_you" });
		throws(() => db.prepare("UPDATE board_cards SET status = 'working' WHERE id = ?").run(held.result.id), /CHECK/i);
		strictEqual(showCard(db, held.result.id).card.status, "needs_you");
		strictEqual(showCard(db, held.result.id).card.hold, "alfred");
		const open = createCard(db, BOTS, "alfred", { title: "open" });
		db.prepare("UPDATE board_cards SET status = 'working' WHERE id = ?").run(open.result.id);
		strictEqual(showCard(db, open.result.id).card.status, "working");
		db.close();
	});

	await check("U13: explicit status writes establish and clear holds", () => {
		const { db } = freshBoard();
		const card = createCard(db, BOTS, "alfred", { title: "hold state" });
		for (const status of ["needs_you", "working", "waiting", "done", "dismissed"]) {
			const changed = updateCard(db, BOTS, "engai", card.result.id, { status });
			strictEqual(changed.result.status, status);
			strictEqual(changed.result.hold, status === "needs_you" ? "engai" : null);
		}
		updateCard(db, BOTS, "alfred", card.result.id, { status: "open" });
		strictEqual(setAgentCardStatus(db, "alfred", card.result.id, "needs_you"), true);
		strictEqual(showCard(db, card.result.id).card.hold, null);
		strictEqual(showCard(db, card.result.id).card.status, "needs_you");
		strictEqual(setAgentCardStatus(db, "alfred", card.result.id, "working"), true);
		strictEqual(showCard(db, card.result.id).card.status, "working");
		strictEqual(showCard(db, card.result.id).card.hold, null);
		setCardHold(db, card.result.id, "alfred");
		const events = count(db, "board_events");
		strictEqual(setAgentCardStatus(db, "alfred", card.result.id, "done"), false);
		strictEqual(count(db, "board_events"), events);
		strictEqual(showCard(db, card.result.id).card.hold, "alfred");
		db.close();
	});

	await check("U3: wake targets and event kinds follow the design law", () => {
		const { db } = freshBoard();
		const kind = (id) => db.prepare("SELECT kind FROM board_events WHERE id = ?").get(id).kind;
		const payload = (id) => JSON.parse(db.prepare("SELECT payload FROM board_events WHERE id = ?").get(id).payload);

		const c1 = createCard(db, BOTS, "trace-dev", { title: "a", owner: "alfred", watchers: ["engai"] });
		ok(c1.eventId);
		deepStrictEqual(c1.targets, ["alfred", "engai"]);
		strictEqual(kind(c1.eventId), "created");
		deepStrictEqual(payload(c1.eventId), { owner: "alfred", status: "open", kind: "work" });
		strictEqual(count(db, "board_events"), 1);
		strictEqual(count(db, "board_wakes"), 2);

		const c2 = updateCard(db, BOTS, "trace-dev", c1.result.id, { owner: "engai" });
		ok(c2.eventId);
		deepStrictEqual(c2.targets, ["engai"]);
		strictEqual(kind(c2.eventId), "assigned");
		deepStrictEqual(payload(c2.eventId), { owner: ["alfred", "engai"] });
		strictEqual(count(db, "board_events"), 2);
		strictEqual(count(db, "board_wakes"), 3);

		const c3 = createCard(db, BOTS, "trace-dev", { title: "b", owner: "engai", watchers: ["trace-dev"] });
		deepStrictEqual(c3.targets, ["engai"]);
		const c4 = updateCard(db, BOTS, "alfred", c3.result.id, { status: "waiting" });
		ok(c4.eventId);
		deepStrictEqual(c4.targets, ["engai", "trace-dev"]);
		strictEqual(kind(c4.eventId), "status");
		deepStrictEqual(payload(c4.eventId), { status: ["open", "waiting"] });

		const c5 = addComment(db, BOTS, "trace-dev", c3.result.id, "@alfred can you take this?");
		ok(c5.eventId);
		deepStrictEqual(c5.targets, ["alfred", "engai"]);
		strictEqual(kind(c5.eventId), "comment");
		deepStrictEqual(c5.result.mentions, ["alfred"]);
		deepStrictEqual(c5.ignoredMentions, []);

		strictEqual(count(db, "board_events"), 5);
		strictEqual(count(db, "board_wakes"), 8);
		db.close();
	});

	await check("U3b: queued second writer reads post-lock state (no stale-read clobber or former-owner wake)", async () => {
		const { root, db } = freshBoard();
		createCard(db, BOTS, "trace-dev", { title: "race", owner: "alfred" });

		const runQueued = (op) =>
			new Promise((resolve, reject) => {
				const script = `
					import { openBoard, updateCard, addComment } from "./state/board.ts";
					const db = openBoard({ root: ${JSON.stringify(root)}, busyTimeoutMs: 5000, create: false });
					const bots = new Set(${JSON.stringify([...BOTS])});
					process.stdout.write("ready\\n");
					const res = ${op === "update"
						? `updateCard(db, bots, "trace-dev", 1, { status: "working" })`
						: `addComment(db, bots, "trace-dev", 1, "ping")`};
					db.close();
					process.stdout.write(JSON.stringify(res) + "\\n");
				`;
				const child = spawn(
					process.execPath,
					["--no-warnings", "--import", join(pkgRoot, "bin", "strip-types.mjs"), "--input-type=module", "-e", script],
					{ cwd: pkgRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"] },
				);
				let out = "";
				let err = "";
				let committed = false;
				child.stdout.on("data", (chunk) => {
					out += chunk;
					if (!committed && out.includes("ready\n")) {
						committed = true;
						// Wait briefly so the child enters the store call and blocks on BEGIN IMMEDIATE.
						setTimeout(() => db.exec("COMMIT"), 60);
					}
				});
				child.stderr.on("data", (chunk) => (err += chunk));
				child.on("error", reject);
				child.on("close", (code) => {
					if (code !== 0) return reject(new Error(`child exit ${code}: ${err}`));
					const lines = out.trim().split("\n");
					resolve(JSON.parse(lines[lines.length - 1]));
				});
			});

		db.exec("BEGIN IMMEDIATE");
		db.exec("UPDATE board_cards SET owner = 'engai' WHERE id = 1");
		const u = await runQueued("update");
		deepStrictEqual(u.targets, ["engai"]);
		strictEqual(showCard(db, 1).card.owner, "engai");
		strictEqual(showCard(db, 1).card.status, "working");

		db.exec("BEGIN IMMEDIATE");
		db.exec("UPDATE board_cards SET owner = 'alfred' WHERE id = 1");
		const c = await runQueued("comment");
		deepStrictEqual(c.targets, ["alfred"]);
		db.close();
	});

	await check("U4: self-mentions and non-bot mentions; quiet updates wake nobody", () => {
		const { db } = freshBoard();
		createCard(db, BOTS, "alfred", { title: "a", owner: "alfred" });
		const self = addComment(db, BOTS, "alfred", 1, "note @alfred to myself");
		deepStrictEqual(self.result.mentions, ["alfred"]);
		deepStrictEqual(self.targets, []);
		strictEqual(self.eventId, null);
		deepStrictEqual(self.ignoredMentions, []);
		deepStrictEqual(extractMentions("mail x@amd.com and @nobody", BOTS), { mentions: [], ignored: ["nobody"] });

		createCard(db, BOTS, "trace-dev", { title: "b", owner: "engai", watchers: ["alfred"] });
		const ev0 = count(db, "board_events");
		const w0 = count(db, "board_wakes");
		for (const input of [{ summary: "new" }, { links: ["X-1"] }, { watchers: ["alfred", "engai"] }]) {
			const change = updateCard(db, BOTS, "trace-dev", 2, input);
			strictEqual(change.eventId, null);
		}
		strictEqual(count(db, "board_events"), ev0);
		strictEqual(count(db, "board_wakes"), w0);
		const quiet = createCard(db, BOTS, "trace-dev", { title: "c" });
		strictEqual(quiet.eventId, null);
		strictEqual(count(db, "board_events"), ev0);
		strictEqual(count(db, "board_wakes"), w0);
		db.close();
	});

	await check("U5: the target law holds over arbitrary comments (fast-check)", () => {
		const { db } = freshBoard();
		const slugs = ["alfred", "trace-dev", "engai"];
		const token = fc.oneof(
			fc.constantFrom(...slugs).map((s) => "@" + s),
			fc.constantFrom(...slugs).map((s) => `x@${s}.amd.com`),
			fc.string({ minLength: 1, maxLength: 8 }).map((s) => "@" + s.replace(/\s+/g, "")),
			fc.string({ minLength: 1, maxLength: 8 }),
		);
		const body = fc.array(token, { minLength: 1, maxLength: 12 }).map((ws) => ws.join(" "));
		const author = fc.oneof(fc.constantFrom(...slugs), fc.constant("human"));
		const owner = fc.option(fc.constantFrom(...slugs));
		const watchers = fc.array(fc.constantFrom(...slugs), { maxLength: 3 });
		fc.assert(
			fc.property(author, owner, watchers, body, (a, o, ws, b) => {
				if (!b.trim()) return;
				const card = createCard(db, BOTS, "trace-dev", { title: "t", owner: o ?? undefined, watchers: ws });
				const change = addComment(db, BOTS, a, card.result.id, b);
				ok(change.targets.every((t) => t !== a), `author ${a} in targets ${change.targets}`);
				ok(new Set(change.targets).size === change.targets.length, `duplicate target in ${change.targets}`);
				ok(change.targets.every((t) => BOTS.has(t)), `non-bot target in ${change.targets}`);
			}),
			{ numRuns: 150 },
		);
		db.close();
	});

	await check("U6: a failed mutation rolls the whole change back", () => {
		const { db } = freshBoard();
		createCard(db, BOTS, "trace-dev", { title: "a", owner: "alfred", watchers: ["trace-dev"] });
		addComment(db, BOTS, "trace-dev", 1, "ok");
		const c0 = count(db, "board_comments");
		const e0 = count(db, "board_events");
		const w0 = count(db, "board_wakes");
		db.exec("CREATE TEMP TRIGGER wake_boom BEFORE INSERT ON board_wakes BEGIN SELECT RAISE(ABORT, 'boom'); END");
		throws(() => addComment(db, BOTS, "engai", 1, "two targets"), /boom/);
		strictEqual(count(db, "board_comments"), c0);
		strictEqual(count(db, "board_events"), e0);
		strictEqual(count(db, "board_wakes"), w0);
		db.exec("DROP TRIGGER wake_boom");
		const change = addComment(db, BOTS, "engai", 1, "two targets");
		deepStrictEqual(change.targets, ["alfred", "trace-dev"]);
		ok(change.eventId);
		strictEqual(count(db, "board_comments"), c0 + 1);
		strictEqual(count(db, "board_events"), e0 + 1);
		strictEqual(count(db, "board_wakes"), w0 + 2);
		strictEqual(showCard(db, 1).pending.length, w0 + 2);
		db.close();
	});

	await check("U5: kind, agent and pr round-trip; dismissed wakes; kind edits are quiet; list hides done and dismissed", () => {
		const { db } = freshBoard();
		const created = createCard(db, BOTS, "trace-dev", { title: "Decide", kind: "decision", agentName: "  a1  ", prRef: "o/r#1" });
		strictEqual(created.result.kind, "decision");
		strictEqual(created.result.agentName, "a1");
		strictEqual(created.result.prRef, "o/r#1");
		const watched = createCard(db, BOTS, "trace-dev", { title: "owned", owner: "alfred", kind: "decision" });
		deepStrictEqual(JSON.parse(db.prepare("SELECT payload FROM board_events WHERE id = ?").get(watched.eventId).payload), {
			owner: "alfred",
			status: "open",
			kind: "decision",
		});
		const def = createCard(db, BOTS, "alfred", { title: "plain", agentName: "   ", prRef: "" });
		strictEqual(def.result.kind, "work");
		strictEqual(def.result.agentName, null);
		strictEqual(def.result.prRef, null);
		throws(() => createCard(db, BOTS, "alfred", { title: "bad kind", kind: "nope" }), BoardError);
		throws(() => createCard(db, BOTS, "alfred", { title: "bad pr", prRef: "o/r" }), BoardError);
		throws(() => createCard(db, BOTS, "alfred", { title: "bad pr", prRef: "o/r#0" }), BoardError);

		const owned = createCard(db, BOTS, "trace-dev", { title: "drop me", owner: "alfred", kind: "alert" });
		const dismissed = updateCard(db, BOTS, "trace-dev", owned.result.id, { status: "dismissed" });
		ok(dismissed.eventId);
		strictEqual(db.prepare("SELECT kind FROM board_events WHERE id = ?").get(dismissed.eventId).kind, "status");
		deepStrictEqual(dismissed.targets, ["alfred"]);

		const ev0 = count(db, "board_events");
		const w0 = count(db, "board_wakes");
		const quiet = updateCard(db, BOTS, "trace-dev", created.result.id, { kind: "review", agentName: "a2", prRef: "o/r#2" });
		strictEqual(quiet.eventId, null);
		strictEqual(quiet.result.kind, "review");
		strictEqual(quiet.result.agentName, "a2");
		strictEqual(quiet.result.prRef, "o/r#2");
		const cleared = updateCard(db, BOTS, "trace-dev", created.result.id, { agentName: "", prRef: null });
		strictEqual(cleared.eventId, null);
		strictEqual(cleared.result.agentName, null);
		strictEqual(cleared.result.prRef, null);
		strictEqual(count(db, "board_events"), ev0);
		strictEqual(count(db, "board_wakes"), w0);

		createCard(db, BOTS, "alfred", { title: "finished", status: "done", kind: "work" });
		const hidden = listCards(db, {}).map((c) => c.title);
		ok(!hidden.includes("drop me") && !hidden.includes("finished"), hidden.join(","));
		ok(hidden.includes("Decide") && hidden.includes("plain"));
		ok(listCards(db, { all: true }).some((c) => c.status === "dismissed"));
		ok(listCards(db, { all: true }).some((c) => c.status === "done"));
		deepStrictEqual(listCards(db, { status: "dismissed" }).map((c) => c.title), ["drop me"]);
		deepStrictEqual(listCards(db, { status: "done" }).map((c) => c.title), ["finished"]);
		deepStrictEqual(listCards(db, { kind: "alert" }).map((c) => c.title), []);
		deepStrictEqual(listCards(db, { kind: "alert", all: true }).map((c) => c.title), ["drop me"]);

		db.prepare(
			"INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, closed_at, pr_state, ci_state, review_verdict, head_sha, synced_at) VALUES ('alfred', 'o/r', 2, 'alfred', '', 't', 'closed', 'old', 'fail', 'old', 'aaa', '2020-01-01T00:00:00.000Z')",
		).run();
		db.prepare(
			"INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, pr_state, ci_state, review_verdict, head_sha, synced_at) VALUES ('trace-dev', 'o/r', 2, 'trace-dev', '', 't', 'open', 'pass', 'approve', 'bbb', '2026-01-02T00:00:00.000Z')",
		).run();
		updateCard(db, BOTS, "trace-dev", created.result.id, { prRef: "o/r#2", agentName: "a1" });
		db.prepare("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES ('trace-dev', 'a1', 1, ?)").run(JSON.stringify({ mux: "tmux", host: "h", extra: 1 }));
		db.prepare("INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES ('alfred', 'a1', 0, ?)").run(JSON.stringify({ mux: "tern", pane: "1", phase: "idle" }));
		const shown = showCard(db, created.result.id);
		deepStrictEqual(shown.pr, { state: "open", ci: "pass", review: "approve", headSha: "bbb", syncedAt: "2026-01-02T00:00:00.000Z" });
		deepStrictEqual(shown.agent, { botSlug: "alfred", body: { mux: "tern", pane: "1", phase: "idle" } });
		strictEqual(showCard(db, def.result.id).agent, null);
		strictEqual(showCard(db, def.result.id).pr, null);

		const wakes = pendingWakes(db, "alfred");
		const dismissedWake = wakes.find((w) => w.cardId === owned.result.id);
		ok(dismissedWake, "owner wake for dismissed card");
		strictEqual(dismissedWake.card.kind, "alert");
		db.close();
	});

	await check("U33: held earlier agent card is superseded without dismissal", () => {
		const { db } = freshBoard();
		const earlier = createCard(db, BOTS, "alfred", { title: "held earlier", owner: "alfred", agentName: "worker" });
		setCardHold(db, earlier.result.id, "wayne");
		db.prepare("UPDATE board_cards SET source_key = 'agent:alfred:worker' WHERE id = ?").run(earlier.result.id);
		const next = createCard(db, BOTS, "alfred", { title: "new binding", owner: "alfred" });
		const result = bindAgentCard(db, "alfred", next.result.id, "alfred", "worker", { activate: false });
		strictEqual(result.superseded, earlier.result.id);
		const old = showCard(db, earlier.result.id).card;
		strictEqual(old.status, "needs_you");
		strictEqual(old.hold, "wayne");
		strictEqual(old.sourceKey, null);
		strictEqual(old.agentName, null);
		strictEqual(showCard(db, earlier.result.id).comments.at(-1).body, `superseded by #${next.result.id}`);
		db.close();
	});

	await check("shownPr: a richer snapshot beats a newer sparse openPrs-only row from another bot", () => {
		const { db } = freshBoard();
		const created = createCard(db, BOTS, "alfred", { title: "pr card", prRef: "o/r#9" });
		db.prepare(
			"INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, pr_state, ci_state, review_verdict, head_sha, synced_at) VALUES ('alfred', 'o/r', 9, 'alfred', '', 't', 'OPEN', 'FAILURE', 'critical', 'rich', '2026-01-01T00:00:00.000Z')",
		).run();
		// The sparse row is newer and carries pr_state from an openPrs-only poll, but no CI/review fields.
		db.prepare(
			"INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, pr_state, ci_state, review_verdict, head_sha, synced_at) VALUES ('trace-dev', 'o/r', 9, 'trace-dev', '', 't', 'OPEN', NULL, NULL, 'sparse', '2026-12-01T00:00:00.000Z')",
		).run();
		deepStrictEqual(showCard(db, created.result.id).pr, { state: "OPEN", ci: "FAILURE", review: "critical", headSha: "rich", syncedAt: "2026-01-01T00:00:00.000Z" });
		db.close();
	});

	await check("U24: dry-run reconcile on an unmigrated v3 file with a live watch sees the keyed card and writes nothing", () => {
		const root = join(tmp, "roots", `r${++rootSeq}`);
		mkdirSync(root, { recursive: true });
		const bot = makeBot(root, "alfred");
		mkdirSync(bot.inbox, { recursive: true });
		writeFileSync(join(bot.inbox, "rules.yaml"), "schedule: []\n");
		const file = stateDbPath(root);
		const seed = new DatabaseSync(file);
		seed.exec(`PRAGMA foreign_keys=OFF; ${SCHEMA_V1}; ${MIGRATE_V2}; ${MIGRATE_V3}; PRAGMA user_version=3;`);
		seed.exec(`
			INSERT INTO agent_watches (bot_slug, name, ord, body) VALUES (
				'alfred', 'worker', 0,
				'{"name":"worker","mux":"tern","host":"h","pane":"p","goal":"ship it","since":"2026-01-01T00:00:00.000Z"}'
			);
			INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref, source_key, source_event_key)
			VALUES (1, 'ship it', 'working', 'alfred', '[]', '[]', '', 'alfred', 't1', 't2', 'work', 'worker', NULL, 'agent:alfred:worker', '2026-01-01T00:00:00.000Z');
		`);
		seed.close();
		const snapshot = () => {
			const db = new DatabaseSync(file, { readOnly: true });
			try {
				return {
					version: db.prepare("PRAGMA user_version").get().user_version,
					columns: db.prepare("PRAGMA table_info(board_cards)").all().map((column) => column.name),
					cards: db.prepare("SELECT * FROM board_cards").all(),
					watches: db.prepare("SELECT * FROM agent_watches").all(),
				};
			} finally {
				db.close();
			}
		};
		const before = snapshot();
		const lines = reconcileAutoCards(root, { dryRun: true });
		ok(lines.some((line) => line.includes("agent:alfred:worker")), lines.join("\n"));
		const after = snapshot();
		deepStrictEqual(after, before);
		strictEqual(after.version, 3);
		strictEqual(after.columns.includes("hold"), false);
	});

	await check("U2: cardColumns reads v3-shaped files without migration", () => {
		const { root, db } = freshBoard();
		const card = createCard(db, BOTS, "alfred", { title: "v3 readable" });
		db.exec("ALTER TABLE board_cards RENAME COLUMN hold TO hold_future");
		db.exec("PRAGMA user_version = 3");
		db.close();
		const read = openState(root, { write: false, busyTimeoutMs: 200 });
		ok(read, "read-only open failed");
		strictEqual(read.prepare("PRAGMA user_version").get().user_version, 3);
		ok(cardColumns(read).includes("NULL AS hold"));
		strictEqual(listCards(read, {})[0].id, card.result.id);
		strictEqual(listCards(read, {})[0].hold, null);
		read.close();
	});

	await check("U20: a newer schema version is read, not migrated", () => {
		const { root, db } = freshBoard();
		createCard(db, BOTS, "alfred", { title: "future-proof", owner: "trace-dev" });
		db.exec("PRAGMA user_version = 9");
		db.exec("ALTER TABLE board_cards ADD COLUMN extra TEXT");
		const ev = db.prepare("INSERT INTO board_events (card_id, kind, actor, comment_id, payload, created_at) VALUES (1, 'future', 'alfred', NULL, '{}', '2026-01-01T00:00:00.000Z')").run();
		db.prepare("INSERT INTO board_wakes (event_id, target_bot, card_id, created_at) VALUES (?, 'trace-dev', 1, '2026-01-01T00:00:00.000Z')").run(Number(ev.lastInsertRowid));
		db.close();

		const db2 = openBoard({ root, busyTimeoutMs: 200, create: false });
		ok(db2, "reopen failed");
		strictEqual(db2.prepare("PRAGMA user_version").get().user_version, 9);
		strictEqual(listCards(db2, {}).length, 1);
		strictEqual(showCard(db2, 1).card.title, "future-proof");
		const pend = pendingWakes(db2, "trace-dev");
		strictEqual(pend.length, 2);
		strictEqual(pend[0].kind, "created");
		deepStrictEqual(pend[0].payload, { owner: "trace-dev", status: "open", kind: "work" });
		strictEqual(pend[1].kind, "future");
		ok(pend[1].comment === null);
		strictEqual(markDelivered(db2, pend.map((p) => p.wakeId), "2026-02-02T00:00:00.000Z"), 2);
		strictEqual(pendingWakes(db2, "trace-dev").length, 0);
		ok(wakeDelivered(db2, pend[1].eventId, "trace-dev"));
		ok(!wakeDelivered(db2, pend[1].eventId, "alfred"));
		db2.close();
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
