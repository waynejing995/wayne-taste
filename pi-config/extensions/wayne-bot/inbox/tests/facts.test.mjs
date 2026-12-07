/**
 * Standing facts: upsert, superseded text, TTL prune/archive, the shared lock, and migration idempotency.
 *
 * Synthetic facts only. No live inbox data.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ok, strictEqual, rejects, deepStrictEqual } from "node:assert/strict";
import { createJiti } from "../../tests/host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../cli/main.ts");
const { readFacts } = await jiti.import("../cli/facts.ts");
const { readTsv, stamp, withLock } = await jiti.import("../cli/ledger.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const { addThen } = await jiti.import("../cli/thens.ts");

let failed = 0;
let store;
function fileLines(text) {
	if (!text) return 0;
	return text.endsWith("\n") ? text.slice(0, -1).split("\n").length : text.split("\n").length;
}
async function check(label, fn) {
	process.env.WAYNE_INBOX_DIR = mkdtempSync(join(tmpdir(), "inbox-facts-"));
	store = openStore(process.env.WAYNE_INBOX_DIR);
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (error) {
		failed++;
		console.log(`FAIL ${label}\n${error.stack ?? error.message}`);
	}
}

await check("upsert replaces one key and keeps superseded text", async () => {
	strictEqual(await inbox(["fact", "--kind", "decision", "--key", "deploy-window", "--note", "Ops Ada 11-13 09:00", "--", "Deploy after 18:00"], store), "added decision:deploy-window");
	strictEqual(await inbox(["fact", "--kind", "decision", "--key", "deploy-window", "--note", "Ops Ada 11-13 10:00", "--", "Deploy after 19:00"], store), "updated decision:deploy-window");
	const [fact] = readFacts(store);
	strictEqual(fact.text, "Deploy after 19:00");
	strictEqual(fact.superseded.join("|"), "Deploy after 18:00");
	strictEqual(fact.since, stamp().slice(0, 10));
});

await check("cred stores where a credential lives", async () => {
	strictEqual(await inbox(["fact", "--kind", "cred", "--key", "ci-token", "--", "CI token lives in the release vault"], store), "added cred:ci-token");
});

await check("fact writes use the ledger lock", async () => {
	const lock = join(process.env.WAYNE_INBOX_DIR, "ledger.tsv.lock");
	const { spawn } = await import("node:child_process");
	const { mkdirSync, existsSync } = await import("node:fs");
	mkdirSync(lock);
	const holder = spawn(process.execPath, ["-e", "setTimeout(()=>require('node:fs').rmSync(process.argv[1],{recursive:true,force:true}),1500)", lock]);
	strictEqual(await inbox(["fact", "--kind", "info", "--key", "locked", "--", "waiting"], store), "added info:locked", "a fact write waits as long as a ledger writer");
	await new Promise((resolve) => holder.on("exit", resolve));
	ok(!existsSync(lock));
	mkdirSync(lock);
	process.env.INBOX_LOCK_WAIT_MS = "30";
	const began = Date.now();
	await rejects(() => inbox(["fact", "--kind", "info", "--key", "locked", "--", "waiting again"], store), /held by another writer/);
	ok(Date.now() - began < 500);
	delete process.env.INBOX_LOCK_WAIT_MS;
	rmSync(lock, { recursive: true, force: true });
});

await check("a malformed facts file is rejected before a write", async () => {
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "facts.md"), "## [info:broken]\nmissing metadata\n");
	await rejects(() => inbox(["fact", "--kind", "info", "--key", "new", "--", "valid"], store), /lacks source or since/);
	strictEqual(readFileSync(join(process.env.WAYNE_INBOX_DIR, "facts.md"), "utf8"), "## [info:broken]\nmissing metadata\n");
});

await check("migration is idempotent and keeps the newest repeated key", async () => {
	const header = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink";
	const rows = [
		"1\tteams-fact:release-window\tRelease window is 18:00\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t",
		"2\tteams-fact:release-window\tRelease window is 19:00\t2026-11-13 10:00\tdigest\tteams-fact\tlog\topen\t\tOps Bo\t",
	];
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n${rows.join("\n")}\n`);
	const script = join(process.env.WAYNE_INBOX_DIR, "..", "migrate.mjs");
	const { spawnSync } = await import("node:child_process");
	const root = new URL("../cli/migrate-facts.ts", import.meta.url);
	const once = spawnSync(process.execPath, ["--experimental-strip-types", root.pathname, "--dir", process.env.WAYNE_INBOX_DIR], { encoding: "utf8" });
	strictEqual(once.status, 0, once.stderr);
	const twice = spawnSync(process.execPath, ["--experimental-strip-types", root.pathname, "--dir", process.env.WAYNE_INBOX_DIR], { encoding: "utf8" });
	strictEqual(twice.status, 0, twice.stderr);
	const facts = readFacts(store);
	strictEqual(facts.length, 1);
	strictEqual(facts[0].text, "Release window is 19:00");
	strictEqual(readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")).length, 0);
	strictEqual(readTsv(join(process.env.WAYNE_INBOX_DIR, "archive.tsv")).every((row) => row.note === "moved to facts.md"), true);
	void script;
});

await check("migration does not replace a newer existing fact", async () => {
	await inbox(["fact", "--kind", "decision", "--key", "release-window", "--note", "Ops Cee 2026-11-13 12:00", "--", "Release window is 20:00"], store);
	const header = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink";
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n1\tteams-fact:release-window\tRelease window is 18:00\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t\n`);
	const { migrateFacts } = await jiti.import("../cli/facts.ts");
	const { readTsv } = await jiti.import("../cli/ledger.ts");
	migrateFacts(store, readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")));
	strictEqual(readFacts(store).find((fact) => fact.key === "release-window").text, "Release window is 20:00");
});

await check("migration leaves a fact it does not write as stored", async () => {
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "facts.md"), "## [info:build-host]\n\nrelease host is build-01\n\nsource: digest\nsince: 2026-11-13\nsuperseded: password: hunter2\n\n");
	const header = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink";
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n1\tteams-fact:other\tdeploys need a ticket\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t\n`);
	const { migrateFacts } = await jiti.import("../cli/facts.ts");
	const { readTsv } = await jiti.import("../cli/ledger.ts");
	migrateFacts(store, readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")));
	const host = readFacts(store).find((fact) => fact.key === "build-host");
	strictEqual(host?.text, "release host is build-01");
	strictEqual(host?.superseded.join("|"), "password: hunter2", "another fact's text is never rewritten");
});


await check("migration refuses a row it cannot store and leaves it open", async () => {
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "facts.md"), "");
	rmSync(join(process.env.WAYNE_INBOX_DIR, "archive.tsv"), { force: true });
	const header = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink";
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n4\tteams-fact:release]host\trelease host is build-01\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t\n5\tteams-fact:meta-text\tsource: the vendor docs\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t\n6\tteams-fact:good-one\tdeploys need a ticket\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t\n`);
	const { migrateFacts } = await jiti.import("../cli/facts.ts");
	const { readTsv } = await jiti.import("../cli/ledger.ts");
	const result = migrateFacts(store, readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")));
	strictEqual(readFacts(store).map((fact) => fact.key).join(","), "good-one", "facts.md stays readable and holds only the good row");
	const open = readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")).map((row) => row.id).sort().join(",");
	strictEqual(open, "4,5", "rows it could not store stay open");
	strictEqual(result.refused.map((r) => r.id).sort().join(","), "4,5");
});

await check("migration keeps a recorded legacy kind", async () => {
	const header = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink";
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n1\tteams-fact:release-host\t[endpoint:release-host] release host\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t\n`);
	const { migrateFacts } = await jiti.import("../cli/facts.ts");
	const { readTsv } = await jiti.import("../cli/ledger.ts");
	migrateFacts(store, readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")));
	strictEqual(readFacts(store)[0].kind, "endpoint");
	strictEqual(readFacts(store)[0].source, "digest Ops Ada 2026-11-13 09:00");

});

await check("migration refuses the default live directory", async () => {
	const { spawnSync } = await import("node:child_process");
	const script = new URL("../cli/migrate-facts.ts", import.meta.url);
	const result = spawnSync(process.execPath, ["--experimental-strip-types", script.pathname, "--dry-run"], { encoding: "utf8" });
	ok(result.status !== 0 && result.stderr.includes("--dir is required"), result.stderr);
});

await check("migrate-facts --dry-run reports the refusals and counts a real run gets", async () => {
	const { spawnSync } = await import("node:child_process");
	const script = new URL("../cli/migrate-facts.ts", import.meta.url);
	const header = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink";
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "facts.md"), "");
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n1\tteams-fact:host\trelease host is build-01\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t\n2\tteams-fact:db\tsource: the vendor docs\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\t\tOps Ada\t\n3\tteams-fact:old\tgone\t2026-11-13 09:00\tdigest\tteams-fact\tlog\tdone\t\tOps Ada\t\n`);
	const run = (...extra) => spawnSync(process.execPath, ["--no-warnings", "--experimental-strip-types", script.pathname, "--dir", process.env.WAYNE_INBOX_DIR, ...extra], { encoding: "utf8" });
	const dry = run("--dry-run");
	strictEqual(dry.stdout.trim(), "would write 1 facts and close 1 rows");
	ok(dry.status === 1 && /would refuse row 2, left open: its text would read back as facts.md metadata/.test(dry.stderr), dry.stderr);
	strictEqual(readFileSync(join(process.env.WAYNE_INBOX_DIR, "facts.md"), "utf8"), "", "a dry run writes nothing");
	const real = run();
	strictEqual(real.stdout.trim(), "wrote 1 facts and closed 1 rows");
	ok(real.status === 1 && /refused row 2, left open/.test(real.stderr), real.stderr);
});

await check("malformed keys and metadata-shaped text are rejected or round-trip", async () => {
	const mulberry32 = (seed) => () => {
		seed = Math.imul(seed ^ (seed >>> 15), seed | 1);
		seed ^= seed + Math.imul(seed ^ (seed >>> 7), seed | 61);
		return ((seed ^ (seed >>> 14)) >>> 0) / 4294967296;
	};
	const random = mulberry32(0x5eed);
	const pieces = ["a", "release", "a]b", "[kind", "## ", "source: ", "since: ", "superseded: ", "updated: ", "token:", "\u4e2d\u6587", "tab\there", "line\nbreak", "colon:inside", "dot.name", "under_score"];
	const pick = () => pieces[Math.floor(random() * pieces.length)];
	const value = () => Array.from({ length: 1 + Math.floor(random() * 3) }, pick).join(" ");
	const kinds = ["endpoint", "cred", "decision", "owed", "info"];
	for (let i = 0; i < 80; i++) {
		const kind = kinds[i % kinds.length];
		const key = value();
		const text = value();
		const source = value();
		let failed = false;
		try {
			await inbox(["fact", "--kind", kind, "--key", key, "--source", source, "--", text], store);
		} catch (error) {
			ok(error instanceof Error && /must be (one plain line|lowercase words)|never its value/.test(error.message), `${error}`);
			failed = true;
		}
		if (failed) continue;
		const stored = readFacts(store).find((fact) => fact.kind === kind && fact.key === key);
		ok(stored && stored.text === text.replace(/[\t\r\n]+/g, " ").trim() && stored.source === source.replace(/[\t\r\n]+/g, " ").trim(), `${kind}:${key} did not round-trip`);
		readFacts(store);
	}
});


await check("an identical fact refreshes its source without history", async () => {
	await inbox(["fact", "--kind", "decision", "--key", "deploy-window", "--source", "Ops Ada", "--", "Deploy after 18:00"], store);
	strictEqual(await inbox(["fact", "--kind", "decision", "--key", "deploy-window", "--source", "Ops Bo", "--", "Deploy after 18:00"], store), "unchanged decision:deploy-window");
	const [fact] = readFacts(store);
	strictEqual(fact.source, "Ops Bo");
	strictEqual(fact.superseded.length, 0);
});

await check("migration keeps a newer same-day fact and one kind", async () => {
	const { mkdirSync, writeFileSync: writeText } = await import("node:fs");
	await inbox(["fact", "--kind", "decision", "--key", "release-window", "--source", "digest", "--", "Release after 19:00"], store);
	const facts = join(process.env.WAYNE_INBOX_DIR, "facts.md");
	writeText(facts, readFileSync(facts, "utf8").replace(/since: [^\n]+/, "since: 2026-11-13\nupdated: 2026-11-13 12:00"));
	const header = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink";
	const row = "8\tteams-fact:release-window\tRelease after 09:00\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\twayne\t\t";
	writeText(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n${row}\n`);
	const { migrateFacts } = await jiti.import("../cli/facts.ts");
	const { readTsv } = await jiti.import("../cli/ledger.ts");
	migrateFacts(store, readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")));
	strictEqual(readFacts(store)[0].text, "Release after 19:00");
	strictEqual(readFacts(store)[0].superseded.length, 0);
	writeText(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n${row}\n9\tteams-fact:release-window\t[info:release-window] older mapping\t2026-11-13 08:00\tdigest\tteams-fact\tlog\topen\twayne\t\t\n`);
	migrateFacts(store, readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")));
	strictEqual(readFacts(store).map((fact) => `${fact.kind}:${fact.key}`).join(","), "decision:release-window");
	const before = readFileSync(facts, "utf8");
	const lock = join(process.env.WAYNE_INBOX_DIR, "ledger.tsv.lock");
	mkdirSync(lock);
	utimesSync(lock, new Date(), new Date());
	process.env.INBOX_LOCK_WAIT_MS = "0";
	try { migrateFacts(store, readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"))); ok(false, "migration ignored the held lock"); }
	catch (error) { ok(error instanceof Error && /held by another writer/.test(error.message), error instanceof Error ? error.message : error); }
	finally { delete process.env.INBOX_LOCK_WAIT_MS; }
	rmSync(lock, { recursive: true });
	strictEqual(readFileSync(facts, "utf8"), before);
});

await check("migration refuses a row whose fired then is still open", async () => {
	const header = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink";
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), `${header}\n7\tteams-fact:release-window\tRelease after 19:00\t2026-11-13 09:00\tdigest\tteams-fact\tlog\topen\twayne\t\t\n`);
	addThen(store, "7", "at:2099-01-01 00:00", "tell the team", undefined);
	const { readThens } = await jiti.import("../cli/thens.ts");
	const [armed] = readThens(store);
	armed.fired = "2026-11-13 09:10";
	writeFileSync(join(process.env.WAYNE_INBOX_DIR, "thens.json"), JSON.stringify([armed]));
	const { migrateFacts } = await jiti.import("../cli/facts.ts");
	try { migrateFacts(store, readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"))); ok(false, "migration archived a row with an open then"); }
	catch (error) { ok(error instanceof Error && /open then-actions/.test(error.message), error instanceof Error ? error.message : error); }
	strictEqual(readTsv(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv")).map((row) => row.id).join(","), "7");
});

const FIXTURE = [
	"## [info:expired]",
	"",
	"old token lives in vault-a",
	"",
	"source: digest",
	"since: 2026-01-01",
	"updated: 2026-01-01 10:00",
	"expires: 2026-06-01",
	"",
	"## [decision:window]",
	"",
	"Deploy after 20:00",
	"",
	"source: digest",
	"since: 2026-01-01",
	"updated: 2026-11-01 10:00",
	"expires: 2026-12-31",
	"superseded: Deploy after 19:00",
	"superseded: Deploy after 18:00",
	"",
	"## [info:plain]",
	"",
	"The build host is ci.example",
	"",
	"source: digest",
	"since: 2026-01-01",
	"updated: 2026-01-01 10:00",
	"",
	"",
].join("\n");

await check("prune moves expired facts and superseded lines to facts-archive.md", async () => {
	const dir = process.env.WAYNE_INBOX_DIR;
	const factsPath = join(dir, "facts.md");
	const archivePath = join(dir, "facts-archive.md");
	writeFileSync(factsPath, `${FIXTURE}\n\n`);

	const before = readFileSync(factsPath, "utf8");
	const dry = await inbox(["facts", "prune", "--dry-run", "--today", "2026-12-01"], store);
	strictEqual(readFileSync(factsPath, "utf8"), before);
	ok(!existsSync(archivePath));

	const out = await inbox(["facts", "prune", "--today", "2026-12-01"], store);
	const after = readFileSync(factsPath, "utf8");
	const expected = `facts: 3 entries / ${fileLines(before)} lines -> 2 entries / ${fileLines(after)} lines; archived 1 expired, 2 superseded lines`;
	strictEqual(dry, expected);
	strictEqual(out, expected);
	ok(fileLines(before) > fileLines(after), "padded input is counted before prune, not the normalized render");

	const live = readFacts(store);
	strictEqual(live.map((fact) => `${fact.kind}:${fact.key}`).join(","), "decision:window,info:plain");
	strictEqual(live[0].text, "Deploy after 20:00");
	strictEqual(live[0].expires, "2026-12-31");
	strictEqual(live[0].superseded.length, 0);
	strictEqual(live[1].text, "The build host is ci.example");
	strictEqual(live[1].superseded.length, 0);
	ok(!live.some((fact) => (fact.text + (fact.expires ?? "")).includes("expires:")));
	ok(!after.includes("superseded:"));

	const archive = readFileSync(archivePath, "utf8");
	ok(archive.includes("## [info:expired]"));
	ok(archive.includes("old token lives in vault-a"));
	ok(archive.includes("expires: 2026-06-01"));
	ok(archive.includes("## [decision:window]"));
	ok(archive.includes("superseded: Deploy after 19:00"));
	ok(archive.includes("superseded: Deploy after 18:00"));
	ok(!archive.includes("Deploy after 20:00"));

	const factsOnce = after;
	const archiveOnce = archive;
	const again = await inbox(["facts", "prune", "--today", "2026-12-01"], store);
	const onceLines = fileLines(factsOnce);
	strictEqual(again, `facts: 2 entries / ${onceLines} lines -> 2 entries / ${onceLines} lines; archived 0 expired, 0 superseded lines`);
	strictEqual(readFileSync(factsPath, "utf8"), factsOnce);
	strictEqual(readFileSync(archivePath, "utf8"), archiveOnce);

	strictEqual(await inbox(["fact", "--kind", "decision", "--key", "window", "--", "Deploy after 21:00"], store), "updated decision:window");
	const beforeMerge = readFileSync(factsPath, "utf8");
	const merged = await inbox(["facts", "prune", "--today", "2026-12-01"], store);
	const afterMerge = readFileSync(factsPath, "utf8");
	strictEqual(merged, `facts: 2 entries / ${fileLines(beforeMerge)} lines -> 2 entries / ${fileLines(afterMerge)} lines; archived 0 expired, 1 superseded lines`);
	const archiveMerged = readFileSync(archivePath, "utf8");
	const windowBlock = archiveMerged.split("## [").find((block) => block.startsWith("decision:window]"));
	ok(windowBlock, archiveMerged);
	ok(windowBlock.includes("superseded: Deploy after 20:00"));
	ok(windowBlock.includes("superseded: Deploy after 19:00"));
	ok(windowBlock.includes("superseded: Deploy after 18:00"));
	ok(windowBlock.indexOf("Deploy after 20:00") < windowBlock.indexOf("Deploy after 19:00"));
	ok(windowBlock.indexOf("Deploy after 19:00") < windowBlock.indexOf("Deploy after 18:00"));
	strictEqual(readFacts(store).find((fact) => fact.key === "window").expires, "2026-12-31");

	const factsFinal = afterMerge;
	const archiveFinal = archiveMerged;
	const dryAgain = await inbox(["facts", "prune", "--dry-run", "--today", "2026-12-01"], store);
	const finalLines = fileLines(factsFinal);
	strictEqual(dryAgain, `facts: 2 entries / ${finalLines} lines -> 2 entries / ${finalLines} lines; archived 0 expired, 0 superseded lines`);
	strictEqual(readFileSync(factsPath, "utf8"), factsFinal);
	strictEqual(readFileSync(archivePath, "utf8"), archiveFinal);
});

await check("a bad --expires value is refused", async () => {
	const bad = /(?:expires|today) must be (?:YYYY-MM-DD|a real date)/;
	await rejects(() => inbox(["fact", "--kind", "info", "--key", "bad", "--expires", "2026-13-40", "--", "nope"], store), bad);
	await rejects(() => inbox(["fact", "--kind", "info", "--key", "bad", "--expires", "never", "--", "nope"], store), bad);
	strictEqual(readFacts(store).length, 0);
});

await check("upsert without expires keeps an existing expires", async () => {
	strictEqual(await inbox(["fact", "--kind", "info", "--key", "ttl", "--expires", "2026-12-31", "--", "v1"], store), "added info:ttl");
	strictEqual(await inbox(["fact", "--kind", "info", "--key", "ttl", "--", "v2"], store), "updated info:ttl");
	const [fact] = readFacts(store);
	strictEqual(fact.text, "v2");
	strictEqual(fact.expires, "2026-12-31");
	strictEqual(fact.superseded.join("|"), "v1");
	ok(!fact.text.includes("expires:"));
});

await check("prune keeps a repeated superseded line when history cycles", async () => {
	const factsPath = join(process.env.WAYNE_INBOX_DIR, "facts.md");
	const archivePath = join(process.env.WAYNE_INBOX_DIR, "facts-archive.md");
	writeFileSync(factsPath, [
		"## [info:cycle]",
		"",
		"A",
		"",
		"source: digest",
		"since: 2026-01-01",
		"updated: 2026-01-01 10:00",
		"",
		"",
	].join("\n"));
	await inbox(["fact", "--kind", "info", "--key", "cycle", "--", "B"], store);
	await inbox(["facts", "prune", "--today", "2026-12-01"], store);
	await inbox(["fact", "--kind", "info", "--key", "cycle", "--", "A"], store);
	await inbox(["facts", "prune", "--today", "2026-12-01"], store);
	const archive = readFileSync(archivePath, "utf8");
	const block = archive.split("## [").find((part) => part.startsWith("info:cycle]"));
	ok(block, archive);
	const lines = block.split("\n").filter((line) => line.startsWith("superseded: ")).map((line) => line.slice(12));
	deepStrictEqual(lines, ["B", "A"]);
	const live = readFacts(store).find((fact) => fact.key === "cycle");
	strictEqual(live.text, "A");
	strictEqual(live.superseded.length, 0);
});

await check("prune of an expired fact replaces a history-only archive heading whole", async () => {
	const factsPath = join(process.env.WAYNE_INBOX_DIR, "facts.md");
	const archivePath = join(process.env.WAYNE_INBOX_DIR, "facts-archive.md");
	writeFileSync(factsPath, [
		"## [info:ttl]",
		"",
		"live v2",
		"",
		"source: first",
		"since: 2026-01-01",
		"updated: 2026-02-01 10:00",
		"expires: 2026-12-31",
		"superseded: live v1",
		"",
		"",
	].join("\n"));
	await inbox(["facts", "prune", "--today", "2026-06-01"], store);
	writeFileSync(factsPath, [
		"## [info:ttl]",
		"",
		"final v3",
		"",
		"source: last",
		"since: 2026-01-01",
		"updated: 2026-11-01 10:00",
		"expires: 2026-06-01",
		"",
		"",
	].join("\n"));
	await inbox(["facts", "prune", "--today", "2026-12-01"], store);
	const archive = readFileSync(archivePath, "utf8");
	const block = archive.split("## [").find((part) => part.startsWith("info:ttl]"));
	ok(block, archive);
	ok(/^info:ttl]\n\nfinal v3\n/.test(block), block);
	ok(block.includes("source: last"));
	ok(block.includes("updated: 2026-11-01 10:00"));
	ok(block.includes("expires: 2026-06-01"));
	deepStrictEqual(block.split("\n").filter((line) => line.startsWith("superseded: ")).map((line) => line.slice(12)), ["live v1"]);
	ok(!block.includes("live v2"));
	strictEqual(readFacts(store).length, 0);
});

await check("prune of a re-expired fact keeps the previous archived text", async () => {
	const factsPath = join(process.env.WAYNE_INBOX_DIR, "facts.md");
	const archivePath = join(process.env.WAYNE_INBOX_DIR, "facts-archive.md");
	writeFileSync(factsPath, [
		"## [info:again]",
		"",
		"first body",
		"",
		"source: one",
		"since: 2026-01-01",
		"updated: 2026-01-01 10:00",
		"expires: 2026-06-01",
		"",
		"",
	].join("\n"));
	await inbox(["facts", "prune", "--today", "2026-12-01"], store);
	writeFileSync(factsPath, [
		"## [info:again]",
		"",
		"second body",
		"",
		"source: two",
		"since: 2026-01-01",
		"updated: 2026-11-01 10:00",
		"expires: 2026-06-01",
		"",
		"",
	].join("\n"));
	await inbox(["facts", "prune", "--today", "2026-12-01"], store);
	const archive = readFileSync(archivePath, "utf8");
	const block = archive.split("## [").find((part) => part.startsWith("info:again]"));
	ok(block, archive);
	ok(/^info:again]\n\nsecond body\n/.test(block), block);
	deepStrictEqual(block.split("\n").filter((line) => line.startsWith("superseded: ")).map((line) => line.slice(12)), ["first body"]);
	ok(block.includes("source: two"));
	strictEqual(readFacts(store).length, 0);
});

if (failed) process.exit(1);
