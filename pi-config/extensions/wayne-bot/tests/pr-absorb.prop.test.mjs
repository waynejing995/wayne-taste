/**
 * U36 (I11): property over random PR snapshot syncs and agent card states on two bots. No `pr:` card is created while
 * an open watch's owner has a working or waiting agent card, and no comment body repeats on one card.
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) node tests/pr-absorb.prop.test.mjs
 */
import { ok, strictEqual } from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-pr-absorb-prop-"));
process.env.HOME = join(tmp, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
delete process.env.WAYNE_BOT_INBOX;

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { agentCardFor, listCards, openBoard, setAgentCardStatus, showCard, updateCard } = await jiti.import("../state/board.ts");
const { agentKey, prKey } = await jiti.import("../state/auto-cards.ts");
const { listPrWatches, putAgentWatch, syncPrSnapshots, watchPr } = await jiti.import("../state/watches.ts");

const REPO = "o/r";
const OWNER = "n";
const BOTS = ["alfred", "trace-dev"];
const PRS = [7, 8];
const RULES = "github:\n  o/r:\n    - action: ignore\n";

const withBoard = (root, fn) => {
	const db = openBoard({ root, busyTimeoutMs: 5000, create: true });
	try {
		return fn(db);
	} finally {
		db.close();
	}
};

/** One fresh pair of bots per run: `alfred` watches PR 7 and 8, `trace-dev` watches PR 7 only, both owned by OWNER. */
function world() {
	const dir = mkdtempSync(join(tmp, "run-"));
	const botsDir = join(dir, "bots");
	process.env.WAYNE_BOTS_DIR = botsDir;
	const stores = new Map();
	for (const slug of BOTS) {
		const inbox = join(dir, slug, "inbox");
		mkdirSync(inbox, { recursive: true });
		makeBot(botsDir, slug, { inbox });
		writeFileSync(join(inbox, "rules.yaml"), RULES);
		stores.set(slug, openStore(inbox, slug, botsDir));
	}
	watchPr(stores.get("alfred"), REPO, 7, OWNER);
	watchPr(stores.get("alfred"), REPO, 8, OWNER);
	watchPr(stores.get("trace-dev"), REPO, 7, OWNER);
	return { dir, root: stores.get("alfred").root, stores };
}

/** A PR owner is live when some open watch of the PR on any bot resolves its agent card to working or waiting. */
function liveOwnerOf(w, pr) {
	return withBoard(w.root, (db) =>
		[...w.stores.values()].some((store) =>
			listPrWatches(store).some((watch) => {
				if (watch.repo !== REPO || watch.number !== pr) return false;
				const card = agentCardFor(db, store.slug, watch.owner);
				return card?.status === "working" || card?.status === "waiting";
			}),
		),
	);
}

const hasPrCard = (w, pr) => withBoard(w.root, (db) => listCards(db, { all: true }).some((c) => c.sourceKey === prKey(REPO, pr)));

/** Every github-prs comment body on every agent card, each card's bodies listed with a count. */
function commentBodiesByCard(w) {
	return withBoard(w.root, (db) =>
		listCards(db, { all: true })
			.filter((c) => c.sourceKey?.startsWith("agent:"))
			.map((c) => showCard(db, c.id).comments.filter((x) => x.author === "github-prs").map((x) => x.body)),
	);
}

function applyAgent(w, op) {
	const store = w.stores.get(op.bot);
	if (op.status === "working") {
		putAgentWatch(store, { name: OWNER, mux: "tern", host: "local", pane: "p1", since: "2026-12-11 09:00:00", goal: "Fix the CI" });
		return;
	}
	withBoard(w.root, (db) => {
		const card = agentCardFor(db, op.bot, OWNER);
		if (!card) return;
		if (op.status === "waiting") updateCard(db, new Set(BOTS), op.bot, card.id, { status: "waiting" });
		else setAgentCardStatus(db, op.bot, card.id, op.status);
	});
}

const SYNC = fc.record({
	t: fc.constant("sync"),
	bot: fc.constantFrom(...BOTS),
	pr: fc.constantFrom(...PRS),
	state: fc.constantFrom("OPEN", "OPEN", "OPEN", "MERGED"),
	ci: fc.constantFrom("SUCCESS", "FAILURE", "PENDING", null),
	verdict: fc.constantFrom("clean", "critical", null),
	head: fc.constantFrom("h1", "h2"),
});
const AGENT = fc.record({
	t: fc.constant("agent"),
	bot: fc.constantFrom(...BOTS),
	status: fc.constantFrom("working", "waiting", "open", "done"),
});
const OP = fc.oneof(SYNC, AGENT);

// Checks the invariants after one op, given the state before it.
function runOps(ops) {
	const w = world();
	try {
		for (const op of ops) {
			const live = op.t === "sync" ? liveOwnerOf(w, op.pr) : false;
			const hadPrCard = op.t === "sync" ? hasPrCard(w, op.pr) : false;
			if (op.t === "sync") {
				syncPrSnapshots(w.stores.get(op.bot), REPO, [{ number: op.pr, prState: op.state, ciState: op.ci, reviewVerdict: op.verdict, headSha: op.head }]);
				if (!hadPrCard && hasPrCard(w, op.pr)) {
					ok(!live, `pr card ${prKey(REPO, op.pr)} created while its owner has a live agent card after ${JSON.stringify(op)}`);
				}
			} else {
				applyAgent(w, op);
			}
			for (const bodies of commentBodiesByCard(w)) {
				strictEqual(new Set(bodies).size, bodies.length, `a comment body repeats on one card after ${JSON.stringify(op)}: ${JSON.stringify(bodies)}`);
			}
		}
	} finally {
		rmSync(w.dir, { recursive: true, force: true });
	}
}

try {
	fc.assert(fc.property(fc.array(OP, { maxLength: 14 }), (ops) => runOps(ops)), { numRuns: 200 });
	console.log("PASS U36: fast-check 200 runs: no pr card while a live owner card exists, no repeated comment body");
} catch (e) {
	console.log(`FAIL U36\n${e instanceof Error ? (e.stack ?? e.message) : e}`);
	process.exitCode = 1;
} finally {
	rmSync(tmp, { recursive: true, force: true });
}
console.log(process.exitCode ? "\n1 failed" : "\nall green");
