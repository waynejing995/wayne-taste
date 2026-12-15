/**
 * U3 (I1): an arbitrary v1 board and its pr watches survive migration, and a second reopen dumps the same rows.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) unshare -rn node tests/state-migrate-v2.prop.test.mjs
 */
import { deepStrictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { SCHEMA_V1, openState, stateDbPath } = await jiti.import("../state/db.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");

const V1_STATUS = ["open", "working", "waiting", "done"];
const textArb = fc.string({ minLength: 0, maxLength: 24 });
const jsonTextArb = fc.array(fc.string({ minLength: 0, maxLength: 8 }), { maxLength: 3 }).map((xs) => JSON.stringify(xs));
const stampArb = fc.integer({ min: 0, max: 27 }).map((n) => `2026-01-${String((n % 28) + 1).padStart(2, "0")}T00:00:00.000Z`);

const cardArb = fc.record({
	title: fc.string({ minLength: 1, maxLength: 24 }),
	status: fc.constantFrom(...V1_STATUS),
	owner: fc.option(textArb, { nil: null }),
	watchers: jsonTextArb,
	links: jsonTextArb,
	summary: textArb,
	created_by: fc.string({ minLength: 1, maxLength: 12 }),
	created_at: stampArb,
	updated_at: stampArb,
});
const commentArb = fc.record({
	author: fc.string({ minLength: 1, maxLength: 12 }),
	body: textArb,
	mentions: jsonTextArb,
	created_at: stampArb,
});
const eventArb = fc.record({
	kind: fc.string({ minLength: 1, maxLength: 12 }),
	actor: fc.string({ minLength: 1, maxLength: 12 }),
	payload: fc.constantFrom("{}", "{\"k\":1}"),
	created_at: stampArb,
	withComment: fc.boolean(),
});
const wakeArb = fc.record({
	target_bot: fc.string({ minLength: 1, maxLength: 12 }),
	created_at: stampArb,
	delivered_at: fc.option(stampArb, { nil: null }),
});
const prArb = fc.record({
	bot_slug: fc.string({ minLength: 1, maxLength: 8 }),
	repo: fc.string({ minLength: 1, maxLength: 12 }),
	number: fc.integer({ min: 1, max: 9999 }),
	owner: textArb,
	note: textArb,
	added_at: stampArb,
	closed_at: fc.option(stampArb, { nil: null }),
	close_reason: fc.option(fc.constantFrom("merged", "closed"), { nil: null }),
});
const worldArb = fc.record({
	cards: fc.array(cardArb, { minLength: 1, maxLength: 4 }),
	comments: fc.array(commentArb, { maxLength: 4 }),
	events: fc.array(eventArb, { maxLength: 4 }),
	wakes: fc.array(wakeArb, { maxLength: 4 }),
	prs: fc.uniqueArray(prArb, { maxLength: 3, selector: (p) => `${p.bot_slug}\0${p.repo}\0${p.number}` }),
	seqGap: fc.integer({ min: 0, max: 20 }),
});

function rows(db, sql) {
	return db.prepare(sql).all().map((r) => ({ ...r }));
}

function dump(db, migrated) {
	return {
		cards: rows(
			db,
			migrated
				? "SELECT id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at, kind, agent_name, pr_ref FROM board_cards ORDER BY id"
				: "SELECT id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at FROM board_cards ORDER BY id",
		),
		comments: rows(db, "SELECT id, card_id, author, body, mentions, created_at FROM board_comments ORDER BY id"),
		events: rows(db, "SELECT id, card_id, kind, actor, comment_id, payload, created_at FROM board_events ORDER BY id"),
		wakes: rows(db, "SELECT id, event_id, target_bot, card_id, created_at, delivered_at FROM board_wakes ORDER BY id"),
		prs: rows(
			db,
			migrated
				? "SELECT bot_slug, repo, number, owner, note, added_at, closed_at, close_reason, pr_state, ci_state, review_verdict, head_sha, synced_at FROM pr_watches ORDER BY bot_slug, repo, number"
				: "SELECT bot_slug, repo, number, owner, note, added_at, closed_at, close_reason FROM pr_watches ORDER BY bot_slug, repo, number",
		),
		seq: rows(db, "SELECT name, seq FROM sqlite_sequence ORDER BY name"),
	};
}

function buildV1(root, world) {
	mkdirSync(root, { recursive: true });
	const db = openSqlite(stateDbPath(root));
	db.exec("PRAGMA foreign_keys=ON");
	db.exec(SCHEMA_V1);
	db.exec("PRAGMA user_version = 1");
	const cardIds = [];
	const insertCard = db.prepare("INSERT INTO board_cards (id, title, status, owner, watchers, links, summary, created_by, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
	world.cards.forEach((card, i) => {
		const id = i * 3 + 1;
		cardIds.push(id);
		insertCard.run(id, card.title, card.status, card.owner, card.watchers, card.links, card.summary, card.created_by, card.created_at, card.updated_at);
	});
	if (world.seqGap > 0) db.prepare("UPDATE sqlite_sequence SET seq = ? WHERE name = 'board_cards'").run(cardIds.at(-1) + world.seqGap);
	const commentIds = [];
	const insertComment = db.prepare("INSERT INTO board_comments (id, card_id, author, body, mentions, created_at) VALUES (?, ?, ?, ?, ?, ?)");
	world.comments.forEach((comment, i) => {
		const id = i + 1;
		commentIds.push(id);
		insertComment.run(id, cardIds[i % cardIds.length], comment.author, comment.body, comment.mentions, comment.created_at);
	});
	const eventIds = [];
	const insertEvent = db.prepare("INSERT INTO board_events (id, card_id, kind, actor, comment_id, payload, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
	world.events.forEach((event, i) => {
		const id = i + 1;
		eventIds.push(id);
		insertEvent.run(id, cardIds[i % cardIds.length], event.kind, event.actor, event.withComment && commentIds.length ? commentIds[i % commentIds.length] : null, event.payload, event.created_at);
	});
	const usedWakes = new Set();
	const insertWake = db.prepare("INSERT INTO board_wakes (event_id, target_bot, card_id, created_at, delivered_at) VALUES (?, ?, ?, ?, ?)");
	world.wakes.forEach((wake, i) => {
		if (eventIds.length === 0) return;
		const eventId = eventIds[i % eventIds.length];
		const key = `${eventId}\0${wake.target_bot}`;
		if (usedWakes.has(key)) return;
		usedWakes.add(key);
		insertWake.run(eventId, wake.target_bot, cardIds[i % cardIds.length], wake.created_at, wake.delivered_at);
	});
	const insertPr = db.prepare("INSERT INTO pr_watches (bot_slug, repo, number, owner, note, added_at, closed_at, close_reason) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
	for (const pr of world.prs) insertPr.run(pr.bot_slug, pr.repo, pr.number, pr.owner, pr.note, pr.added_at, pr.closed_at, pr.close_reason);
	const before = dump(db);
	db.close();
	return before;
}

let failed = 0;
async function check(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? e.stack ?? e.message : e}`);
	}
}

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-migrate-v2-prop-"));
let n = 0;
try {
	await check("U3: generated v1 rows survive migration and a second reopen (50 runs)", async () => {
		await fc.assert(
			fc.asyncProperty(worldArb, async (world) => {
				const root = join(tmp, `r${n++}`);
				const before = buildV1(root, world);
				const migrated = openState(root, { write: true });
				let once;
				try {
					once = dump(migrated, true);
				} finally {
					migrated.close();
				}
				deepStrictEqual(
					once.cards.map(({ kind, agent_name, pr_ref, ...card }) => card),
					before.cards.map((c) => ({ ...c, status: c.status === "waiting" ? "needs_you" : c.status })),
				);
				deepStrictEqual(
					once.cards.map((c) => ({ kind: c.kind, agent_name: c.agent_name, pr_ref: c.pr_ref })),
					before.cards.map(() => ({ kind: "work", agent_name: null, pr_ref: null })),
				);
				deepStrictEqual(once.comments, before.comments);
				deepStrictEqual(once.events, before.events);
				deepStrictEqual(once.wakes, before.wakes);
				deepStrictEqual(
					once.prs.map(({ pr_state, ci_state, review_verdict, head_sha, synced_at, ...pr }) => pr),
					before.prs,
				);
				deepStrictEqual(once.seq.filter((r) => r.name === "board_cards"), before.seq.filter((r) => r.name === "board_cards"));
				const again = openState(root, { write: true });
				try {
					deepStrictEqual(dump(again, true), once);
				} finally {
					again.close();
				}
			}),
			{ numRuns: 50 },
		);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
