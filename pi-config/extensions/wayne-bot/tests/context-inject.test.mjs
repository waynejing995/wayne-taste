/**
 * U23, U24, U25 (I8): context injection hook (`inbox/context-inject.ts`) and `renderContext`.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) node tests/context-inject.test.mjs
 */
import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");
const { stateDbPath } = await jiti.import("../state/db.ts");
const { upsertFact } = await jiti.import("../inbox/cli/facts.ts");
const { putAgentWatch, watchPr } = await jiti.import("../state/watches.ts");
const { dueHints, listHints, putHint } = await jiti.import("../state/hints.ts");
const { contextInject, renderCards, renderContext } = await jiti.import("../inbox/context-inject.ts");
const { openBoard, createCard, updateCard } = await jiti.import("../state/board.ts");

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

const ROOT = mkdtempSync(join(tmpdir(), "wb-ctx-inject-"));

const DEFAULT_RULES = `github:
  o/r:
    - when: { event: merged }
      action: log
      tag: m
schedule: []
`;

function freshBot(slug, rules = DEFAULT_RULES, root = ROOT) {
	const bot = makeBot(root, slug);
	mkdirSync(bot.inbox, { recursive: true });
	writeFileSync(join(bot.inbox, "rules.yaml"), rules);
	return {
		profile: { id: `${slug}-id`, slug, name: slug, home: bot.home, inbox: bot.inbox, enabled: true },
		store: openStore(bot.inbox, slug, root),
	};
}

const BOTS = new Set(["alpha", "beta"]);

function withBoard(store, fn) {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
	if (!db) throw new Error("openBoard(create) returned undefined");
	try {
		return fn(db);
	} finally {
		db.close();
	}
}

function makeFakePi(getBot) {
	const handlers = new Map();
	contextInject({
		on(event, fn) {
			const list = handlers.get(event) ?? [];
			list.push(fn);
			handlers.set(event, list);
		},
	}, getBot);
	const fire = async (event, ev = {}, ctx = {}) => {
		let result;
		for (const fn of handlers.get(event) ?? []) result = await fn(ev, ctx);
		return result;
	};
	return { handlers, fire };
}

