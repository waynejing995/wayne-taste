/**
 * U33, U34 (I10, S18/S19, R8): fast-check crash injection — a generated legacy layout imported with a throw at
 * every import step, then reopened, lands on exactly the database and fence a clean import produces (50 runs); and
 * the legacy readers on the `.migrated` bytes equal the DAL reads for a fixture shaped like the live layout
 * (3 bots sharing one inbox dir, one enabled).
 *
 *   env -u WAYNE_BOT_INBOX WAYNE_BOTS_DIR=$(mktemp -d) unshare -rn node tests/state-import.prop.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "./host.mjs";
import { makeBot } from "./helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const wave1 = await jiti.import("../inbox/tests/fixtures/wave1-db.ts");
const { formatTsv, parseYaml } = await jiti.import("../inbox/cli/ledger.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { withRead } = await jiti.import("../state/db.ts");
const { ensureBotImported, tombstoneLine } = await jiti.import("../state/legacy-import.ts");
const { readArchive, readLive, search } = await jiti.import("../state/rows.ts");
const { listThens } = await jiti.import("../state/thens.ts");
const { getCursor } = await jiti.import("../state/cursors.ts");
const { listAgentWatches, listPrWatches, PR_RULES } = await jiti.import("../state/watches.ts");
const { RUN_FIELDS, runStates } = await jiti.import("../state/schedule.ts");

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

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

// The one-time import announces itself on stderr; keep the property output readable.
const stderrLines = [];
const origWrite = process.stderr.write.bind(process.stderr);
process.stderr.write = (chunk, ...rest) => {
	stderrLines.push(String(chunk));
	return origWrite(chunk, ...rest);
};

const nameArb = fc
	.array(fc.constantFrom(..."abcdefgh"), { minLength: 1, maxLength: 5 })
	.map((a) => a.join(""));
const monthArb = fc.integer({ min: 1, max: 12 }).map((m) => `2026-${String(m).padStart(2, "0")}`);
const stampArb = fc.integer({ min: 0, max: 23 }).map((h) => `2026-12-10 ${String(h).padStart(2, "0")}:00`);
const CURSOR_NAMES = ["agents.json", "agent-events.json", "agent-said.json", "github.json", "github-prs.since", "session-push.id"];

const rowSpecArb = fc.record({ key: nameArb, subject: nameArb, note: nameArb, owner: nameArb, month: monthArb, state: fc.constantFrom("open", "done", "claimed") });
const thenArb = fc.record({ when: nameArb, action: nameArb });
const tripleArb = fc.record({ n: fc.integer({ min: 1, max: 99 }), owner: nameArb });
const broadArb = fc.record({ tag: nameArb });
const jobArb = fc.record({
	name: nameArb,
	next_fire: fc.option(stampArb, { nil: undefined }),
	fires: fc.option(fc.integer({ min: 0, max: 99 }), { nil: undefined }),
	streak: fc.option(fc.integer({ min: 0, max: 9 }), { nil: undefined }),
});

const layoutArb = fc.record({
	live: fc.array(rowSpecArb, { maxLength: 3 }),
	archive: fc.array(rowSpecArb, { maxLength: 2 }),
	thens: fc.array(thenArb, { maxLength: 3 }),
	cursors: fc.uniqueArray(fc.constantFrom(...CURSOR_NAMES), { maxLength: 3 }),
	wave1: fc.boolean(),
	agents: fc.uniqueArray(nameArb, { maxLength: 2 }),
	jobs: fc.uniqueArray(jobArb, { maxLength: 2, selector: (j) => j.name }),
	triples: fc.uniqueArray(tripleArb, { maxLength: 2, selector: (t) => t.n }),
	broad: fc.array(broadArb, { maxLength: 2 }),
	comment: fc.boolean(),
});

const tripleRulesOf = (n, owner) =>
	PR_RULES.map((r) => ({ when: { number: n, ...r.when }, action: r.action, tag: r.tag, ...(r.action === "do" ? { owner } : {}) }));

function rulesText(l) {
	const lines = [];
	if (l.comment) lines.push("# operator comment");
	if (l.triples.length || l.broad.length) {
		lines.push("github:", "  o/r:");
		for (const t of l.triples) for (const rule of tripleRulesOf(t.n, t.owner)) lines.push(`    - ${JSON.stringify(rule)}`);
		for (const b of l.broad) lines.push(`    - ${JSON.stringify({ when: { event: "push" }, action: "log", tag: b.tag })}`);
	}
	if (l.agents.length) {
		lines.push("agent_watch:");
		for (const [i, name] of l.agents.entries()) lines.push(`  - name: ${name}`, "    mux: tern", `    pane: '${i + 1}'`, `    generation: g${i}`);
	}
	if (l.jobs.length) {
		lines.push("schedule:");
		for (const j of l.jobs) {
			lines.push(`  - name: ${j.name}`, "    enabled: true", "    every: 5", "    action:", "      kind: shell", "      argv: ['true']");
			if (j.next_fire !== undefined) lines.push(`    next_fire: '${j.next_fire}'`);
			if (j.fires !== undefined) lines.push(`    fires: ${j.fires}`);
			if (j.streak !== undefined) lines.push(`    streak: ${j.streak}`);
		}
	}
	lines.push("");
	return lines.join("\n");
}

const CURSOR_CONTENTS = {
	"agents.json": JSON.stringify({ watches: { w: { phase: "idle", at: 1 } } }),
	"agent-events.json": JSON.stringify({ hosts: { local: { offset: 3 } } }),
	"agent-said.json": JSON.stringify({ w: { said: "abcdef0123456789" } }),
	"github.json": JSON.stringify({ version: 1, prs: { "o/r": "2026-12-08T10:00:00Z" }, events: { "o/r": "ts:1" } }),
	"github-prs.since": "2026-12-08T00:00:00Z\n",
	"session-push.id": "17\n",
};

/**
 * Build one copy of `layout` for bot `alfred` under a fresh root. The Wave 1 build stamps the current second into
 * its inbox.sqlite, so later copies take `frozen` (the first copy's inbox files) to start from the same bytes.
 */
