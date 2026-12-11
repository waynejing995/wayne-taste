/**
 * U22-U27, U37, U41 (I4): watched PR cards. `syncPrSnapshots` opens, refreshes, reopens and closes `pr:<repo>#<n>` by
 * the PR rule; a merge closes; `inbox done` on a PR row and `unwatchPr` do not; a dry-run poll writes no card.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) WAYNE_BOT_PEERS_DIR=$(mktemp -d) node tests/board-auto-pr.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-auto-pr-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { AUTO } = await jiti.import("../inbox/cli/github/auto-review.ts");
const { pollGithub } = await jiti.import("../inbox/cli/github/poll.ts");
const { addEvent, doneRows, recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { openBoard, listCards, updateCard } = await jiti.import("../state/board.ts");
const { prKey, reconcileAutoCards } = await jiti.import("../state/auto-cards.ts");
const { listPrWatches, syncPrSnapshots, unwatchPr, watchPr } = await jiti.import("../state/watches.ts");

const REPO = "o/r";
const OWNER = "smoke-session";
const RULES = "github:\n  o/r:\n    - action: ignore\n";

let failed = 0;
async function check(label, fn) {
	const dir = mkdtempSync(join(tmp, "case-"));
	const botsDir = join(dir, "bots");
	const inboxDir = join(dir, "inbox");
	mkdirSync(inboxDir, { recursive: true });
	process.env.WAYNE_BOTS_DIR = botsDir;
	makeBot(botsDir, "alfred", { inbox: inboxDir });
	writeFileSync(join(inboxDir, "rules.yaml"), RULES);
	const store = openStore(inboxDir, "alfred", botsDir);
	try {
		await fn(store, dir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e instanceof Error ? (e.stack ?? e.message) : e}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Every card of the store's board, done and dismissed included; `undefined` when no board file exists yet. */
const cardsOf = (store) => {
	const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: false });
	if (!db) return [];
	try {
		return listCards(db, { all: true });
	} finally {
		db.close();
	}
};
const prCard = (store, n) => cardsOf(store).find((c) => c.sourceKey === prKey(REPO, n));
const prStatus = (store, n) => prCard(store, n)?.status ?? null;

const snap = (number, o = {}) => ({ number, prState: "OPEN", ciState: "SUCCESS", reviewVerdict: "clean", headSha: "h1", ...o });
/** Incoming blocker set ⊆ stored set on the same head — the dismissed-card stay rule [D22]. */
const prSubsetCovered = (incomingKey, storedKey) => {
	if (!storedKey) return false;
	const at = incomingKey.lastIndexOf("@");
	const storedAt = storedKey.lastIndexOf("@");
	if (storedAt < 0 || storedKey.slice(storedAt + 1) !== incomingKey.slice(at + 1)) return false;
	const stored = new Set(storedKey.slice(0, storedAt).split("+").filter(Boolean));
	return incomingKey.slice(0, at).split("+").filter(Boolean).every((b) => stored.has(b));
};
const sync = (store, snaps) => syncPrSnapshots(store, REPO, snaps);

const okJson = (data) => ({ code: 0, stdout: JSON.stringify(data), stderr: "" });

