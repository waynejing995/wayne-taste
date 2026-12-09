import { deepStrictEqual, match, ok, strictEqual } from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "../../tests/host.mjs";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../cli/main.ts");
const { COLUMNS, addEvent, doneRows, formatTsv, openIncident, parseTsv, recordDirect } = await jiti.import("../cli/ledger.ts");
const { readArchive, readLive } = await jiti.import("../../state/rows.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const { live, archived, reseed } = await import("./rows.mjs");
const inboxBin = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../bin/inbox");

/** The CLI on `dir`: its owner is the one profile under `<dir>/../bots` that names it (check() writes that profile). */
function runCli(dir, args) {
	const env = { ...process.env, WAYNE_BOT_INBOX: dir, WAYNE_BOTS_DIR: path.join(dir, "bots") };
	delete env.WAYNE_INBOX_DIR;
	delete env.WAYNE_BOT;
	return spawnSync(inboxBin, args, { encoding: "utf8", env });
}
let failed = 0;
async function check(label, fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-ledger-log-"));
	const bots = path.join(dir, "bots");
	const store = openStore(dir, "alfred", bots);
	makeBot(bots, "alfred", { inbox: dir });
	const savedBots = process.env.WAYNE_BOTS_DIR;
	process.env.WAYNE_BOTS_DIR = bots;
	try {
		await fn(dir, store);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		if (savedBots === undefined) delete process.env.WAYNE_BOTS_DIR;
		else process.env.WAYNE_BOTS_DIR = savedBots;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
const rows = (store, name) => (name === "archive.tsv" ? archived(store) : live(store));

await check("classified and direct logs archive and deduplicate across both files", (dir, store) => {
	fs.writeFileSync(path.join(dir, "rules.yaml"), 'github:\n  "*":\n    - action: log\n      tag: merged\n');
	const existing = { id: "9", key: "existing", subject: "work", action: "do", state: "open" };
	reseed(store, { ledger: formatTsv([existing]) });
	const event = { source: "github", place: "repo", key: "pr:1", subject: "merged", note: "kept" };
	strictEqual(addEvent(store, { source: "github", place: "repo", key: "existing", subject: "duplicate" }), "seen 9 ");
	strictEqual(addEvent(store, event), "log 10 merged");
	strictEqual(addEvent(store, event), "seen 10 merged");
	strictEqual(recordDirect(store, "direct", "log", "item", "subject", "test", "note"), "log 11 direct");
	strictEqual(recordDirect(store, "direct", "log", "item", "subject", "test"), "seen 11 direct");
	deepStrictEqual(rows(store, "ledger.tsv").map((r) => r.id), ["9"]);
	strictEqual(recordDirect(store, "merged", "log", "archive-seed", "subject", "test"), "log 12 merged");
	strictEqual(addEvent(store, { ...event, key: "merged:archive-seed" }), "seen 12 merged");
	deepStrictEqual(rows(store, "archive.tsv").map(({ id, key, state, note }) => [id, key, state, note]), [["10", "pr:1", "done", "kept"], ["11", "direct:item", "done", "note"], ["12", "merged:archive-seed", "done", ""]]);
});

await check("compact previews and archives only live log rows", async (dir, store) => {
	const seeded = [
		{ id: "1", key: "one", tag: "merge", action: "log", state: "open", note: "one note" },
		{ id: "2", key: "two", tag: "work", action: "do", state: "open" },
		{ id: "3", key: "three", tag: "merge", action: "log", state: "claimed", note: "three note" },
		{ id: "4", key: "four", tag: "review", action: "log", state: "open", note: "four note" },
	];
	const seededArchive = [{ id: "5", key: "old", tag: "old", action: "do", state: "done" }];
	reseed(store, { ledger: formatTsv(seeded), archive: formatTsv(seededArchive) });
	const preview = await inbox(["compact"], store);
	strictEqual(preview, "ledger: 4 live rows -> 1\nmerge: 2\nreview: 1");
	deepStrictEqual(rows(store, "ledger.tsv").map((r) => r.id), ["1", "2", "3", "4"]);
	deepStrictEqual(rows(store, "archive.tsv").map((r) => r.id), ["5"]);
	strictEqual(await inbox(["compact", "--apply"], store), preview);
	deepStrictEqual(rows(store, "ledger.tsv").map((r) => r.id), ["2"]);
	deepStrictEqual(rows(store, "archive.tsv").map(({ id, state, note }) => [id, state, note]), [["5", "done", ""], ["1", "done", "one note"], ["3", "done", "three note"], ["4", "done", "four note"]]);
});

await check("U15: CLI add, ask, set, done, compact --apply, ls on an imported temp inbox", (dir, store) => {
	fs.writeFileSync(
		path.join(dir, "rules.yaml"),
		[
			"github:",
			'  "*":',
			"    - when:",
			"        kind: review",
			"      action: do",
			"      tag: pr-review",
			"      owner: wayne",
			"    - when:",
			"        kind: merged",
			"      action: log",
			"      tag: pr-merged",
			"",
		].join("\n"),
	);
	reseed(store, {
		ledger: formatTsv([
			{ id: "1", key: "seed:live", subject: "open item", tag: "work", action: "do", state: "open", owner: "wayne" },
			{ id: "2", key: "seed:log", subject: "legacy log", tag: "old-log", action: "log", state: "open", owner: "wayne" },
		]),
		archive: formatTsv([{ id: "3", key: "seed:done", subject: "old done", tag: "work", action: "do", state: "done", owner: "wayne" }]),
	});
	const checkTombstones = () => {
		strictEqual(fs.readFileSync(path.join(dir, "ledger.tsv"), "utf8"), "# moved to wayne-bot.sqlite (see ledger.tsv.migrated)\n");
		strictEqual(fs.readFileSync(path.join(dir, "archive.tsv"), "utf8"), "# moved to wayne-bot.sqlite (see archive.tsv.migrated)\n");
	};
	const run = (args) => {
		const res = runCli(dir, args);
		if (res.error) throw res.error;
		strictEqual(res.status, 0, `${args.join(" ")}: ${res.stderr}`);
		checkTombstones();
		return res.stdout;
	};

	strictEqual(run(["add", "--source", "github", "--place", "o/r", "--key", "gh:1", "--subject", "review me", "--field", "kind=review"]), "do 4 pr-review\n");
	strictEqual(run(["add", "--source", "github", "--place", "o/r", "--key", "gh:2", "--subject", "merged pr", "--field", "kind=merged"]), "log 5 pr-merged\n");
	ok(readArchive(store).some((r) => r.id === "5" && r.key === "gh:2" && r.tag === "pr-merged" && r.state === "done"));

	strictEqual(run(["ask", "Need decision", "--key", "q1"]), "notify 6 ask-wayne\n");
	strictEqual(run(["set", "4", "--state", "claimed", "--owner", "alice", "--note", "taking"]), "updated 4\n");
	strictEqual(run(["done", "4", "--note", "fixed"]), "done 4\n");
	strictEqual(run(["compact", "--apply"]), "ledger: 3 live rows -> 2\nold-log: 1\n");

	const listed = parseTsv(run(["ls"]), "ls");
	deepStrictEqual(listed.map((r) => r.id), ["1", "6"]);
});

await check("U16: bin/inbox search prints header with archived, newest first, # N more, and --state live", (dir, store) => {
	reseed(store, {
		ledger: formatTsv([
			{ id: "2", key: "k2", subject: "needle two", first_seen: "2026-12-02 10:00", action: "do", state: "open" },
			{ id: "4", key: "k4", subject: "needle four", first_seen: "2026-12-04 10:00", action: "do", state: "open" },
			{ id: "6", key: "k6", subject: "other item", first_seen: "2026-12-06 10:00", action: "do", state: "open" },
		]),
		archive: formatTsv([
			{ id: "1", key: "k1", subject: "needle one", first_seen: "2026-12-01 10:00", action: "do", state: "done" },
			{ id: "3", key: "k3", subject: "needle three", first_seen: "2026-12-03 10:00", action: "do", state: "done" },
			{ id: "5", key: "k5", subject: "needle five", first_seen: "2026-12-05 10:00", action: "do", state: "done" },
		]),
	});

	const limited = runCli(dir, ["search", "needle", "--limit", "2"]);
	if (limited.error) throw limited.error;
	strictEqual(limited.status, 0, limited.stderr);
	const lines = limited.stdout.trimEnd().split("\n");
	strictEqual(lines[0], [...COLUMNS, "archived"].join("\t"));
	deepStrictEqual(
		lines.slice(1, 3).map((l) => [l.split("\t")[0], l.split("\t").at(-1)]),
		[["5", "1"], ["4", "0"]],
	);
	strictEqual(lines[3], "# 3 more");
	strictEqual(lines.length, 4);

	const liveOnly = runCli(dir, ["search", "needle", "--state", "live"]);
	if (liveOnly.error) throw liveOnly.error;
	strictEqual(liveOnly.status, 0, liveOnly.stderr);
	const liveLines = liveOnly.stdout.trimEnd().split("\n");
	strictEqual(liveLines[0], [...COLUMNS, "archived"].join("\t"));
	deepStrictEqual(
		liveLines.slice(1).map((l) => [l.split("\t")[0], l.split("\t").at(-1)]),
		[["4", "0"], ["2", "0"]],
	);
});

await check("U17: bin/inbox search validates missing query and invalid --state", (dir) => {
	const empty = runCli(dir, ["search"]);
	if (empty.error) throw empty.error;
	strictEqual(empty.status, 1);
	strictEqual(empty.stderr, "Error: search needs a term or --month\n");

	const badState = runCli(dir, ["search", "foo", "--state", "x"]);
	if (badState.error) throw badState.error;
	strictEqual(badState.status, 1);
	match(badState.stderr, /^Error: Invalid value for '--state': 'x' is not one of 'live', 'done', 'all'\./);
});

await check("U18: bin/inbox export-tsv writes counts to empty dir and refuses dir holding ledger.tsv", (dir, store) => {
	reseed(store, {
		ledger: formatTsv([
			{ id: "1", key: "l1", subject: "live one", action: "do", state: "open" },
			{ id: "2", key: "l2", subject: "live two", action: "do", state: "claimed" },
		]),
		archive: formatTsv([{ id: "3", key: "a1", subject: "done one", action: "do", state: "done" }]),
	});
	const outDir = path.join(dir, "export-out");
	fs.mkdirSync(outDir);

	const okRes = runCli(dir, ["export-tsv", outDir]);
	if (okRes.error) throw okRes.error;
	strictEqual(okRes.status, 0, okRes.stderr);
	strictEqual(okRes.stdout, `exported 2 live rows to ${outDir}/ledger.tsv and 1 archived rows to ${outDir}/archive.tsv\n`);
	deepStrictEqual(parseTsv(fs.readFileSync(path.join(outDir, "ledger.tsv"), "utf8"), "export").map((r) => r.id), ["1", "2"]);
	deepStrictEqual(parseTsv(fs.readFileSync(path.join(outDir, "archive.tsv"), "utf8"), "export").map((r) => r.id), ["3"]);

	const conflictDir = path.join(dir, "conflict-out");
	fs.mkdirSync(conflictDir);
	fs.writeFileSync(path.join(conflictDir, "ledger.tsv"), "");
	const errRes = runCli(dir, ["export-tsv", conflictDir]);
	if (errRes.error) throw errRes.error;
	strictEqual(errRes.status, 1);
	strictEqual(errRes.stderr, `Error: ${conflictDir} already holds ledger.tsv or archive.tsv\n`);
});

await check("U32: openIncident opens a new row after the previous incident is done", (dir, store) => {
	const idA = openIncident(store, "nightly", "nightly failed", "exit 1");
	strictEqual(doneRows(store, [idA], "resolved"), `done ${idA}`);
	const idB = openIncident(store, "nightly", "nightly failed again", "exit 2");
	ok(Number(idB) > Number(idA), `expected ${idB} > ${idA}`);
	deepStrictEqual(readLive(store).map((r) => [r.id, r.key]), [[idB, "incident:nightly"]]);
	deepStrictEqual(readArchive(store).map((r) => [r.id, r.key, r.state]), [[idA, "incident:nightly", "done"]]);
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