function buildLayout(runDir, layout, frozen) {
	const root = join(runDir, "bots");
	const bot = makeBot(root, "alfred");
	mkdirSync(join(bot.inbox, "cursors"), { recursive: true });
	const dir = bot.inbox;
	if (frozen) {
		for (const [rel, bytes] of frozen) writeFileSync(join(dir, rel), bytes);
		return { root, dir, store: openStore(dir, "alfred", root) };
	}
	// Ids follow position (live first, then archive): fast-check may hand the same spec object twice, so never mutate it.
	const mk = (spec, archived, id) => ({
		id: String(id),
		key: spec.key,
		subject: spec.subject,
		first_seen: `${spec.month}-15 10:00`,
		source: "test",
		tag: "test",
		action: archived ? "log" : "notify",
		state: archived ? "done" : spec.state,
		owner: spec.owner,
		note: spec.note,
		link: "",
	});
	writeFileSync(join(dir, "ledger.tsv"), formatTsv(layout.live.map((s, i) => mk(s, false, i + 1))));
	writeFileSync(join(dir, "archive.tsv"), formatTsv(layout.archive.map((s, i) => mk(s, true, layout.live.length + i + 1))));
	if (layout.thens.length)
		writeFileSync(
			join(dir, "thens.json"),
			`${JSON.stringify(
				layout.thens.map((t, i) => ({ row: String(i + 1), n: 1, when: t.when, action: t.action, added: "2026-12-09 09:00", extra: `x${i}` })),
			)}\n`,
		);
	for (const name of layout.cursors) writeFileSync(join(dir, "cursors", name), CURSOR_CONTENTS[name]);
	writeFileSync(join(dir, "rules.yaml"), rulesText(layout));
	const store = openStore(dir, "alfred", root);
	// The Wave 1 shape: the previous build turns the TSVs into a live WAL inbox.sqlite with Wave 1 tombstones.
	if (layout.wave1) wave1.readLive(store);
	return { root, dir, store };
}

