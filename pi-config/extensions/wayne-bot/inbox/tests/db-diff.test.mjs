/**
 * Differential and property tests against the frozen 8eda00a TSV oracle (U26–U30).
 *
 *   node inbox/tests/db-diff.test.mjs
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { createJiti } from "../../tests/host.mjs";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const oracle = await jiti.import("./fixtures/ledger-8eda00a.ts");
const ledger = await jiti.import("../cli/ledger.ts");
const db = await jiti.import("../../state/rows.ts");
const { openStore } = await jiti.import("../cli/store.ts");

const SEARCH_COLUMNS = ["key", "subject", "note", "link", "owner", "tag", "source"];

const RULES_YAML = `github:
  o/r:
    - when: { kind: do }
      action: do
      tag: gh-do
      owner: wayne
    - when: { kind: notify }
      action: notify
      tag: gh-notify
      owner: alice
    - when: { kind: log }
      action: log
      tag: gh-log
      owner: wayne
    - when: { kind: ignore }
      action: ignore
agents:
  "*":
    - when: { kind: idle }
      action: notify
      tag: agent-no-result
      owner: wayne
    - when: { kind: ask }
      action: notify
      tag: agent-ask
      owner: wayne
    - when: { kind: result }
      action: notify
      tag: agent-result
      owner: wayne
`;

const SEED_LEDGER = oracle.formatTsv([
	{
		id: "1",
		key: "seed:open:1",
		subject: 'Initial "quoted" open item',
		first_seen: "2026-12-01 09:00",
		source: "github",
		tag: "gh-notify",
		action: "notify",
		state: "open",
		owner: "wayne",
		note: 'note with "quotes"',
		link: "https://example.com/1",
	},
	{
		id: "2",
		key: "seed:claimed:2",
		subject: "Initial claimed item",
		first_seen: "2026-12-01 09:05",
		source: "github",
		tag: "gh-do",
		action: "do",
		state: "claimed",
		owner: "alice",
		note: "working on it",
		link: "",
	},
	{
		id: "3",
		key: "seed:legacy-log:3",
		subject: "Legacy live log row",
		first_seen: "2026-12-01 09:10",
		source: "github",
		tag: "gh-log",
		action: "log",
		state: "open",
		owner: "wayne",
		note: "to be compacted",
		link: "",
	},
]);

const SEED_ARCHIVE = oracle.formatTsv([
	{
		id: "4",
		key: "gh:k1",
		subject: "Already archived event",
		first_seen: "2026-12-01 08:00",
		source: "github",
		tag: "gh-notify",
		action: "notify",
		state: "done",
		owner: "wayne",
		note: "done earlier",
		link: "",
	},
	{
		id: "5",
		key: "teams-fact:d1",
		subject: "Archived direct fact",
		first_seen: "2026-12-01 08:30",
		source: "teams",
		tag: "teams-fact",
		action: "log",
		state: "done",
		owner: "wayne",
		note: "",
		link: "",
	},
]);

const RealDate = globalThis.Date;
function withFixedDate(ms, fn) {
	function FakeDate(...args) {
		if (!(this instanceof FakeDate)) return new RealDate(args.length === 0 ? ms : args[0]).toString();
		return args.length === 0 ? new RealDate(ms) : new RealDate(...args);
	}
	Object.setPrototypeOf(FakeDate, RealDate);
	FakeDate.prototype = RealDate.prototype;
	FakeDate.now = () => RealDate.now();
	FakeDate.parse = RealDate.parse;
	FakeDate.UTC = RealDate.UTC;
	globalThis.Date = FakeDate;
	try {
		return fn();
	} finally {
		globalThis.Date = RealDate;
	}
}

function outcome(fn) {
	try {
		return { ok: true, value: fn() };
	} catch (e) {
		return { ok: false, errorName: e?.constructor?.name, message: e instanceof Error ? e.message : String(e) };
	}
}

function assertOutcomeParity(oldOut, newOut, label) {
	strictEqual(newOut.ok, oldOut.ok, `${label}: ok mismatch old=${JSON.stringify(oldOut)} new=${JSON.stringify(newOut)}`);
	if (oldOut.ok) {
		deepStrictEqual(newOut.value, oldOut.value, `${label}: return mismatch`);
	} else {
		strictEqual(oldOut.errorName, "InboxError", `${label}: oracle threw non-InboxError: ${oldOut.errorName}: ${oldOut.message}`);
		strictEqual(newOut.errorName, "InboxError", `${label}: new threw non-InboxError: ${newOut.errorName}: ${newOut.message}`);
		// The one expected difference: the launcher a refusal names is `wb inbox done` now, `inbox done` in the oracle.
		strictEqual(newOut.message.replaceAll("wb inbox done", "inbox done"), oldOut.message, `${label}: error message mismatch`);
	}
}

function asciiLower(s) {
	return s.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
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

function pickIds(model, idSpecs) {
	const live = model.liveIds();
	const missing = String(model.maxId + 99);
	return idSpecs.map((spec) => {
		if (spec.missing || live.length === 0) return missing;
		return live[spec.index % live.length];
	});
}

function pickSingleId(model, spec) {
	const live = model.liveIds();
	const missing = String(model.maxId + 99);
	if (spec.missing || live.length === 0) return missing;
	return live[spec.index % live.length];
}

function buildCommands() {
	const idSpecArb = fc.record({ index: fc.nat({ max: 50 }), missing: fc.boolean() });
	const idListArb = fc.array(idSpecArb, { minLength: 1, maxLength: 3 });
	const textArb = fc.constantFrom(
		"simple text",
		'quoted "cell" text',
		"  padded\twith\nbreaks  ",
		"告警 #42: node-1*fix",
		"",
	);
	const ownerArb = fc.constantFrom("wayne", "alice", "bob", "");
	const ghKeyArb = fc.constantFrom("gh:k1", "gh:k2", "gh:k3", "gh:k4", "gh:k5", "gh:k6");
	const ghKindArb = fc.constantFrom("do", "notify", "log", "ignore", "unmatched");
	const agentPlaceArb = fc.constantFrom("s1", "s2");
	const agentKindArb = fc.constantFrom("idle", "ask", "result");
	const agentSlotArb = fc.constantFrom("a", "b", "c", "d");

	const addGhEventCmd = fc
		.record({
			kind: ghKindArb,
			key: ghKeyArb,
			subject: textArb,
			note: fc.option(textArb, { nil: undefined }),
			link: fc.option(fc.constantFrom("https://example.com/pr/1", ""), { nil: undefined }),
			badField: fc.integer({ min: 0, max: 19 }).map((n) => n === 0),
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) =>
				r.exec(
					m,
					p.stepMin,
					`addEvent(github,${p.kind},${p.key})`,
					(s) =>
						s.addEvent(r.storeOf(s), {
							source: "github",
							place: "o/r",
							key: p.key,
							subject: p.subject || "fallback",
							fields: p.badField ? ["malformed"] : [`kind=${p.kind}`],
							note: p.note,
							link: p.link,
						}),
				),
			toString: () => `addGhEvent(${p.kind}, ${p.key}, badField=${p.badField})`,
		}));

	const addAgentEventCmd = fc
		.record({
			place: agentPlaceArb,
			kind: agentKindArb,
			slot: agentSlotArb,
			subject: textArb,
			note: fc.option(textArb, { nil: undefined }),
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) =>
				r.exec(
					m,
					p.stepMin,
					`addEvent(agents,${p.place},${p.kind},${p.slot})`,
					(s) =>
						s.addEvent(r.storeOf(s), {
							source: "agents",
							place: p.place,
							key: `agents:${p.place}:${p.kind}:${p.slot}`,
							subject: p.subject || "agent event",
							fields: [`kind=${p.kind}`],
							note: p.note,
						}),
				),
			toString: () => `addAgentEvent(${p.place}, ${p.kind}, ${p.slot})`,
		}));

	const recordDirectCmd = fc
		.record({
			tag: fc.constantFrom("ask-wayne", "teams-fact"),
			action: fc.constantFrom("notify", "do", "log"),
			key: fc.constantFrom("d1", "d2", "d3", "d4"),
			subject: textArb,
			source: fc.constantFrom("teams", "wayne", "agents"),
			note: textArb,
			link: fc.constantFrom("", "https://example.com/t"),
			owner: ownerArb,
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) =>
				r.exec(
					m,
					p.stepMin,
					`recordDirect(${p.tag},${p.action},${p.key})`,
					(s) => s.recordDirect(r.storeOf(s), p.tag, p.action, p.key, p.subject || "direct", p.source, p.note, p.link, p.owner),
				),
			toString: () => `recordDirect(${p.tag}, ${p.action}, ${p.key})`,
		}));

	const openIncidentCmd = fc
		.record({
			job: fc.constantFrom("job-a", "job-b"),
			subject: textArb,
			note: textArb,
			owner: ownerArb,
			explicitStamp: fc.option(fc.constant("2026-12-08 11:11"), { nil: undefined }),
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) =>
				r.exec(
					m,
					p.stepMin,
					`openIncident(${p.job})`,
					(s) => s.openIncident(r.storeOf(s), p.job, p.subject || "inc", p.note, p.owner, p.explicitStamp),
				),
			toString: () => `openIncident(${p.job}, explicit=${p.explicitStamp ?? "auto"})`,
		}));

	const setRowsCmd = fc
		.record({
			idSpecs: idListArb,
			state: fc.option(fc.constantFrom("open", "claimed"), { nil: undefined }),
			owner: fc.option(ownerArb, { nil: undefined }),
			note: fc.option(textArb, { nil: undefined }),
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) => {
				const ids = pickIds(m, p.idSpecs);
				const change = {};
				if (p.state !== undefined) change.state = p.state;
				if (p.owner !== undefined) change.owner = p.owner;
				if (p.note !== undefined) change.note = p.note;
				return r.exec(m, p.stepMin, `setRows(${ids.join(",")})`, (s) => s.setRows(r.storeOf(s), ids, change));
			},
			toString: () => `setRows(state=${p.state}, owner=${p.owner}, note=${JSON.stringify(p.note)})`,
		}));

	const setNoteCmd = fc
		.record({
			idSpec: idSpecArb,
			note: textArb,
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) => {
				const id = pickSingleId(m, p.idSpec);
				return r.exec(m, p.stepMin, `setNote(${id})`, (s) => s.setNote(r.storeOf(s), id, p.note));
			},
			toString: () => `setNote(${JSON.stringify(p.note)})`,
		}));

	const doneRowsCmd = fc
		.record({
			idSpecs: idListArb,
			note: fc.option(textArb, { nil: undefined }),
			verdict: fc.option(fc.constantFrom("advanced", "waiting-user", "nothing-pending"), { nil: undefined }),
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) => {
				const ids = pickIds(m, p.idSpecs);
				return r.exec(m, p.stepMin, `doneRows(${ids.join(",")},verdict=${p.verdict})`, (s) =>
					s.doneRows(r.storeOf(s), ids, p.note, p.verdict),
				);
			},
			toString: () => `doneRows(verdict=${p.verdict}, note=${JSON.stringify(p.note)})`,
		}));

	const supersedeSessionCmd = fc
		.record({
			place: agentPlaceArb,
			keepSpec: idSpecArb,
			skipSpecs: fc.array(idSpecArb, { minLength: 0, maxLength: 2 }),
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) => {
				const keep = pickSingleId(m, p.keepSpec);
				const skip = pickIds(m, p.skipSpecs);
				return r.exec(m, p.stepMin, `supersedeSession(${p.place},keep=${keep})`, (s) =>
					s.supersedeSession(r.storeOf(s), p.place, keep, skip),
				);
			},
			toString: () => `supersedeSession(${p.place})`,
		}));

	const compactCmd = fc
		.record({
			apply: fc.boolean(),
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) => r.exec(m, p.stepMin, `compact(${p.apply})`, (s) => s.compact(r.storeOf(s), p.apply)),
			toString: () => `compact(${p.apply})`,
		}));

	const listRowsCmd = fc
		.record({
			states: fc.option(fc.constantFrom(["open"], ["claimed"], ["open", "claimed"]), { nil: undefined }),
			owner: fc.option(fc.constantFrom("wayne", "alice", ""), { nil: undefined }),
			subject: fc.option(fc.constantFrom("item", "agent", "quoted"), { nil: undefined }),
			stepMin: fc.nat({ max: 120 }),
		})
		.map((p) => ({
			check: () => true,
			run: (m, r) => {
				const filter = {};
				if (p.states !== undefined) filter.states = p.states;
				if (p.owner !== undefined) filter.owner = p.owner;
				if (p.subject !== undefined) filter.subject = p.subject;
				return r.exec(m, p.stepMin, "listRows", (s) => s.listRows(r.storeOf(s), filter));
			},
			toString: () => `listRows(${JSON.stringify(p)})`,
		}));

	return [
		addGhEventCmd,
		addAgentEventCmd,
		recordDirectCmd,
		openIncidentCmd,
		setRowsCmd,
		setNoteCmd,
		doneRowsCmd,
		supersedeSessionCmd,
		compactCmd,
		listRowsCmd,
	];
}

// U26 + U27: fast-check differential against 8eda00a + id monotonicity and non-incident key uniqueness
await check("U26 + U27: fast-check differential against frozen 8eda00a oracle, monotonic ids, no duplicate non-incident keys", () => {
	const cmdArbs = buildCommands();
	fc.assert(
		fc.property(
			fc.record({
				seeded: fc.boolean(),
				pushCursor: fc.option(fc.constantFrom("2", "6", "99"), { nil: undefined }),
				cmds: fc.commands(cmdArbs, { maxCommands: 30 }),
			}),
			({ seeded, pushCursor, cmds }) => {
				const root = mkdtempSync(join(tmpdir(), "inbox-diff-"));
				try {
					const dirOld = join(root, "old");
					const dirNew = join(root, "new");
					mkdirSync(dirOld);
					mkdirSync(dirNew);
					for (const dir of [dirOld, dirNew]) {
						writeFileSync(join(dir, "rules.yaml"), RULES_YAML);
						if (seeded) {
							writeFileSync(join(dir, "ledger.tsv"), SEED_LEDGER);
							writeFileSync(join(dir, "archive.tsv"), SEED_ARCHIVE);
						}
						if (pushCursor !== undefined) {
							mkdirSync(join(dir, "cursors"), { recursive: true });
							writeFileSync(join(dir, "cursors", "session-push.id"), `${pushCursor}\n`);
						}
					}

					// The oracle stays on the TSV files; the new build reads its own state database under its bots root.
					const storeOld = openStore(dirOld, "alfred", dirOld);
					makeBot(join(root, "bots"), "alfred", { inbox: dirNew });
					const storeNew = openStore(dirNew, "alfred", join(root, "bots"));
					const baseMs = Date.parse("2026-12-09T10:00:00Z");

					const initialMax = seeded ? 5 : 0;
					const initialLiveIds = seeded ? ["1", "2", "3"] : [];

					const model = {
						maxId: initialMax,
						allocatedIds: [],
						liveIds: () => db.readLive(storeNew).map((row) => row.id),
					};
					// Ensure initial live ids match expectation before any command runs.
					deepStrictEqual(model.liveIds(), initialLiveIds);

					const real = {
						storeOf: (mod) => (mod === oracle ? storeOld : storeNew),
						exec(m, stepMin, label, invoke) {
							const stepMs = baseMs + stepMin * 60_000;
							const oldOut = withFixedDate(stepMs, () => outcome(() => invoke(oracle)));
							const newOut = withFixedDate(stepMs, () => outcome(() => invoke(ledger)));
							assertOutcomeParity(oldOut, newOut, label);

							// Live list parity
							strictEqual(ledger.listRows(storeNew), oracle.listRows(storeOld), `${label}: listRows mismatch`);

							// Archive order parity
							const oldArch = oracle.readTsv(join(dirOld, "archive.tsv"));
							const newArch = db.readArchive(storeNew);
							deepStrictEqual(newArch, oldArch, `${label}: archive mismatch`);

							// Next id parity
							const oldLive = oracle.readTsv(join(dirOld, "ledger.tsv"));
							const oldMax = [...oldLive, ...oldArch].reduce((mx, row) => Math.max(mx, Number(row.id)), 0);
							const newMax = db.maxId(storeNew, "all");
							strictEqual(newMax + 1, oldMax + 1, `${label}: next id mismatch`);

							// U27: strictly increasing allocated ids & non-incident key uniqueness
							if (newMax > m.maxId) {
								ok(newMax === m.maxId + 1, `${label}: expected monotonic +1 id (${m.maxId} -> ${newMax})`);
								for (const prev of m.allocatedIds) {
									ok(newMax > prev, `${label}: allocated id ${newMax} not > ${prev}`);
								}
								m.allocatedIds.push(newMax);
								m.maxId = newMax;
							} else {
								strictEqual(newMax, m.maxId, `${label}: maxId regressed (${m.maxId} -> ${newMax})`);
							}

							const allNew = [...db.readLive(storeNew), ...newArch];
							const seenKeys = new Set();
							for (const row of allNew) {
								if (row.key.startsWith("incident:")) continue;
								ok(!seenKeys.has(row.key), `${label}: duplicate non-incident key '${row.key}'`);
								seenKeys.add(row.key);
							}
						},
					};

					fc.modelRun(() => ({ model, real }), cmds);
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			},
		),
		{ numRuns: 220 },
	);
});

// U28: search(term) equals substring scan over 7 columns after random insert/update/archive (ASCII + CJK, quotes, -:#*, len 1-6)
await check("U28: fast-check search equals substring scan over 7 columns for ASCII+CJK terms len 1-6", () => {
	const CHARS = [
		..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789",
		"-",
		":",
		"#",
		"*",
		'"',
		"'",
		"中",
		"文",
		"告",
		"警",
		"节",
		"点",
		"测",
		"试",
	];
	const TEXT_CHARS = [...CHARS, " ", " "];
	const cellArb = fc.array(fc.constantFrom(...TEXT_CHARS), { minLength: 0, maxLength: 18 }).map((a) => a.join(""));
	const noiseTermArb = fc.array(fc.constantFrom(...CHARS), { minLength: 1, maxLength: 6 }).map((a) => a.join(""));

	const rowSpecArb = fc.record({
		key: cellArb.map((s) => `k:${s.trim() || "x"}`),
		subject: cellArb,
		note: cellArb,
		link: cellArb,
		owner: cellArb,
		tag: cellArb,
		source: cellArb,
		archived: fc.boolean(),
	});

	const mutationArb = fc.oneof(
		fc.record({
			op: fc.constant("update"),
			idx: fc.nat({ max: 50 }),
			note: cellArb,
			owner: cellArb,
			tag: cellArb,
		}),
		fc.record({
			op: fc.constant("archive"),
			idx: fc.nat({ max: 50 }),
			note: fc.option(cellArb, { nil: undefined }),
		}),
	);

	fc.assert(
		fc.property(
			fc.record({
				rows: fc.array(rowSpecArb, { minLength: 1, maxLength: 16 }),
				mutations: fc.array(mutationArb, { minLength: 0, maxLength: 12 }),
				subQueries: fc.array(
					fc.record({
						rowIdx: fc.nat({ max: 50 }),
						colIdx: fc.integer({ min: 0, max: SEARCH_COLUMNS.length - 1 }),
						start: fc.nat({ max: 20 }),
						len: fc.integer({ min: 1, max: 6 }),
					}),
					{ minLength: 2, maxLength: 8 },
				),
				noiseQueries: fc.array(noiseTermArb, { minLength: 2, maxLength: 6 }),
			}),
			({ rows, mutations, subQueries, noiseQueries }) => {
				const dir = mkdtempSync(join(tmpdir(), "inbox-search-fc-"));
				try {
					makeBot(join(dir, "bots"), "alfred", { inbox: dir });
					const store = openStore(dir, "alfred", join(dir, "bots"));
					db.withRows(store, (tx) => {
						for (const r of rows) {
							tx.insert(
								{
									key: r.key,
									subject: r.subject,
									first_seen: "2026-12-09 10:00",
									source: r.source,
									tag: r.tag,
									action: r.archived ? "log" : "notify",
									state: "open",
									owner: r.owner,
									note: r.note,
									link: r.link,
								},
								r.archived,
							);
						}
						for (const mut of mutations) {
							const live = tx.live();
							if (live.length === 0) break;
							const target = live[mut.idx % live.length];
							if (mut.op === "update") {
								tx.update(target.id, { note: mut.note, owner: mut.owner, tag: mut.tag });
							} else {
								tx.archive([target.id], mut.note !== undefined ? () => mut.note : undefined);
							}
						}
					});

					const allRows = [...db.readLive(store), ...db.readArchive(store)];
					const terms = [...noiseQueries];
					for (const sq of subQueries) {
						const row = allRows[sq.rowIdx % allRows.length];
						const val = row[SEARCH_COLUMNS[sq.colIdx]];
						if (!val) continue;
						const start = sq.start % val.length;
						const slice = val.slice(start, start + sq.len);
						const cleanTerm = slice.split(/\s+/)[0];
						if (cleanTerm && [...cleanTerm].length >= 1 && [...cleanTerm].length <= 6) {
							terms.push(cleanTerm);
						}
					}

					for (const term of terms) {
						const needle = asciiLower(term);
						const expectedIds = new Set(
							allRows
								.filter((r) => SEARCH_COLUMNS.some((c) => asciiLower(r[c]).includes(needle)))
								.map((r) => r.id),
						);
						const res = db.search(store, { terms: [term], state: "all", limit: 0 });
						strictEqual(res.more, 0, `limit:0 should return more=0 for term ${JSON.stringify(term)}`);
						const actualIds = new Set(res.rows.map((r) => r.id));
						strictEqual(res.rows.length, actualIds.size, `duplicate row in search for ${JSON.stringify(term)}`);
						deepStrictEqual(
							actualIds,
							expectedIds,
							`search mismatch for term=${JSON.stringify(term)}`,
						);
					}
				} finally {
					rmSync(dir, { recursive: true, force: true });
				}
			},
		),
		{ numRuns: 150 },
	);
});

// U29: after random writes, exportTsv to a dir; oracle listRows equals new listRows; oracle recordDirect allocates same id
await check("U29: fast-check exportTsv round-trips into oracle with identical live rows and next id", () => {
	const cmdArbs = buildCommands();
	fc.assert(
		fc.property(
			fc.record({
				seeded: fc.boolean(),
				cmds: fc.commands(cmdArbs, { maxCommands: 20 }),
			}),
			({ seeded, cmds }) => {
				const root = mkdtempSync(join(tmpdir(), "inbox-export-diff-"));
				try {
					const dirNew = join(root, "new");
					const dirExp = join(root, "export");
					mkdirSync(dirNew);
					writeFileSync(join(dirNew, "rules.yaml"), RULES_YAML);
					if (seeded) {
						writeFileSync(join(dirNew, "ledger.tsv"), SEED_LEDGER);
						writeFileSync(join(dirNew, "archive.tsv"), SEED_ARCHIVE);
					}
					makeBot(join(root, "bots"), "alfred", { inbox: dirNew });
					const storeNew = openStore(dirNew, "alfred", join(root, "bots"));
					const baseMs = Date.parse("2026-12-09T11:00:00Z");

					const model = {
						maxId: seeded ? 5 : 0,
						liveIds: () => db.readLive(storeNew).map((row) => row.id),
					};
					const real = {
						storeOf: () => storeNew,
						exec(m, stepMin, _label, invoke) {
							withFixedDate(baseMs + stepMin * 60_000, () => outcome(() => invoke(ledger)));
							m.maxId = db.maxId(storeNew, "all");
						},
					};
					fc.modelRun(() => ({ model, real }), cmds);

					db.exportTsv(storeNew, dirExp);
					const storeExp = openStore(dirExp, "alfred", dirExp);

					strictEqual(oracle.listRows(storeExp), ledger.listRows(storeNew), "exported listRows mismatch");
					deepStrictEqual(
						oracle.readTsv(join(dirExp, "archive.tsv")),
						db.readArchive(storeNew),
						"exported archive mismatch",
					);

					const probeMs = baseMs + 200 * 60_000;
					const oldProbe = withFixedDate(probeMs, () =>
						oracle.recordDirect(storeExp, "teams-fact", "notify", "export-roundtrip-key", "roundtrip subject", "teams"),
					);
					const newProbe = withFixedDate(probeMs, () =>
						ledger.recordDirect(storeNew, "teams-fact", "notify", "export-roundtrip-key", "roundtrip subject", "teams"),
					);
					strictEqual(oldProbe, newProbe, "recordDirect id/result mismatch after exportTsv");
				} finally {
					rmSync(root, { recursive: true, force: true });
				}
			},
		),
		{ numRuns: 100 },
	);
});

// U30: oracle addEvent, doneRows, listRows on an imported inbox throw `header is` and tombstones stay unchanged
await check("U30: oracle on imported inbox throws 'header is' and leaves tombstones unchanged", () => {
	const dir = mkdtempSync(join(tmpdir(), "inbox-fence-"));
	try {
		writeFileSync(join(dir, "rules.yaml"), RULES_YAML);
		writeFileSync(join(dir, "ledger.tsv"), SEED_LEDGER);
		writeFileSync(join(dir, "archive.tsv"), SEED_ARCHIVE);

		makeBot(join(dir, "bots"), "alfred", { inbox: dir });
		const store = openStore(dir, "alfred", join(dir, "bots"));
		// Trigger import and tombstone creation.
		const liveBefore = ledger.listRows(store);
		ok(liveBefore.includes("seed:open:1"));

		const ledgerFile = join(dir, "ledger.tsv");
		const archiveFile = join(dir, "archive.tsv");
		const ledgerTombBefore = readFileSync(ledgerFile);
		const archiveTombBefore = readFileSync(archiveFile);
		ok(ledgerTombBefore.toString("utf8").startsWith("# moved to wayne-bot.sqlite"));
		ok(archiveTombBefore.toString("utf8").startsWith("# moved to wayne-bot.sqlite"));
		ok(existsSync(join(dir, "ledger.tsv.migrated")));
		ok(existsSync(join(dir, "archive.tsv.migrated")));

		for (const [opName, fn] of [
			[
				"addEvent",
				() =>
					oracle.addEvent(store, {
						source: "github",
						place: "o/r",
						key: "gh:fence-1",
						subject: "should fail",
						fields: ["kind=notify"],
					}),
			],
			["doneRows", () => oracle.doneRows(store, ["1"], "should fail")],
			["listRows", () => oracle.listRows(store)],
		]) {
			const res = outcome(fn);
			strictEqual(res.ok, false, `${opName}: expected oracle to throw`);
			strictEqual(res.errorName, "InboxError", `${opName}: expected InboxError, got ${res.errorName}`);
			ok(res.message.includes("header is"), `${opName}: expected 'header is' in '${res.message}'`);
		}

		deepStrictEqual(readFileSync(ledgerFile), ledgerTombBefore, "ledger.tsv tombstone bytes modified");
		deepStrictEqual(readFileSync(archiveFile), archiveTombBefore, "archive.tsv tombstone bytes modified");
		strictEqual(ledger.listRows(store), liveBefore, "live rows changed after fenced oracle calls");
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