try {
	await check("U23: first prompt injects rules+hints; unchanged second prompt -> undefined; changed decision -> rules again; session_compact -> rules again", async () => {
		const { profile, store } = freshBot("u23");
		upsertFact(store, "decision", "rule-one", "Always use uv run python", "teams", "2026-12-10 08:00");
		watchPr(store, "o/r", 42, "fix-worker");
		putAgentWatch(store, { name: "worker-a", mux: "tern", host: "local", pane: "p1" });
		putHint(store, { key: "check-ci", text: "Verify CI green", dueAt: "2020-01-01 00:00" });

		const branch = [];
		const ctx = {
			agent: { kind: "main" },
			hasUI: true,
			sessionManager: { getBranch: () => branch },
		};
		const { fire } = makeFakePi(() => profile);

		const r1 = await fire("before_agent_start", {}, ctx);
		ok(r1?.message, "first prompt must inject");
		strictEqual(r1.message.customType, "wayne-bot-context");
		strictEqual(r1.message.display, false);
		strictEqual(r1.message.details.bot, "u23");
		ok(r1.message.details.rulesDigest, "rulesDigest must be set");
		strictEqual(r1.message.details.hints.length, 1);
		match(r1.message.content, /\[rule-one\] Always use uv run python/);
		match(r1.message.content, /PR o\/r#42 → fix-worker/);
		match(r1.message.content, /agent worker-a \(tern\)/);
		match(r1.message.content, /\[hint check-ci\] Verify CI green/);

		// Persist to branch and fire agent_end
		branch.push({ type: "custom_message", ...r1.message });
		await fire("agent_end", { messages: [r1.message] }, ctx);
		strictEqual(listHints(store).length, 0, "one-off hint acked after agent_end");

		// Second prompt unchanged -> undefined
		const r2 = await fire("before_agent_start", {}, ctx);
		strictEqual(r2, undefined);

		// Changed decision -> rules re-injected
		upsertFact(store, "decision", "rule-one", "Always use uv run python 3.12", "teams", "2026-12-10 09:00");
		const r3 = await fire("before_agent_start", {}, ctx);
		ok(r3?.message, "changed decision must re-inject rules");
		ok(r3.message.details.rulesDigest);
		strictEqual(r3.message.details.rulesDigest !== r1.message.details.rulesDigest, true);
		deepStrictEqual(r3.message.details.hints, []);
		match(r3.message.content, /Always use uv run python 3.12/);

		// Unchanged again -> undefined
		strictEqual(await fire("before_agent_start", {}, ctx), undefined);

		// session_compact resets digest -> rules sent again
		await fire("session_compact", {}, ctx);
		const r4 = await fire("before_agent_start", {}, ctx);
		ok(r4?.message, "session_compact must cause rules to be sent again");
		strictEqual(r4.message.details.rulesDigest, r3.message.details.rulesDigest);
	});

	await check("U24: renderContext caps 300 decisions (3200), 50 watches (800), 40 hints (2000) with K of N tail", () => {
		const { store } = freshBot("u24");
		for (let i = 0; i < 300; i++) {
			const pad = String(i).padStart(3, "0");
			const longText = `Decision ${pad} ` + "x".repeat(260) + "\nsecond line ignored";
			upsertFact(store, "decision", `dec-${pad}`, longText, "teams", `2026-12-10 ${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}`);
		}
		// Expired decision and non-decision fact should be ignored
		upsertFact(store, "decision", "expired-dec", "Should not appear", "teams", "2026-12-10 23:59", "2020-01-01");
		upsertFact(store, "info", "info-fact", "Should not appear either", "teams", "2026-12-10 23:59");

		for (let i = 0; i < 25; i++) {
			watchPr(store, "o/r", 100 + i, `owner-with-name-${i}`);
			putAgentWatch(store, { name: `agent-long-name-${i}`, mux: "tern", host: "local", pane: `p-${i}` });
		}
		for (let i = 0; i < 40; i++) {
			const pad = String(i).padStart(2, "0");
			putHint(store, { key: `hint-${pad}`, text: `Reminder ${pad} ` + "y".repeat(80), dueAt: `2026-12-01 00:${pad}` });
		}

		const res = renderContext(store, new Date(2026, 11, 10, 12, 0), undefined);
		ok(res);
		ok(res.rulesText.length <= 3200, `rulesText length ${res.rulesText.length} > 3200`);
		ok(res.watchesText.length <= 800, `watchesText length ${res.watchesText.length} > 800`);
		ok(res.hintsText.length <= 2000, `hintsText length ${res.hintsText.length} > 2000`);

		match(res.rulesText, /… \d+ of 300 decisions shown; inbox facts lists all/);
		ok(!res.rulesText.includes("expired-dec"));
		ok(!res.rulesText.includes("info-fact"));
		ok(!res.rulesText.includes("second line ignored"));
		// Newest updated (dec-299) comes first, and line text is <= 240 chars
		ok(res.rulesText.includes("[dec-299]"));
		const firstDecisionLine = res.rulesText.split("\n").find((l) => l.startsWith("- [dec-299] "));
		ok(firstDecisionLine);
		ok(firstDecisionLine.slice("- [dec-299] ".length).length <= 240);

		ok(res.watchesText.includes("PR o/r#100 → owner-with-name-0"));
		ok(res.hints.length > 0 && res.hints.length < 40, `expected truncated hints count, got ${res.hints.length}`);
		ok(res.hintsText.includes("- [hint hint-00]"));
	});

	await check("U25: unbound, no-UI, or subagent -> undefined and no ack; store throws -> undefined + warning", async () => {
		const { profile, store } = freshBot("u25-gate");
		putHint(store, { key: "h1", text: "Do thing", dueAt: "2020-01-01 00:00" });
		const [due] = dueHints(store, new Date());
		const branch = [{ type: "custom_message", customType: "wayne-bot-context", details: { bot: "u25-gate", hints: [{ id: due.id, dueAt: due.dueAt }] } }];

		// Unbound
		const unbound = makeFakePi(() => undefined);
		strictEqual(await unbound.fire("before_agent_start", {}, { agent: { kind: "main" }, hasUI: true, sessionManager: { getBranch: () => branch } }), undefined);
		strictEqual(listHints(store).length, 1, "unbound must not ack");

		// No UI
		const bound = makeFakePi(() => profile);
		strictEqual(await bound.fire("before_agent_start", {}, { agent: { kind: "main" }, hasUI: false, sessionManager: { getBranch: () => branch } }), undefined);
		await bound.fire("agent_end", {}, { agent: { kind: "main" }, hasUI: false, sessionManager: { getBranch: () => branch } });
		strictEqual(listHints(store).length, 1, "no-UI must not ack");

		// Subagent with UI and binding
		strictEqual(await bound.fire("before_agent_start", {}, { agent: { kind: "sub" }, hasUI: true, sessionManager: { getBranch: () => branch } }), undefined);
		await bound.fire("agent_end", {}, { agent: { kind: "sub" }, hasUI: true, sessionManager: { getBranch: () => branch } });
		strictEqual(listHints(store).length, 1, "subagent must not ack");

		// Store throws -> undefined + console.warn
		const broken = freshBot("u25-broken");
		writeFileSync(join(broken.store.dir, "facts.md"), "## [bogus]\nbad\n");
		const warns = [];
		const origWarn = console.warn;
		console.warn = (...a) => warns.push(a.join(" "));
		try {
			const brokenPi = makeFakePi(() => broken.profile);
			const res = await brokenPi.fire("before_agent_start", {}, { agent: { kind: "main" }, hasUI: true, sessionManager: { getBranch: () => [] } });
			strictEqual(res, undefined);
			ok(warns.some((w) => /^wayne-bot context: u25-broken: /.test(w)), `expected warning, got ${JSON.stringify(warns)}`);
		} finally {
			console.warn = origWarn;
		}
	});

	await check("U25: hint ids in branch acked once; ids missing from branch re-sent next prompt", async () => {
		const { profile, store } = freshBot("u25-branch");
		putHint(store, { key: "persist-me", text: "Still due", dueAt: "2020-01-01 00:00" });

		const branch = [];
		const ctx = {
			agent: { kind: "main" },
			hasUI: true,
			sessionManager: { getBranch: () => branch },
		};
		const { fire } = makeFakePi(() => profile);

		// First prompt injects the hint
		const r1 = await fire("before_agent_start", {}, ctx);
		ok(r1?.message);
		strictEqual(r1.message.details.hints.length, 1);

		// Simulate session dying before message reached branch -> new session starts, branch is still empty
		await fire("session_start", {}, ctx);
		const r2 = await fire("before_agent_start", {}, ctx);
		ok(r2?.message, "hint missing from branch must be re-sent on next session prompt");
		strictEqual(r2.message.details.hints.length, 1);
		deepStrictEqual(r2.message.details.hints, r1.message.details.hints);

		// Now message DOES reach branch; next before_agent_start (without agent_end) acks it once and does not re-send
		branch.push({ type: "custom_message", ...r2.message });
		const r3 = await fire("before_agent_start", {}, ctx);
		strictEqual(r3, undefined);
		strictEqual(listHints(store).length, 0, "hint in branch must be acked");
	});

	await check("U24: facts.md mtime cache skips re-parse on unchanged mtime and refreshes on change", () => {
		const { store } = freshBot("u24-mtime");
		upsertFact(store, "decision", "d1", "First rule", "teams", "2026-12-10 08:00");
		const factsFile = join(store.dir, "facts.md");
		const t1 = new Date(2026, 11, 10, 8, 0, 0);
		utimesSync(factsFile, t1, t1);

		const r1 = renderContext(store, new Date(2026, 11, 10, 9, 0), undefined);
		ok(r1);
		match(r1.rulesText, /First rule/);

		// Update file with a new mtime -> cache invalidates
		upsertFact(store, "decision", "d1", "Updated rule", "teams", "2026-12-10 08:05");
		const t2 = new Date(2026, 11, 10, 8, 5, 0);
		utimesSync(factsFile, t2, t2);
		const r2 = renderContext(store, new Date(2026, 11, 10, 9, 0), r1.rulesDigest);
		ok(r2);
		match(r2.rulesText, /Updated rule/);
	});

	// Decisions sort by updated descending; equal stamps keep source order (the comparator returns 0).
	await check("U24: decisions render newest updated first, and an equal stamp keeps source order", () => {
		const { store } = freshBot("u24-order");
		upsertFact(store, "decision", "newer", "Newer decision", "teams", "2026-12-10 09:00");
		upsertFact(store, "decision", "older", "Older decision", "teams", "2026-12-10 08:00");
		const { store: ascending } = freshBot("u24-order-asc");
		upsertFact(ascending, "decision", "older", "Older decision", "teams", "2026-12-10 08:00");
		upsertFact(ascending, "decision", "newer", "Newer decision", "teams", "2026-12-10 09:00");
		const ascendingFirst = renderContext(ascending, new Date(2026, 11, 10, 12, 0), undefined);
		ok(ascendingFirst);
		deepStrictEqual(
			ascendingFirst.rulesText.split("\n").filter((l) => l.startsWith("- [")).map((l) => l.match(/\[([^\]]+)\]/)[1]),
			["newer", "older"],
			"an older-first source still renders newest first",
		);
		const newestFirst = renderContext(store, new Date(2026, 11, 10, 12, 0), undefined);
		ok(newestFirst);
		const newestLines = newestFirst.rulesText.split("\n").filter((l) => l.startsWith("- ["));
		deepStrictEqual(newestLines.map((l) => l.match(/\[([^\]]+)\]/)[1]), ["newer", "older"]);

		const { store: tied } = freshBot("u24-tie");
		upsertFact(tied, "decision", "alpha", "Alpha first", "teams", "2026-12-10 08:00");
		upsertFact(tied, "decision", "beta", "Beta second", "teams", "2026-12-10 08:00");
		const tiedFirst = renderContext(tied, new Date(2026, 11, 10, 12, 0), undefined);
		ok(tiedFirst);
		deepStrictEqual(
			tiedFirst.rulesText.split("\n").filter((l) => l.startsWith("- [")).map((l) => l.match(/\[([^\]]+)\]/)[1]),
			["alpha", "beta"],
			"equal updated stamps keep facts.md order",
		);

		const { store: reversed } = freshBot("u24-tie-reversed");
		upsertFact(reversed, "decision", "beta", "Beta first", "teams", "2026-12-10 08:00");
		upsertFact(reversed, "decision", "alpha", "Alpha second", "teams", "2026-12-10 08:00");
		const tiedSecond = renderContext(reversed, new Date(2026, 11, 10, 12, 0), undefined);
		ok(tiedSecond);
		deepStrictEqual(
			tiedSecond.rulesText.split("\n").filter((l) => l.startsWith("- [")).map((l) => l.match(/\[([^\]]+)\]/)[1]),
			["beta", "alpha"],
			"the other source order stays too",
		);
	});

	// One hint longer than the 2,000-char cap is clamped and still delivered once.
	await check("U24: one hint longer than 2000 characters is clamped and delivered once", () => {
		const { store } = freshBot("u24-long-hint");
		const text = "y".repeat(2500);
		putHint(store, { key: "long", text, dueAt: "2020-01-01 00:00" });
		const [due] = dueHints(store, new Date(2026, 11, 10, 12, 0));
		const res = renderContext(store, new Date(2026, 11, 10, 12, 0), undefined);
		ok(res);
		ok(res.hintsText.length <= 2000, `hintsText length ${res.hintsText.length} > 2000`);
		ok(res.hintsText.startsWith("Hints:\n- [hint long] "), res.hintsText.slice(0, 40));
		ok(res.hintsText.endsWith("…"), "the clamped hint ends with an ellipsis");
		ok(!res.hintsText.includes(text), "the full hint text must not fit");
		deepStrictEqual(res.hints, [{ id: due.id, dueAt: due.dueAt }]);
		ok(res.content.includes(res.hintsText));
	});

	// Two due hints where the oldest alone exceeds the cap: it is clamped, the count of hints left out is named.
	await check("U24: an oversized first hint among two due hints is clamped and names the 1 of 2 shown", () => {
		const { store } = freshBot("u24-two-hints");
		putHint(store, { key: "long", text: "z".repeat(2500), dueAt: "2020-01-01 00:00" });
		putHint(store, { key: "short", text: "Second reminder", dueAt: "2020-01-02 00:00" });
		const res = renderContext(store, new Date(2026, 11, 10, 12, 0), undefined);
		ok(res);
		ok(res.hintsText.length <= 2000, `hintsText length ${res.hintsText.length} > 2000`);
		ok(res.hintsText.startsWith("Hints:\n- [hint long] "), res.hintsText.slice(0, 40));
		ok(res.hintsText.endsWith("\n… 1 of 2 hints shown"), res.hintsText.slice(-40));
		ok(!res.hintsText.includes("Second reminder"), "the hint left out is not rendered");
		strictEqual(res.hints.length, 1);
		strictEqual(res.hints[0].id, dueHints(store, new Date(2026, 11, 10, 12, 0))[0].id);
	});

	// agent_end ack that fails (the DB is write-locked past the 200 ms budget) warns and never throws out of the hook.
	await check("U25: agent_end with a write-locked state DB warns and fails open", async () => {
		const { profile, store } = freshBot("u25-end-locked");
		putHint(store, { key: "locked-hint", text: "Pending", dueAt: "2020-01-01 00:00" });
		const [due] = dueHints(store, new Date());
		const branch = [{ type: "custom_message", customType: "wayne-bot-context", details: { bot: "u25-end-locked", hints: [{ id: due.id, dueAt: due.dueAt }] } }];
		const { fire } = makeFakePi(() => profile);
		const ctx = { agent: { kind: "main" }, hasUI: true, sessionManager: { getBranch: () => branch } };

		const locker = openSqlite(stateDbPath(store.root));
		const warns = [];
		const origWarn = console.warn;
		console.warn = (...a) => warns.push(a.join(" "));
		try {
			locker.exec("BEGIN IMMEDIATE");
			await fire("agent_end", {}, ctx);
		} finally {
			locker.exec("ROLLBACK");
			locker.close();
			console.warn = origWarn;
		}
		ok(warns.some((w) => /^wayne-bot context: u25-end-locked: .*locked/.test(w)), `expected a lock warning, got ${JSON.stringify(warns)}`);
		strictEqual(listHints(store).length, 1, "the hint stays unacked after a failed ack");
	});

	await check("U23: digest names wb --bot alpha and lists alpha-owned open and unowned waiting cards newest first", () => {
		const { store } = freshBot("alpha");
		const ids = withBoard(store, (db) => {
			const owned = createCard(db, BOTS, "alpha", { title: "Owned open", owner: "alpha", kind: "work" }).result;
			const unowned = createCard(db, BOTS, "alpha", { title: "Unowned waiting", status: "waiting", kind: "decision" }).result;
			createCard(db, BOTS, "alpha", { title: "Beta owned", owner: "beta", status: "open" });
			createCard(db, BOTS, "alpha", { title: "Still working", owner: "alpha", status: "working" });
			createCard(db, BOTS, "alpha", { title: "Already done", owner: "alpha", status: "done" });
			createCard(db, BOTS, "alpha", { title: "Dismissed one", owner: "alpha", status: "dismissed" });
			return { owned: owned.id, unowned: unowned.id };
		});
		const res = renderContext(store, new Date(2026, 11, 10, 12, 0), undefined);
		ok(res);
		strictEqual(res.content.split("\n")[0], "Bot CLI: wb --bot alpha <noun> <verb> (wb --help lists all)");
		match(res.content, /Bot CLI: wb --bot alpha/);
		match(res.cardsText, /^Open Board cards:\n/);
		const cardLines = res.cardsText.split("\n").filter((l) => l.startsWith("- #"));
		deepStrictEqual(cardLines, [
			`- #${ids.unowned} [waiting/decision] Unowned waiting`,
			`- #${ids.owned} [open/work] Owned open`,
		]);
		ok(!res.cardsText.includes("Beta owned"));
		ok(!res.cardsText.includes("Still working"));
		ok(!res.cardsText.includes("Already done"));
		ok(!res.cardsText.includes("Dismissed one"));
		ok(res.content.includes(res.cardsText));
	});

	await check("U24: renderCards caps 40 open cards with 60-char titles at 1200 chars", () => {
		const { store } = freshBot("alpha", DEFAULT_RULES, join(ROOT, "u24-cards-root"));
		withBoard(store, (db) => {
			for (let i = 0; i < 40; i++) {
				const pad = String(i).padStart(2, "0");
				createCard(db, BOTS, "alpha", { title: `Card ${pad} ` + "t".repeat(52), owner: "alpha" });
			}
		});
		const text = renderCards(store);
		ok(text.length <= 1200, `cards section length ${text.length} > 1200`);
		ok(text.startsWith("Open Board cards:\n- #"), text.slice(0, 40));
		match(text, /… \d+ of 40 cards shown; wb board ls lists all$/);
		const kept = Number(text.match(/… (\d+) of 40 cards shown/)[1]);
		strictEqual(text.split("\n").filter((l) => l.startsWith("- #")).length, kept);
		ok(kept > 0 && kept < 40, `expected a partial list, kept ${kept}`);
	});

	await check("U25: an unchanged board injects nothing; a card leaving the list, then a new open card, each re-injects", async () => {
		const { profile, store } = freshBot("alpha");
		const cardId = withBoard(store, (db) => createCard(db, BOTS, "alpha", { title: "Pick me up", owner: "alpha" }).result.id);
		const branch = [];
		const ctx = {
			agent: { kind: "main" },
			hasUI: true,
			sessionManager: { getBranch: () => branch },
		};
		const { fire } = makeFakePi(() => profile);

		const r1 = await fire("before_agent_start", {}, ctx);
		ok(r1?.message, "first prompt must inject the CLI line and the open card");
		match(r1.message.content, /Bot CLI: wb --bot alpha/);
		match(r1.message.content, new RegExp(`- #${cardId} \\[open/work\\] Pick me up`));
		ok(r1.message.details.rulesDigest);

		const r2 = await fire("before_agent_start", {}, ctx);
		strictEqual(r2, undefined, "an unchanged board injects nothing");

		withBoard(store, (db) => updateCard(db, BOTS, "alpha", cardId, { status: "working" }));
		const r3 = await fire("before_agent_start", {}, ctx);
		ok(r3?.message, "a card leaving the open list must re-inject");
		ok(!r3.message.content.includes(`#${cardId}`), "the working card is no longer listed");
		strictEqual(r3.message.details.rulesDigest !== r1.message.details.rulesDigest, true);

		strictEqual(await fire("before_agent_start", {}, ctx), undefined);

		const added = withBoard(store, (db) => createCard(db, BOTS, "alpha", { title: "Fresh open", owner: "alpha" }).result.id);
		const r4 = await fire("before_agent_start", {}, ctx);
		ok(r4?.message, "a new open card must re-inject");
		match(r4.message.content, new RegExp(`- #${added} \\[open/work\\] Fresh open`));
		strictEqual(r4.message.details.rulesDigest !== r3.message.details.rulesDigest, true);
	});

	// A custom message that is not this bot's context, and another bot's context entry, must not ack this store.
	await check("U25: a foreign custom message and another bot's context entry do not ack this bot's hints", async () => {
		const { profile, store } = freshBot("u25-foreign");
		putHint(store, { key: "mine", text: "Still mine", dueAt: "2020-01-01 00:00" });
		const [due] = dueHints(store, new Date());
		const pair = { id: due.id, dueAt: due.dueAt };
		const branch = [
			{ type: "message", role: "user", content: "hello" },
			{ type: "custom_message", customType: "other-tool", details: { bot: "u25-foreign", hints: [pair] } },
			{ type: "custom_message", customType: "wayne-bot-context", details: { bot: "some-other-bot", hints: [pair] } },
		];
		const ctx = { agent: { kind: "main" }, hasUI: true, sessionManager: { getBranch: () => branch } };
		const { fire } = makeFakePi(() => profile);

		const rendered = await fire("before_agent_start", {}, ctx);
		ok(rendered?.message, "this bot's own due hint must still be delivered");
		deepStrictEqual(rendered.message.details.hints, [pair]);
		strictEqual(listHints(store).length, 1, "before_agent_start must not ack a foreign entry");

		await fire("agent_end", {}, ctx);
		strictEqual(listHints(store).length, 1, "agent_end must not ack another bot's context entry");
		strictEqual(listHints(store)[0].doneAt, undefined);
	});
} finally {
	rmSync(ROOT, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