/** Every file under `dir`, relative path to bytes, for `buildLayout`'s `frozen`. */
function snapshot(dir) {
	return readdirSync(dir, { recursive: true })
		.map(String)
		.filter((rel) => statSync(join(dir, rel)).isFile())
		.map((rel) => [rel, readFileSync(join(dir, rel))]);
}

const NON_RULES_SOURCES = [
	"inbox.sqlite",
	"archive.tsv",
	"ledger.tsv",
	"thens.json",
	...CURSOR_NAMES.map((n) => `cursors/${n}`),
];

/** The whole observable result of the import: database contents, fence state and rules.yaml bytes. */
function dump(root, dir) {
	const read = (sql, ...params) => withRead(root, [], (db) => db.prepare(sql).all(...params));
	return {
		rows: read("SELECT seq, id, key, subject, first_seen, source, tag, action, state, owner, note, link, archived, archive_seq FROM inbox_rows WHERE bot_slug = ? ORDER BY seq", "alfred"),
		thens: read("SELECT row_id, n, body FROM thens WHERE bot_slug = ? ORDER BY rowid", "alfred"),
		cursors: read("SELECT name, value FROM cursors WHERE bot_slug = ? ORDER BY name", "alfred"),
		agents: read("SELECT name, ord, body FROM agent_watches WHERE bot_slug = ? ORDER BY ord", "alfred"),
		prs: read("SELECT repo, number, owner, note, closed_at, close_reason FROM pr_watches WHERE bot_slug = ? ORDER BY repo, number", "alfred"),
		schedule: read("SELECT job, body FROM schedule_state WHERE bot_slug = ? ORDER BY job", "alfred"),
		imports: read("SELECT kind, record, fenced_at IS NOT NULL AS fenced FROM bot_imports WHERE bot_slug = ? ORDER BY kind", "alfred").map((r) => ({
			kind: r.kind,
			fenced: r.fenced,
			record: { ...JSON.parse(String(r.record)), at: undefined },
		})),
		files: Object.fromEntries(
			NON_RULES_SOURCES.map((rel) => {
				const file = join(dir, rel);
				const present = existsSync(file);
				const tomb = present ? readFileSync(file, "utf8").split("\n", 1)[0]?.startsWith("# moved to ") ?? false : false;
				const migrated = existsSync(`${file}.migrated`) ? sha256(readFileSync(`${file}.migrated`)) : null;
			return [rel, present ? { present: true, tombstone: tomb, migrated } : { present: false, tombstone: false, migrated }];
			}),
		),
		rules: existsSync(join(dir, "rules.yaml")) ? readFileSync(join(dir, "rules.yaml"), "utf8") : null,
		rulesMigrated: existsSync(join(dir, "rules.yaml.migrated")) ? sha256(readFileSync(join(dir, "rules.yaml.migrated"))) : null,
	};
}