try {
	await check("U22: critical review opens one review card with pr_ref; a repeated sync keeps the one card", async (store) => {
		watchPr(store, REPO, 42, OWNER);
		sync(store, [snap(42, { reviewVerdict: "critical" })]);

		const [card] = cardsOf(store);
		strictEqual(cardsOf(store).length, 1);
		strictEqual(card.sourceKey, "pr:o/r#42");
		strictEqual(card.kind, "review");
		strictEqual(card.status, "open");
		strictEqual(card.prRef, "o/r#42");
		strictEqual(card.agentName, OWNER);
		strictEqual(card.owner, "alfred");
		strictEqual(card.title, "o/r#42: critical review");
		ok(card.summary.includes("critical") && card.summary.includes("SUCCESS"), card.summary);

		sync(store, [snap(42, { reviewVerdict: "critical" })]);
		const after = cardsOf(store);
		strictEqual(after.length, 1, "no duplicate card row");
		strictEqual(after[0].id, card.id);
		strictEqual(after[0].status, "open");
	});

	await check("U23: critical, then inbox done on the pr-review row, leaves the PR card open", async (store) => {
		watchPr(store, REPO, 43, OWNER);
		sync(store, [snap(43, { reviewVerdict: "critical" })]);
		strictEqual(prStatus(store, 43), "open");

		const out = recordDirect(store, "pr-review", "do", `${REPO}#43:review-1`, "review", "github", "", "", "alfred");
		const id = out.split(" ")[1];
		doneRows(store, [id]);

		strictEqual(prStatus(store, 43), "open", "acking the row must not close the PR card");
		strictEqual(prCard(store, 43).kind, "review");
	});

	await check("U24: critical with CI SUCCESS stays open until the verdict is clean; MERGED and CLOSED close it", async (store) => {
		watchPr(store, REPO, 44, OWNER);
		sync(store, [snap(44, { reviewVerdict: "critical", ciState: "SUCCESS" })]);
		strictEqual(prStatus(store, 44), "open");
		sync(store, [snap(44, { reviewVerdict: "critical", ciState: "SUCCESS" })]);
		strictEqual(prStatus(store, 44), "open", "a repeated critical sync with green CI stays open");

		sync(store, [snap(44, { reviewVerdict: "clean", ciState: "SUCCESS" })]);
		strictEqual(prStatus(store, 44), "done");
	});

	await check("U24b: critical with CI SUCCESS, then MERGED closes; a later CLOSED keeps it done", async (store) => {
		watchPr(store, REPO, 45, OWNER);
		sync(store, [snap(45, { reviewVerdict: "critical", ciState: "SUCCESS" })]);
		strictEqual(prStatus(store, 45), "open");

		sync(store, [snap(45, { prState: "MERGED", reviewVerdict: "critical", ciState: "SUCCESS" })]);
		strictEqual(prStatus(store, 45), "done");

		sync(store, [snap(45, { prState: "CLOSED", reviewVerdict: "critical", ciState: "SUCCESS" })]);
		strictEqual(prStatus(store, 45), "done");
	});

	await check("U25: FAILURE alone opens an alert card; MERGED and CLOSED close it; closePrWatch via a merged event closes it; unwatchPr leaves it", async (store) => {
		watchPr(store, REPO, 46, OWNER);
		sync(store, [snap(46, { ciState: "FAILURE", reviewVerdict: "clean" })]);
		strictEqual(prCard(store, 46).kind, "alert");
		strictEqual(prCard(store, 46).status, "open");
		sync(store, [snap(46, { prState: "MERGED", ciState: "FAILURE" })]);
		strictEqual(prStatus(store, 46), "done");

		watchPr(store, REPO, 47, OWNER);
		sync(store, [snap(47, { ciState: "FAILURE" })]);
		sync(store, [snap(47, { prState: "CLOSED", ciState: "FAILURE" })]);
		strictEqual(prStatus(store, 47), "done");

		// A merged event through the ledger closes the watch and, inside the same transaction, the card.
		watchPr(store, REPO, 48, OWNER);
		sync(store, [snap(48, { ciState: "FAILURE" })]);
		strictEqual(prStatus(store, 48), "open");
		addEvent(store, { source: "github", place: REPO, key: "github:o/r#48:merged", subject: "r#48", fields: ["event=merged", "number=48"] });
		strictEqual(prStatus(store, 48), "done");
		strictEqual(listPrWatches(store).some((w) => w.number === 48), false, "the merge closed the watch");

		// unwatchPr closes the watch, and the sole watcher unwatching closes the pr card [D17].
		watchPr(store, REPO, 49, OWNER);
		sync(store, [snap(49, { reviewVerdict: "critical" })]);
		unwatchPr(store, REPO, 49);
		strictEqual(prStatus(store, 49), "done", "the sole watcher unwatching closes the pr card");
	});

	await check("U37: same head, FAILURE → SUCCESS → FAILURE reopens; identical repeated polls change nothing", async (store) => {
		watchPr(store, REPO, 50, OWNER);
		sync(store, [snap(50, { ciState: "FAILURE", headSha: "h1" })]);
		const opened = prCard(store, 50);
		strictEqual(opened.status, "open");

		sync(store, [snap(50, { ciState: "FAILURE", headSha: "h1" })]);
		deepStrictEqual(prCard(store, 50), opened, "a repeated identical FAILURE poll changes nothing");

		sync(store, [snap(50, { ciState: "SUCCESS", headSha: "h1" })]);
		const cleared = prCard(store, 50);
		strictEqual(cleared.status, "done");
		sync(store, [snap(50, { ciState: "SUCCESS", headSha: "h1" })]);
		deepStrictEqual(prCard(store, 50), cleared, "a repeated identical clear poll changes nothing");

		sync(store, [snap(50, { ciState: "FAILURE", headSha: "h1" })]);
		const reopened = prCard(store, 50);
		strictEqual(reopened.id, opened.id, "same card row reopened");
		strictEqual(reopened.status, "open", "the same head failing again is a new blocker episode");
	});

	await check("U27: github poll --dry-run with a failing watched PR writes zero cards and no snapshot; a real poll writes one", async (store, dir) => {
		watchPr(store, REPO, 60, OWNER);
		const allPayload = [
			{
				number: 60,
				title: "Watched PR",
				url: "https://github.com/o/r/pull/60",
				state: "OPEN",
				mergedAt: null,
				reviews: [],
				comments: [
					{ id: "IC_1", url: "https://github.com/o/r/pull/60#issuecomment-1", createdAt: "2026-12-08T10:20:00Z", body: `${AUTO}\n### CRITICAL\n1. Bug here` },
				],
				statusCheckRollup: [{ __typename: "CheckRun", name: "lint", status: "COMPLETED", conclusion: "FAILURE" }],
			},
		];
		const openPayload = [{ number: 60, title: "Watched PR", url: "https://github.com/o/r/pull/60", mergeable: "MERGEABLE", headRefOid: "sha60" }];
		const exec = async (args) => (args.includes("all") ? okJson(allPayload) : args.includes("open") ? okJson(openPayload) : okJson([]));
		const now = () => new Date("2026-12-08T12:00:00Z");

		await pollGithub(store, { dryRun: true, exec, now });
		strictEqual(cardsOf(store).length, 0, "dry run writes no card");

		await pollGithub(store, { exec, now });
		strictEqual(prStatus(store, 60), "open", "a real poll writes the card, so the dry run's zero is not vacuous");
	});

	await check("U41: two bots watch one PR; the other bot's sparse sync or a reconcile never closes the richer row's card", async (store, dir) => {
		const botsDir = join(dir, "bots");
		const inboxB = join(dir, "inbox-b");
		mkdirSync(inboxB, { recursive: true });
		writeFileSync(join(inboxB, "rules.yaml"), RULES);
		makeBot(botsDir, "trace-dev", { inbox: inboxB });
		const storeB = openStore(inboxB, "trace-dev", botsDir);
		// Second-resolution synced_at ties resolve by row order, so each sync names its time.
		const at = (h) => new Date(`2026-01-01T${String(h).padStart(2, "0")}:00:00Z`);
		const syncAt = (s, snaps, h) => syncPrSnapshots(s, REPO, snaps, at(h));

		watchPr(store, REPO, 42, OWNER);
		watchPr(storeB, REPO, 42, OWNER);
		syncAt(store, [snap(42, { reviewVerdict: "critical", ciState: "SUCCESS" })], 10);
		strictEqual(prStatus(store, 42), "open");
		strictEqual(prCard(store, 42).owner, "alfred");

		syncAt(storeB, [snap(42, { prState: "OPEN", ciState: null, reviewVerdict: null, headSha: null })], 11);
		strictEqual(prStatus(storeB, 42), "open", "the other bot's sparse sync must not close the card");
		strictEqual(prCard(storeB, 42).owner, "alfred");

		const lines = reconcileAutoCards(store.root, { dryRun: false });
		ok(!lines.some((l) => l.includes(`close ${prKey(REPO, 42)}`)), lines.join("\n"));
		strictEqual(prStatus(store, 42), "open", "reconcile must not close the card");
		strictEqual(prCard(store, 42).owner, "alfred");

		syncAt(storeB, [snap(42, { reviewVerdict: "clean" })], 12);
		strictEqual(prStatus(store, 42), "done", "a full clean snapshot from either bot closes it");
	});

	await check("F3: critical+PENDING dismissed stays dismissed when CI turns SUCCESS on the same head", async (store) => {
		const dismiss = () => {
			const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
			try {
				const card = listCards(db, { all: true }).find((c) => c.sourceKey === prKey(REPO, 70));
				updateCard(db, new Set(["alfred"]), "alfred", card.id, { status: "dismissed" });
			} finally {
				db.close();
			}
		};

		watchPr(store, REPO, 70, OWNER);
		sync(store, [snap(70, { reviewVerdict: "critical", ciState: "PENDING", headSha: "h1" })]);
		strictEqual(prStatus(store, 70), "open");
		dismiss();
		strictEqual(prStatus(store, 70), "dismissed");

		// CI finishing green is benign progress in the same blocker episode: the event key does not change, so the dismissed card stays dismissed.
		sync(store, [snap(70, { reviewVerdict: "critical", ciState: "SUCCESS", headSha: "h1" })]);
		strictEqual(prStatus(store, 70), "dismissed", "same-head CI progress must not reopen a dismissed card");

		// A new head is a new episode and reopens.
		sync(store, [snap(70, { reviewVerdict: "critical", ciState: "SUCCESS", headSha: "h2" })]);
		strictEqual(prStatus(store, 70), "open", "a new head reopens");

		// A newly added blocker on the same head is a new episode too and reopens.
		dismiss();
		strictEqual(prStatus(store, 70), "dismissed");
		sync(store, [snap(70, { reviewVerdict: "critical", ciState: "FAILURE", headSha: "h2" })]);
		strictEqual(prStatus(store, 70), "open", "a newly added blocker reopens");
	});

	await check("F3b: critical+FAILURE dismissed stays dismissed when CI turns SUCCESS on the same head", async (store) => {
		const dismiss = () => {
			const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
			try {
				const card = listCards(db, { all: true }).find((c) => c.sourceKey === prKey(REPO, 71));
				updateCard(db, new Set(["alfred"]), "alfred", card.id, { status: "dismissed" });
			} finally {
				db.close();
			}
		};

		watchPr(store, REPO, 71, OWNER);
		sync(store, [snap(71, { reviewVerdict: "critical", ciState: "FAILURE", headSha: "h1" })]);
		strictEqual(prStatus(store, 71), "open");
		strictEqual(prCard(store, 71).sourceEventKey, "critical+failing@h1");
		dismiss();
		strictEqual(prStatus(store, 71), "dismissed");

		// CI clearing is a subset of the dismissed blocker set on the same head: stay dismissed, key unchanged.
		sync(store, [snap(71, { reviewVerdict: "critical", ciState: "SUCCESS", headSha: "h1" })]);
		strictEqual(prStatus(store, 71), "dismissed", "CI clearing on the same head must not reopen a dismissed card");
		strictEqual(prCard(store, 71).sourceEventKey, "critical+failing@h1");

		// Review clearing while CI still fails is the other subset: stay dismissed, key unchanged.
		sync(store, [snap(71, { reviewVerdict: "clean", ciState: "FAILURE", headSha: "h1" })]);
		strictEqual(prStatus(store, 71), "dismissed", "review clearing while CI fails must not reopen a dismissed card");
		strictEqual(prCard(store, 71).sourceEventKey, "critical+failing@h1");

		// The same blockers on a new head are a new episode and reopen.
		sync(store, [snap(71, { reviewVerdict: "critical", ciState: "FAILURE", headSha: "h2" })]);
		strictEqual(prStatus(store, 71), "open", "the same blockers on a new head reopen");

		// A stored critical key dismissed, then both blockers on that head, is a new episode and reopens.
		dismiss();
		strictEqual(prStatus(store, 71), "dismissed");
		strictEqual(prCard(store, 71).sourceEventKey, "critical+failing@h2");
		const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
		try {
			const card = listCards(db, { all: true }).find((c) => c.sourceKey === prKey(REPO, 71));
			db.prepare("UPDATE board_cards SET source_event_key = ? WHERE id = ?").run("critical@h1", card.id);
		} finally {
			db.close();
		}
		strictEqual(prCard(store, 71).sourceEventKey, "critical@h1");
		sync(store, [snap(71, { reviewVerdict: "critical", ciState: "FAILURE", headSha: "h1" })]);
		strictEqual(prStatus(store, 71), "open", "a blocker not in the stored set reopens");
	});

	await check("U26: fast-check snapshot sequences with row dones keep the card live exactly when open and blocked, unless dismissed in the episode", async (store) => {
		const SNAP = fc.record({
			prState: fc.constantFrom("OPEN", "OPEN", "OPEN", "MERGED", "CLOSED"),
			ci: fc.constantFrom("SUCCESS", "FAILURE", "PENDING", null),
			verdict: fc.constantFrom("clean", "critical", null),
			head: fc.constantFrom("h1", "h2"),
		});
		const OP = fc.oneof(
			fc.record({ t: fc.constant("sync"), snap: SNAP }),
			fc.constant({ t: "dismiss" }),
			fc.constant({ t: "rowDone" }),
		);

		let next = 100;
		let rowSeq = 0;
		fc.assert(
			fc.property(fc.array(OP, { maxLength: 12 }), (ops) => {
				const n = ++next;
				watchPr(store, REPO, n, OWNER);
				// The model of one PR card: status null (no card), open, done or dismissed, with the stored event key.
				let model = { status: null, key: null };
				let terminal = null;
				for (const op of ops) {
					if (op.t === "sync") {
						let state = op.snap.prState;
						if (terminal) state = terminal;
						else if (state !== "OPEN") terminal = state;
						// The episode key is the active blocker set plus the head [D22]; clear is the same shape without blockers.
						const blockers = [op.snap.verdict === "critical" ? "critical" : null, op.snap.ci === "FAILURE" ? "failing" : null].filter(Boolean).join("+");
						const blockKey = `${blockers}@${op.snap.head}`;
						const clearKey = `clear@${op.snap.head}`;
						const blocked = op.snap.verdict === "critical" || op.snap.ci === "FAILURE";
						sync(store, [snap(n, { prState: state, ciState: op.snap.ci, reviewVerdict: op.snap.verdict, headSha: op.snap.head })]);
						if (state !== "OPEN") {
							if (model.status === "open") model = { status: "done", key: model.key };
						} else if (blocked) {
							if (model.status === null) model = { status: "open", key: blockKey };
							else if (model.status === "open") model.key = blockKey;
							else if (model.status === "done" && model.key !== blockKey) model = { status: "open", key: blockKey };
							else if (model.status === "dismissed" && !prSubsetCovered(blockKey, model.key)) model = { status: "open", key: blockKey };
						} else if (model.status === "open") {
							model = { status: "done", key: clearKey };
						} else if (model.status === "done" && model.key !== clearKey) {
							// A clear records its key only on a done card (the same blocker on the same head reopens [D17]);
							// a dismissed card keeps its episode key, so what was dismissed never reads as new [D22].
							model.key = clearKey;
						}
					} else if (op.t === "dismiss") {
						if (model.status === "open") {
							const db = openBoard({ root: store.root, busyTimeoutMs: 5000, create: true });
							try {
								const card = listCards(db, { all: true }).find((c) => c.sourceKey === prKey(REPO, n));
								updateCard(db, new Set(["alfred"]), "alfred", card.id, { status: "dismissed" });
							} finally {
								db.close();
							}
							model = { status: "dismissed", key: model.key };
						}
					} else {
						const out = recordDirect(store, "pr-review", "do", `${REPO}#${n}:row-${rowSeq++}`, "review", "github", "", "", "alfred");
						doneRows(store, [out.split(" ")[1]]);
					}
					strictEqual(prStatus(store, n), model.status, `after ${JSON.stringify(op)}`);
				}
			}),
			{ numRuns: 60 },
		);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