await check("U33: a crash at every import step, then a reopen, lands on the clean import's database and fence (50 runs)", async () => {
	await fc.assert(
		fc.asyncProperty(layoutArb, async (layout) => {
			const cleanDir = mkdtempSync(join(tmpdir(), "state-import-clean-"));
			let steps;
			let clean;
			let frozen;
			try {
				const { root, dir, store } = buildLayout(cleanDir, layout);
				frozen = snapshot(dir);
				steps = [];
				ensureBotImported(store, {
					onStep: (step, file) => {
						steps.push([step, file]);
					},
				});
				clean = dump(root, dir);
				deepStrictEqual(
					clean.imports.map((i) => i.kind),
					["agents", "cursors", "prs", "rows", "schedule", "thens"],
					"the clean import did not record every kind",
				);
				ok(clean.imports.every((i) => i.fenced), "the clean import left a kind unfenced");
			} finally {
				rmSync(cleanDir, { recursive: true, force: true });
			}
			ok(steps.length >= 12, `only ${steps.length} import steps were observable`);
			for (let k = 0; k < steps.length; k++) {
				const crashDir = mkdtempSync(join(tmpdir(), "state-import-crash-"));
				try {
					const { root, dir, store } = buildLayout(crashDir, layout, frozen);
					let seen = 0;
					const crash = `crash-${k}`;
					throws(
						() =>
							ensureBotImported(store, {
									onStep: () => {
										if (seen++ === k) throw new Error(crash);
									},
								}),
							(error) => error instanceof Error && error.message === crash,
							`step ${k} (${steps[k]}) never ran`,
						);
					// The reopen finishes the fence without importing again and must match the clean run byte for byte.
					ensureBotImported(store);
					deepStrictEqual(dump(root, dir), clean, `reopen after a crash at step ${k} (${steps[k]}) differs from the clean import`);
				} finally {
					rmSync(crashDir, { recursive: true, force: true });
			}
			}
		}),
		{ numRuns: 50 },
	);
});

await check("U34: legacy readers on the .migrated bytes equal the DAL reads (3 bots, shared dir, live shape)", async () => {
	const runDir = mkdtempSync(join(tmpdir(), "state-import-diff-"));
	try {
		const root = join(runDir, "bots");
		const shared = join(runDir, "inbox-shared");
		// The live shape: the enabled bot plus two disabled profiles naming the same inbox dir.
		makeBot(root, "wayne", { inbox: shared });
		makeBot(root, "wayne-old", { inbox: shared, enabled: false });
		makeBot(root, "trace", { inbox: shared, enabled: false });
		mkdirSync(join(shared, "cursors"), { recursive: true });

		const liveRows = [1, 2].map((i) => ({
			id: String(i),
			key: `k${i}`,
			subject: `Live ${i}`,
			first_seen: "2026-12-08 10:00",
			source: "test",
			tag: "test",
			action: "notify",
			state: "open",
			owner: "wayne",
			note: "",
			link: "",
		}));
		const archiveRows = [{
			id: "3",
			key: "k3",
			subject: "Done 3",
			first_seen: "2026-12-07 10:00",
			source: "test",
			tag: "test",
			action: "log",
			state: "done",
			owner: "wayne",
			note: "closed",
			link: "",
		}];
		writeFileSync(join(shared, "ledger.tsv"), formatTsv(liveRows));
		writeFileSync(join(shared, "archive.tsv"), formatTsv(archiveRows));
		const legacyThens = [
			{ row: "1", n: 1, when: "at:2026-12-10 10:00", action: "check", added: "2026-12-09 09:00", extra: "keep" },
			{ row: "2", n: 1, when: "pr-merged:o/r#5", action: "verify", added: "2026-12-09 09:00" },
		];
		writeFileSync(join(shared, "thens.json"), `${JSON.stringify(legacyThens, null, 1)}\n`);
		for (const [name, content] of Object.entries(CURSOR_CONTENTS)) writeFileSync(join(shared, "cursors", name), content);
		writeFileSync(
			join(shared, "rules.yaml"),
			[
				"# operator comment",
				"github:",
				"  o/r:",
				...tripleRulesOf(5, "s5").map((r) => `    - ${JSON.stringify(r)}`),
				`    - ${JSON.stringify({ when: { event: "push" }, action: "log", tag: "pushed" })}`,
				"agent_watch:",
				"  - name: a1",
				"    mux: tern",
				"    pane: '1'",
				"  - name: a2",
				"    mux: tern",
				"    pane: '2'",
				"schedule:",
				"  - name: tick",
				"    enabled: true",
				"    every: 5",
				"    action:",
				"      kind: shell",
				"      argv: ['true']",
				"    next_fire: '2026-12-10 12:00'",
				"    fires: 3",
				"    streak: 2",
				"",
			].join("\n"),
		);
		const owner = openStore(shared, "wayne", root);
		wave1.readLive(owner); // the previous build turns the TSVs into a live WAL inbox.sqlite

		// The one-time import runs on the owner's first bot-scoped access.
		deepStrictEqual(readLive(owner).map((r) => r.id), ["1", "2"]);
		for (const rel of NON_RULES_SOURCES) {
			const file = join(shared, rel);
			if (!existsSync(file)) continue;
			ok(readFileSync(file, "utf8").split("\n", 1)[0]?.startsWith("# moved to "), `${rel} was not fenced`);
		}

		// The .migrated bytes under their original names, in a scratch dir: the legacy readers see the pre-import inbox.
		const scratch = join(runDir, "legacy-copy");
		mkdirSync(join(scratch, "cursors"), { recursive: true });
		// A fenced source's path holds a tombstone now; its pre-import bytes are the `.migrated` link beside it.
		for (const rel of NON_RULES_SOURCES) {
			const migrated = join(shared, `${rel}.migrated`);
			const from = existsSync(migrated) ? migrated : join(shared, rel);
			if (existsSync(from)) writeFileSync(join(scratch, rel), readFileSync(from));
		}
		const legacy = openStore(scratch, "wayne", root);

		// Rows: the Wave 1 reader on the .migrated inbox.sqlite equals the DAL reads.
		deepStrictEqual(wave1.readLive(legacy), readLive(owner));
		deepStrictEqual(wave1.readArchive(legacy), readArchive(owner));
		const q = { terms: ["live"], month: undefined, state: "all", limit: 0 };
		deepStrictEqual(wave1.search(legacy, q).rows.map((r) => [r.id, r.archived]), search(owner, q).rows.map((r) => [r.id, r.archived]));

		// thens.json: the raw JSON of the .migrated bytes equals the DAL list.
		deepStrictEqual(JSON.parse(readFileSync(join(scratch, "thens.json"), "utf8")), listThens(owner));

		// cursors: each .migrated file's parsed value equals the DAL cursor (github exactly as the validator normalizes it).
		const cursorOf = (rel) => JSON.parse(readFileSync(join(scratch, rel), "utf8"));
		deepStrictEqual(getCursor(owner, "observed"), cursorOf("cursors/agents.json"));
		deepStrictEqual(getCursor(owner, "agent-events"), cursorOf("cursors/agent-events.json"));
		deepStrictEqual(getCursor(owner, "agent-said"), cursorOf("cursors/agent-said.json"));
		deepStrictEqual(getCursor(owner, "github"), cursorOf("cursors/github.json"));
		strictEqual(getCursor(owner, "github-prs-seed"), "2026-12-08T00:00:00Z");
		strictEqual(getCursor(owner, "session-push"), 17);

		// rules.yaml.migrated: agent_watch, schedule run fields and PR triples equal the DAL reads.
		const rules = parseYaml(readFileSync(join(shared, "rules.yaml.migrated"), "utf8"));
		deepStrictEqual(listAgentWatches(owner), rules.agent_watch);
		const states = runStates(owner);
		deepStrictEqual([...states.keys()], ["tick"], "runStates keys");
		const want = {};
		for (const field of RUN_FIELDS) if (rules.schedule[0][field] !== undefined) want[field] = rules.schedule[0][field];
		deepStrictEqual(states.get("tick"), want);
		deepStrictEqual(
			listPrWatches(owner).map((w) => [w.repo, w.number, w.owner, w.note]),
			[["o/r", 5, "s5", ""]],
			"the lifted triple is the open PR watch",
		);
		ok(readFileSync(join(shared, "rules.yaml"), "utf8").includes("# operator comment"), "the rewrite dropped the operator comment");
	} finally {
		rmSync(runDir, { recursive: true, force: true });
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} check(s) failed`);
process.exit(failed === 0 ? 0 : 1);
