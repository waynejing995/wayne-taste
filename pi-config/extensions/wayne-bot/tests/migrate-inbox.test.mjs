/**
 * U29-U33, U39: `bot migrate-inbox` — the plan/dry-run, the move (sha256, split, keeps, repoint,
 * manifest), every refusal, rollback from the current state, and the byte-equal round trip.
 *
 * State lives under mkdtemp dirs; runs under `unshare -rn` so the abstract-socket leases are this test's own.
 *   unshare -rn node tests/migrate-inbox.test.mjs
 */
import { ok, rejects, strictEqual, deepStrictEqual } from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { live, archived } from "../inbox/tests/rows.mjs";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { migrateInbox, rollbackInbox } = await jiti.import("../bots/migrate-inbox.ts");
const { bot: botCli } = await jiti.import("../bots/cli.ts");
// The frozen Wave 1 code builds the legacy inbox.sqlite these tests migrate; the Wave 2 import reads it.
const wave1 = await jiti.import("../inbox/tests/fixtures/wave1-db.ts");
const { openStore } = await jiti.import("../inbox/cli/store.ts");
const { openSqlite } = await jiti.import("../inbox/cli/sqlite.ts");
const { InboxError, parseYaml, recordDirect } = await jiti.import("../inbox/cli/ledger.ts");
const { getCursor } = await jiti.import("../state/cursors.ts");
const { withRead } = await jiti.import("../state/db.ts");
const { tombstoneLine } = await jiti.import("../state/legacy-import.ts");
const { runStates } = await jiti.import("../state/schedule.ts");
const { listThens } = await jiti.import("../state/thens.ts");
const { listAgentWatches, listPrWatches } = await jiti.import("../state/watches.ts");

const EXT_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));
const HOOK = join(EXT_ROOT, "bin", "strip-types.mjs");
const LEDGER_URL = pathToFileURL(join(EXT_ROOT, "inbox", "cli", "ledger.ts")).href;
const STORE_URL = pathToFileURL(join(EXT_ROOT, "inbox", "cli", "store.ts")).href;
const SQLITE_URL = pathToFileURL(join(EXT_ROOT, "inbox", "cli", "sqlite.ts")).href;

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

const LEDGER_HEADER = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink\n";
const RULES = `github:
  example-org/example-repo:
    - when: { event: review }
      tag: pr-review
      action: notify
    - action: ignore

# Scheduled jobs. Written by \`inbox schedule add\`; run by the bot's heartbeat.
schedule:
  - name: github-prs
    action:
      kind: shell
      argv: [watch-prs.sh]
    enabled: true
    quiet: true
    every: 5
# Teams watches to resume in a new session. Written by the m365 extension on every start, stop and interval change.
teams_watch:
  chats:
    - chat_id: "19:meeting_x"
      label: Team chat

# Agent sessions to watch (inbox agent add/close; the probe reads this list).
agent_watch:
  - session: abc
    place: trace
`;

const botYaml = (slug, name, inbox, enabled = true) =>
	`id: id-${slug}\nname: ${JSON.stringify(name)}\ninbox: ${JSON.stringify(inbox)}\nenabled: ${enabled}\n`;

/** alfred and the disabled default profile wayne share $T/legacy; trace-dev and engai-trial-support own theirs. */
function buildFixture() {
	const tmp = mkdtempSync(join(tmpdir(), "wb-mig-"));
	const root = join(tmp, "bots");
	const legacy = join(tmp, "legacy");
	mkdirSync(join(legacy, "cursors"), { recursive: true });
	mkdirSync(join(legacy, "bin"), { recursive: true });
	for (const [slug, name, enabled] of [["alfred", "Alfred", true], ["wayne", "Wayne", false]]) {
		mkdirSync(join(root, slug), { recursive: true });
		writeFileSync(join(root, slug, "bot.yaml"), botYaml(slug, name, legacy, enabled));
	}
	for (const slug of ["trace-dev", "engai-trial-support"]) {
		const inbox = join(root, slug, "inbox");
		mkdirSync(inbox, { recursive: true });
		writeFileSync(join(inbox, "rules.yaml"), "schedule: []\n");
		writeFileSync(join(root, slug, "bot.yaml"), botYaml(slug, slug, inbox));
	}
	writeFileSync(join(legacy, "bin", "trace-prod"), "#!/bin/sh\necho trace-prod\n");
	writeFileSync(join(legacy, "agent-events.jsonl"), '{"event":"x"}\n');
	writeFileSync(join(legacy, "cursors", "teams-x.json"), '{"ts":1}\n');
	writeFileSync(join(legacy, "cursors", "trace-monitor.posted.json"), '{"posted":[]}\n');
	writeFileSync(join(legacy, "cursors", "github-prs.since"), "2026-12-01T00:00:00Z\n");
	writeFileSync(join(legacy, "ledger.tsv"), `${LEDGER_HEADER}1\tk1\ts1\t2026-12-07 09:00\tgithub\tpr-review\tnotify\topen\t\tn1\t\n`);
	writeFileSync(join(legacy, "archive.tsv"), LEDGER_HEADER);
	writeFileSync(join(legacy, "thens.json"), "[]\n");
	writeFileSync(join(legacy, "facts.md"), "# Facts\n");
	writeFileSync(join(legacy, "card-note.md"), "# Card note\n");
	writeFileSync(join(legacy, "personal-channel-note.md"), "# Personal channel\n");
	writeFileSync(join(legacy, "retro-queue.md"), "# Retro queue\n");
	writeFileSync(join(legacy, "rules.yaml.pre-x"), "github: {}\n");
	writeFileSync(join(legacy, ".ledger.lock"), "0\n");
	writeFileSync(join(legacy, "rules.yaml"), RULES);
	return { tmp, root, legacy };
}

/** Every file under `dir` as [relpath, sha256] pairs, comparable with deepStrictEqual. */
function tree(dir) {
	const out = [];
	const walk = (d, prefix) => {
		for (const e of readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
			if (e.isDirectory()) walk(join(d, e.name), `${prefix}${e.name}/`);
			else out.push([`${prefix}${e.name}`, createHash("sha256").update(readFileSync(join(d, e.name))).digest("hex")]);
		}
	};
	walk(dir, "");
	return out;
}

const sha = (p) => createHash("sha256").update(readFileSync(p)).digest("hex");
const isRefusal = (re) => (e) => e instanceof InboxError && re.test(e.message);

await check("U29: dry run lists the plan (ledger move, rules split, card-note copy, bin keep, teams cursor keep, alfred+wayne) and writes nothing", async () => {
	const { tmp, root, legacy } = buildFixture();
	try {
		const before = tree(tmp);
		const out = await migrateInbox("alfred", { root, dryRun: true });
		deepStrictEqual(tree(tmp), before, "dry run must not write a byte");
		for (const re of [/move\s+ledger\.tsv/, /split\s+rules\.yaml/, /copy\s+card-note\.md/, /keep\s+bin\b/, /keep\s+cursors\/teams-x\.json/, /skip\s+\.ledger\.lock/])
			ok(re.test(out), `${re} not in:\n${out}`);
		ok(out.includes("profiles to repoint: alfred, wayne"), out);
		ok(out.includes("refusals: none"), out);
		// The same plan through the CLI, whose parser takes the flags.
		process.env.WAYNE_BOTS_DIR = root;
		try {
			const cliOut = await botCli(["migrate-inbox", "alfred", "--dry-run"]);
			ok(/move\s+ledger\.tsv/.test(cliOut), cliOut);
			ok(cliOut.includes(`migrate alfred: ${join(legacy)}`), cliOut);
		} finally {
			delete process.env.WAYNE_BOTS_DIR;
		}
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U30: a run imports and fences first, moves bot state + .migrated backups, splits rules.yaml, copies card-note.md, keeps m365/host/sibling files, repoints both profiles and writes the manifest", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	try {
		const before = tree(tmp);
		const traceDevBefore = tree(join(root, "trace-dev"));
		const engaiBefore = tree(join(root, "engai-trial-support"));
		const binBefore = tree(join(legacy, "bin"));
		await migrateInbox("alfred", { root });
		// imported & fenced sources: tombstones + .migrated backups sha256-equal to pre-import files at target, gone from legacy
		for (const f of ["ledger.tsv", "archive.tsv", "thens.json", "cursors/github-prs.since"]) {
			const was = before.find(([p]) => p === `legacy/${f}`);
			ok(was, `fixture must hold ${f}`);
			strictEqual(readFileSync(join(target, f), "utf8"), `${tombstoneLine(f.split("/").pop())}\n`, `${f} must be tombstoned at target`);
			strictEqual(sha(join(target, `${f}.migrated`)), was[1], `${f}.migrated must be byte-equal at the target`);
			ok(!existsSync(join(legacy, f)), `${f} must be gone from the legacy dir`);
			ok(!existsSync(join(legacy, `${f}.migrated`)), `${f}.migrated must be gone from the legacy dir`);
		}
		// facts.md: plain moved file, sha256-equal at target
		strictEqual(sha(join(target, "facts.md")), before.find(([p]) => p === "legacy/facts.md")[1]);
		ok(!existsSync(join(legacy, "facts.md")));
		// rules.yaml.migrated holds original RULES; rules.yaml is split without agent_watch or teams_watch
		strictEqual(sha(join(target, "rules.yaml.migrated")), before.find(([p]) => p === "legacy/rules.yaml")[1]);
		ok(!existsSync(join(legacy, "rules.yaml.migrated")));
		const legacyRules = parseYaml(readFileSync(join(legacy, "rules.yaml"), "utf8"));
		deepStrictEqual(Object.keys(legacyRules), ["teams_watch"], "the legacy half must parse to only teams_watch");
		const targetRules = parseYaml(readFileSync(join(target, "rules.yaml"), "utf8"));
		for (const k of ["github", "schedule"]) ok(targetRules[k], `target rules must keep ${k}`);
		ok(!("agent_watch" in targetRules), "agent_watch must have been imported out of rules.yaml");
		ok(!("teams_watch" in targetRules), "target rules must not hold teams_watch");
		// card-note.md in both
		ok(existsSync(join(legacy, "card-note.md")) && existsSync(join(target, "card-note.md")), "card-note.md in both");
		strictEqual(sha(join(target, "card-note.md")), sha(join(legacy, "card-note.md")));
		// keeps byte-equal
		deepStrictEqual(tree(join(legacy, "bin")), binBefore);
		for (const f of ["agent-events.jsonl", "personal-channel-note.md", "retro-queue.md", "rules.yaml.pre-x", "cursors/teams-x.json", "cursors/trace-monitor.posted.json"])
			strictEqual(sha(join(legacy, f)), before.find(([p]) => p === `legacy/${f}`)[1], `${f} must stay byte-equal`);
		deepStrictEqual(tree(join(root, "trace-dev")), traceDevBefore, "trace-dev untouched");
		deepStrictEqual(tree(join(root, "engai-trial-support")), engaiBefore, "engai-trial-support untouched");
		// profiles repointed, every other byte kept
		for (const slug of ["alfred", "wayne"]) {
			const text = readFileSync(join(root, slug, "bot.yaml"), "utf8");
			strictEqual((text.match(/^inbox:.*$/m) ?? [])[0], `inbox: ${JSON.stringify(target)}`, text);
			strictEqual((text.match(/^id:.*$/m) ?? [])[0], `id: id-${slug}`, text);
			strictEqual((text.match(/^enabled:.*$/m) ?? [])[0], `enabled: ${slug === "wayne" ? "false" : "true"}`, text);
		}
		// the manifest (equal owners -> no rekey)
		const backups = readdirSync(join(root, "alfred", "migration-backups"));
		strictEqual(backups.length, 1);
		const manifest = JSON.parse(readFileSync(join(root, "alfred", "migration-backups", backups[0], "manifest.json"), "utf8"));
		strictEqual(manifest.version, 1);
		strictEqual(manifest.source, legacy);
		strictEqual(manifest.target, target);
		strictEqual(manifest.rekey, undefined);
		deepStrictEqual(manifest.profiles.map((p) => p.slug), ["alfred", "wayne"]);
		strictEqual(manifest.profiles[0].inbox_line, `inbox: ${JSON.stringify(legacy)}`);
		const paths = manifest.entries.map((e) => e.path);
		for (const f of ["ledger.tsv", "ledger.tsv.migrated", "archive.tsv", "archive.tsv.migrated", "thens.json", "thens.json.migrated", "facts.md", "cursors/github-prs.since", "cursors/github-prs.since.migrated", "rules.yaml", "rules.yaml.migrated", "card-note.md"])
			ok(paths.includes(f), `${f} must be in the manifest`);
		strictEqual(manifest.entries.find((e) => e.path === "rules.yaml").cls, "split");
		ok(Number.isInteger(manifest.rules_split.offset), "rules_split.offset");
		strictEqual(manifest.rules_split.target_sha256, sha(join(target, "rules.yaml")), "rules_split.target_sha256");
		deepStrictEqual(live(openStore(target, "alfred", root)).map((r) => r.key), ["k1"]);
		strictEqual(listAgentWatches(openStore(target, "alfred", root)).length, 1);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

const refusalCases = [
	["the target is not empty", (f) => {
		mkdirSync(join(f.root, "alfred", "inbox"), { recursive: true });
		writeFileSync(join(f.root, "alfred", "inbox", "x"), "x");
	}, /exists and is not empty/, { to: undefined }],
	["--to is the source", null, /is the source inbox/, { to: "__source__" }],
	["the source has no rules.yaml", (f) => rmSync(join(f.legacy, "rules.yaml")), /no rules\.yaml/, { to: undefined }],
	["an entry is unclassified", (f) => writeFileSync(join(f.legacy, "weird.txt"), "x"), /unclassified entry weird\.txt/, { to: undefined }],
	["rules.yaml has invalid YAML in the teams_watch block", (f) => writeFileSync(join(f.legacy, "rules.yaml"), "schedule: []\nteams_watch:\n  chats: [unclosed\n"), /rules\.yaml/, { to: undefined }],
];
for (const [label, prepare, re, opt] of refusalCases) {
	await check(`U31: refuses when ${label}, changing nothing`, async () => {
		const f = buildFixture();
		try {
			prepare?.(f);
			const before = tree(f.tmp);
			const to = opt.to === "__source__" ? f.legacy : opt.to;
			await rejects(() => migrateInbox("alfred", { root: f.root, to }), isRefusal(re));
			deepStrictEqual(tree(f.tmp), before, "a refusal must change nothing");
		} finally {
			rmSync(f.tmp, { recursive: true, force: true });
		}
	});
}

await check("U31: refuses while a live process holds the home lease of the source, changing nothing", async () => {
	const { tmp, root, legacy } = buildFixture();
	const { claim } = await jiti.import("pi-ext-m365/lease");
	let lease;
	try {
		const res = await claim({
			chatId: `wayne-inbox:${legacy}`,
			label: "test holder",
			pid: process.pid,
			sessionId: "test-session",
			cwd: process.cwd(),
			since: new Date().toISOString(),
		});
		ok("lease" in res, "the test must hold the lease");
		lease = res.lease;
		const before = tree(tmp);
		await rejects(() => migrateInbox("alfred", { root }), isRefusal(new RegExp(`lease wayne-inbox:${legacy} held by`)));
		deepStrictEqual(tree(tmp), before, "a refusal must change nothing");
	} finally {
		lease?.close();
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U32: rollback brings a row written after the cutover back and restores the profiles", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	try {
		const ledgerBefore = sha(join(legacy, "ledger.tsv"));
		const archiveBefore = sha(join(legacy, "archive.tsv"));
		const thensBefore = sha(join(legacy, "thens.json"));
		const cursorBefore = sha(join(legacy, "cursors", "github-prs.since"));
		const rulesBefore = sha(join(legacy, "rules.yaml"));
		const importedFiles = new Set([
			"ledger.tsv",
			"archive.tsv",
			"thens.json",
			"ledger.tsv.migrated",
			"archive.tsv.migrated",
			"thens.json.migrated",
			"cursors/github-prs.since",
			"cursors/github-prs.since.migrated",
			"rules.yaml",
			"rules.yaml.migrated",
			"inbox.sqlite",
			"inbox.sqlite-wal",
			"inbox.sqlite-shm",
		]);
		const preOther = tree(legacy).filter(([p]) => !importedFiles.has(p));
		await migrateInbox("alfred", { root });
		recordDirect(openStore(target, "alfred", root), "pr-review", "notify", "k9", "s9", "github", "n9");
		const out = await rollbackInbox("alfred", { root });
		ok(out.includes("rolled back"), out);
		deepStrictEqual(live(openStore(legacy, "alfred", root)).map((r) => r.key), ["k1", "pr-review:k9"]);
		deepStrictEqual(archived(openStore(legacy, "alfred", root)), []);
		strictEqual(getCursor(openStore(legacy, "alfred", root), "github-prs-seed"), "2026-12-01T00:00:00Z");
		strictEqual(listAgentWatches(openStore(legacy, "alfred", root)).length, 1);
		strictEqual(sha(join(legacy, "ledger.tsv.migrated")), ledgerBefore);
		strictEqual(sha(join(legacy, "archive.tsv.migrated")), archiveBefore);
		strictEqual(sha(join(legacy, "thens.json.migrated")), thensBefore);
		strictEqual(sha(join(legacy, "rules.yaml.migrated")), rulesBefore);
		strictEqual(readFileSync(join(legacy, "thens.json"), "utf8"), `${tombstoneLine("thens.json")}\n`);
		strictEqual(readFileSync(join(legacy, "cursors", "github-prs.since"), "utf8"), `${tombstoneLine("github-prs.since")}\n`);
		strictEqual(sha(join(legacy, "cursors", "github-prs.since.migrated")), cursorBefore);
		deepStrictEqual(Object.keys(parseYaml(readFileSync(join(legacy, "rules.yaml"), "utf8"))).sort(), ["github", "schedule", "teams_watch"]);
		deepStrictEqual(tree(legacy).filter(([p]) => !importedFiles.has(p)), preOther);
		// profiles point at the legacy dir again
		for (const slug of ["alfred", "wayne"]) {
			const text = readFileSync(join(root, slug, "bot.yaml"), "utf8");
			strictEqual((text.match(/^inbox:.*$/m) ?? [])[0], `inbox: ${JSON.stringify(legacy)}`, text);
		}
		// the backup is kept and marked, the target dir is gone
		const backups = readdirSync(join(root, "alfred", "migration-backups"));
		strictEqual(backups.length, 1);
		const manifest = JSON.parse(readFileSync(join(root, "alfred", "migration-backups", backups[0], "manifest.json"), "utf8"));
		ok(manifest.rolled_back_at, "rolled_back_at must be set");
		ok(!existsSync(target), "the target dir must be gone");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U21: a Wave 1 inbox.sqlite with un-checkpointed WAL frames imports both rows, migrates with its tombstones, and rolls back post-cutover rows", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	try {
		// The Wave 1 code builds the legacy database: WAL mode, TSV tombstones, .migrated links.
		deepStrictEqual(wave1.readLive(openStore(legacy, "alfred", root)).map((r) => r.key), ["k1"]);
		// Write an un-checkpointed WAL frame in a child that SIGKILLs itself without closing SQLite.
		await new Promise((resolve, reject) => {
			const code = `const { openSqlite } = await import(${JSON.stringify(SQLITE_URL)});
const d = openSqlite(process.argv[1]);
d.exec("PRAGMA journal_mode=WAL");
d.exec("PRAGMA wal_autocheckpoint=0");
d.exec("INSERT INTO rows (id, key, subject, first_seen, source, tag, action, state, owner, note, link, archived, archive_seq) VALUES (2, 'k2', 'uncheckpointed', '2026-12-08 09:00', 'github', 'pr-review', 'notify', 'open', 'wayne', 'wal-frame', '', 0, NULL)");
process.kill(process.pid, "SIGKILL");`;
			const child = spawn(process.execPath, ["--no-warnings", "--import", HOOK, "--input-type=module", "-e", code, join(legacy, "inbox.sqlite")], {
				env: { ...process.env, WAYNE_BOTS_DIR: root },
				stdio: ["ignore", "pipe", "pipe"],
			});
			let stderr = "";
			child.stderr.on("data", (d) => (stderr += d));
			child.on("error", reject);
			child.on("close", (status, signal) => {
				if (signal === "SIGKILL") resolve();
				else reject(new Error(`expected SIGKILL, got status=${status} signal=${signal}: ${stderr}`));
			});
		});
		ok(existsSync(join(legacy, "inbox.sqlite-wal")) && statSync(join(legacy, "inbox.sqlite-wal")).size > 0, "un-checkpointed WAL must exist before the import");

		// The bot's first access imports the database: it folds the WAL, reads both rows and fences the file.
		deepStrictEqual(live(openStore(legacy, "alfred", root)).map((r) => r.key), ["k1", "k2"]);
		ok(!existsSync(join(legacy, "inbox.sqlite-wal")) && !existsSync(join(legacy, "inbox.sqlite-shm")), "the import must fold and remove the legacy sidecars");
		strictEqual(readFileSync(join(legacy, "inbox.sqlite"), "utf8"), "# moved to wayne-bot.sqlite (see inbox.sqlite.migrated)\n");

		await migrateInbox("alfred", { root });
		for (const f of ["inbox.sqlite", "inbox.sqlite.migrated", "ledger.tsv.migrated", "archive.tsv.migrated", "ledger.tsv", "archive.tsv"]) {
			ok(existsSync(join(target, f)), `${f} must be at target`);
			ok(!existsSync(join(legacy, f)), `${f} must be gone from legacy`);
		}
		ok(!existsSync(join(legacy, "inbox.sqlite-wal")) && !existsSync(join(legacy, "inbox.sqlite-shm")), "sidecars must not remain in legacy");
		deepStrictEqual(live(openStore(target, "alfred", root)).map((r) => r.key), ["k1", "k2"]);

		recordDirect(openStore(target, "alfred", root), "pr-review", "do", "k3", "post-cutover", "github");
		await rollbackInbox("alfred", { root });
		ok(!existsSync(target), "target dir must be gone after rollback");
		deepStrictEqual(live(openStore(legacy, "alfred", root)).map((r) => r.key), ["k1", "k2", "pr-review:k3"]);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U22: a second connection held open on the Wave 1 inbox.sqlite makes the bot's import refuse naming it, changing nothing", async () => {
	const { tmp, root, legacy } = buildFixture();
	const prevWait = process.env.INBOX_LOCK_WAIT_MS;
	process.env.INBOX_LOCK_WAIT_MS = "100";
	let conn;
	try {
		wave1.readLive(openStore(legacy, "alfred", root));
		conn = openSqlite(join(legacy, "inbox.sqlite"));
		conn.exec("BEGIN");
		conn.prepare("SELECT count(*) AS n FROM rows").get();
		const before = tree(legacy);
		let thrown;
		try {
			live(openStore(legacy, "alfred", root));
		} catch (e) {
			thrown = e;
		}
		ok(thrown instanceof InboxError && thrown.message.includes("open in another process"), `expected the import refusal, got ${thrown}`);
		ok(thrown.message.includes(join(legacy, "inbox.sqlite")), thrown.message);
		deepStrictEqual(tree(legacy), before, "a refusal must change no legacy file");
	} finally {
		conn?.exec("ROLLBACK");
		conn?.close();
		if (prevWait === undefined) delete process.env.INBOX_LOCK_WAIT_MS;
		else process.env.INBOX_LOCK_WAIT_MS = prevWait;
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U34: a child recordDirect started while migration runs lands in the shared partition; the moved target reads it and the source gets no WAL", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	let childDone;
	try {
		wave1.readLive(openStore(legacy, "alfred", root));
		recordDirect(openStore(legacy, "alfred", root), "pr-review", "do", "k2", "before move", "github");
		await migrateInbox("alfred", {
			root,
			afterDetach: () => {
				const code = `const { openStore } = await import(${JSON.stringify(STORE_URL)});
const { recordDirect } = await import(${JSON.stringify(LEDGER_URL)});
try {
	console.log("OK:" + recordDirect(openStore(process.argv[1], "alfred", process.argv[2]), "pr-review", "do", "k-during", "during move", "github"));
} catch (e) {
	console.log("ERR:" + e.message);
}`;
				const child = spawn(process.execPath, ["--no-warnings", "--import", HOOK, "--input-type=module", "-e", code, legacy, root], {
					env: { ...process.env, WAYNE_BOTS_DIR: root, INBOX_LOCK_WAIT_MS: "5000" },
					stdio: ["ignore", "pipe", "pipe"],
				});
				let stdout = "";
				let stderr = "";
				child.stdout.on("data", (d) => (stdout += d));
				child.stderr.on("data", (d) => (stderr += d));
				childDone = new Promise((resolve, reject) => {
					child.on("error", reject);
					child.on("close", (status) => resolve({ status, stdout, stderr }));
				});
			},
		});
		const res = await childDone;
		strictEqual(res.status, 0, res.stderr);
		ok(res.stdout.startsWith("OK:"), `child output: stdout=${res.stdout} stderr=${res.stderr}`);
		// Rows are partitioned by bot slug in the shared database, so the target and the source path read one set.
		deepStrictEqual(live(openStore(target, "alfred", root)).map((r) => r.key), ["k1", "pr-review:k2", "pr-review:k-during"]);
		ok(!existsSync(join(legacy, "inbox.sqlite-wal")) && !existsSync(join(legacy, "inbox.sqlite-shm")), "no sidecar may appear in the source dir");
	} finally {
		await childDone?.catch(() => {});
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U33: rollback refuses when a moved file reappeared in the legacy dir, changing nothing", async () => {
	const { tmp, root, legacy } = buildFixture();
	try {
		await migrateInbox("alfred", { root });
		writeFileSync(join(legacy, "ledger.tsv"), LEDGER_HEADER);
		const before = tree(tmp);
		await rejects(() => rollbackInbox("alfred", { root }), isRefusal(/ledger\.tsv already exists in/));
		deepStrictEqual(tree(tmp), before, "a refusal must change nothing");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U39: migrate then rollback with no write in between restores every byte", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	try {
		const rulesBefore = readFileSync(join(legacy, "rules.yaml"), "utf8");
		const yamlBefore = {
			alfred: readFileSync(join(root, "alfred", "bot.yaml"), "utf8"),
			wayne: readFileSync(join(root, "wayne", "bot.yaml"), "utf8"),
		};
		await migrateInbox("alfred", { root });
		// after the migrate: the legacy half is exactly the header + block; the target has no teams_watch
		const half = readFileSync(join(legacy, "rules.yaml"), "utf8");
		ok(half.startsWith("# Teams watches"), half);
		deepStrictEqual(Object.keys(parseYaml(half)), ["teams_watch"], "the legacy half must hold only teams_watch");
		const targetRulesText = readFileSync(join(target, "rules.yaml"), "utf8");
		ok(!("teams_watch" in parseYaml(targetRulesText)), "the target must not hold teams_watch");
		ok(targetRulesText.includes("# Scheduled jobs."), targetRulesText);
		await rollbackInbox("alfred", { root });
		strictEqual(readFileSync(join(legacy, "rules.yaml.migrated"), "utf8"), rulesBefore, "rules.yaml.migrated must preserve pre-import bytes");
		strictEqual(readFileSync(join(root, "alfred", "bot.yaml"), "utf8"), yamlBefore.alfred);
		strictEqual(readFileSync(join(root, "wayne", "bot.yaml"), "utf8"), yamlBefore.wayne);
		// Second migrate + rollback on already-imported dir restores every byte identically
		const importedLegacyBefore = tree(legacy);
		const importedRulesBefore = readFileSync(join(legacy, "rules.yaml"), "utf8");
		await migrateInbox("alfred", { root });
		await rollbackInbox("alfred", { root });
		strictEqual(readFileSync(join(legacy, "rules.yaml"), "utf8"), importedRulesBefore, "rules.yaml must be byte-equal");
		deepStrictEqual(tree(legacy), importedLegacyBefore, "every source byte must be restored");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U39b: line-start back-off when the text after the teams_watch block starts with '# T'", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	const rules = `schedule:
  - name: github-prs
    every: 5
# Teams watches to resume in a new session. Written by the m365 extension on every start, stop and interval change.
teams_watch:
  chats:
    - chat_id: "19:meeting_x"
      label: Team chat
# Tracked repos.
github:
  example-org/example-repo:
    - action: ignore
`;
	try {
		writeFileSync(join(legacy, "rules.yaml"), rules);
		await migrateInbox("alfred", { root });
		const half = readFileSync(join(legacy, "rules.yaml"), "utf8");
		ok(half.startsWith("# Teams watches"), half);
		deepStrictEqual(Object.keys(parseYaml(half)), ["teams_watch"], "the legacy half must hold only teams_watch");
		const targetRulesText = readFileSync(join(target, "rules.yaml"), "utf8");
		ok(!("teams_watch" in parseYaml(targetRulesText)), "the target must not hold teams_watch");
		ok(targetRulesText.includes("# Tracked repos."), targetRulesText);
		await rollbackInbox("alfred", { root });
		strictEqual(readFileSync(join(legacy, "rules.yaml"), "utf8"), rules, "rules.yaml must be byte-equal");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U30 (I9): migrate a bot off a shared imported dir re-keys its partition and moves static files; --rollback re-keys back", async () => {
	const tmp = mkdtempSync(join(tmpdir(), "wb-mig-rekey-"));
	const root = join(tmp, "bots");
	const wayneInbox = join(root, "wayne", "inbox");
	const alfredInbox = join(root, "alfred", "inbox");
	mkdirSync(join(wayneInbox, "cursors"), { recursive: true });
	mkdirSync(join(root, "alfred"), { recursive: true });
	// Both disabled and sharing wayne's inbox -> old owner is wayne; after moving to alfred/inbox, new owner is alfred.
	writeFileSync(join(root, "wayne", "bot.yaml"), botYaml("wayne", "Wayne", wayneInbox, false));
	writeFileSync(join(root, "alfred", "bot.yaml"), botYaml("alfred", "Alfred", wayneInbox, false));
	writeFileSync(join(wayneInbox, "ledger.tsv"), `${LEDGER_HEADER}1\tk1\ts1\t2026-12-07 09:00\tgithub\tpr-review\tnotify\topen\t\tn1\t\n`);
	writeFileSync(join(wayneInbox, "archive.tsv"), `${LEDGER_HEADER}2\tk2\ts2\t2026-12-07 08:00\tgithub\tpr-review\tlog\tdone\t\tn2\t\n`);
	writeFileSync(join(wayneInbox, "thens.json"), `${JSON.stringify([{ row: "1", n: 1, when: "pr-merged:org/repo#77", action: "announce", added: "2026-12-07 09:00", after: 2 }], null, 1)}\n`);
	writeFileSync(join(wayneInbox, "cursors", "github.json"), JSON.stringify({ version: 1, prs: { "org/repo": "2026-12-07T00:00:00Z" }, events: {} }));
	writeFileSync(join(wayneInbox, "cursors", "session-push.id"), "2\n");
	writeFileSync(join(wayneInbox, "facts.md"), "# Facts\n");
	writeFileSync(join(wayneInbox, "card-note.md"), "# Card note\n");
	writeFileSync(join(wayneInbox, "rules.yaml"), `github:
  org/repo:
    - when: { number: 77, event: review, actor: auto-review }
      action: do
      tag: pr-review
      owner: coord
    - when: { number: 77, event: check, state: [FAILURE, TIMED_OUT, CANCELLED] }
      action: do
      tag: ci-failed
      owner: coord
    - when: { number: 77, event: merged }
      action: log
      tag: pr-merged
    - action: ignore
schedule:
  - name: daily
    action: { kind: shell, argv: ["true"] }
    every: 60
    fires: 3
teams_watch:
  chats:
    - chat_id: "19:meeting_x"
      label: Team chat
agent_watch:
  - name: worker1
    mux: tern
    host: local
    pane: p1
`);
	try {
		// Import under old owner (wayne) before migrating.
		const wayneStore = openStore(wayneInbox, "wayne", root);
		deepStrictEqual(live(wayneStore).map((r) => r.key), ["k1"]);
		strictEqual(listPrWatches(wayneStore).length, 1);

		const out = await migrateInbox("alfred", { root });
		ok(out.includes("rekeyed wayne -> alfred"), out);
		// Static files moved, rules split, tombstones + .migrated moved
		ok(existsSync(join(alfredInbox, "facts.md")));
		ok(existsSync(join(alfredInbox, "rules.yaml.migrated")));
		ok(!existsSync(join(wayneInbox, "facts.md")));
		ok(!existsSync(join(wayneInbox, "rules.yaml.migrated")));
		const backups = readdirSync(join(root, "alfred", "migration-backups"));
		const manifest = JSON.parse(readFileSync(join(root, "alfred", "migration-backups", backups[0], "manifest.json"), "utf8"));
		deepStrictEqual(manifest.rekey, { from: "wayne", to: "alfred" });

		// Partition re-keyed to alfred across all bot-scoped tables; 0 rows remain under wayne.
		const alfredStore = openStore(alfredInbox, "alfred", root);
		deepStrictEqual(live(alfredStore).map((r) => r.key), ["k1"]);
		deepStrictEqual(archived(alfredStore).map((r) => r.key), ["k2"]);
		strictEqual(listThens(alfredStore).length, 1);
		strictEqual(getCursor(alfredStore, "session-push"), 2);
		strictEqual(listAgentWatches(alfredStore).length, 1);
		strictEqual(listPrWatches(alfredStore).length, 1);
		strictEqual(runStates(alfredStore).get("daily")?.fires, 3);
		const wayneLeft = withRead(root, 0, (db) => Number(db.prepare("SELECT count(*) AS n FROM inbox_rows WHERE bot_slug = 'wayne'").get().n));
		strictEqual(wayneLeft, 0);

		// Write a post-cutover row under alfred, then rollback and verify everything re-keys back to wayne.
		recordDirect(alfredStore, "pr-review", "do", "k-post", "post cutover", "github");
		const rbOut = await rollbackInbox("alfred", { root });
		ok(rbOut.includes("rekeyed alfred -> wayne"), rbOut);
		deepStrictEqual(live(wayneStore).map((r) => r.key), ["k1", "pr-review:k-post"]);
		strictEqual(listThens(wayneStore).length, 1);
		strictEqual(listAgentWatches(wayneStore).length, 1);
		strictEqual(listPrWatches(wayneStore).length, 1);
		strictEqual(runStates(wayneStore).get("daily")?.fires, 3);
		const alfredLeft = withRead(root, 0, (db) => Number(db.prepare("SELECT count(*) AS n FROM inbox_rows WHERE bot_slug = 'alfred'").get().n));
		strictEqual(alfredLeft, 0);
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("S4: rollback moves back post-cutover bot-owned entries (cursors/github.json and facts-archive.md) not in manifest", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	try {
		await migrateInbox("alfred", { root });
		const ghCursor = '{"repos":{}}\n';
		const factsArch = "# Archived facts\n";
		writeFileSync(join(target, "cursors", "github.json"), ghCursor);
		writeFileSync(join(target, "facts-archive.md"), factsArch);
		const out = await rollbackInbox("alfred", { root });
		ok(out.includes("cursors/github.json"), out);
		ok(out.includes("facts-archive.md"), out);
		strictEqual(readFileSync(join(legacy, "cursors", "github.json"), "utf8"), ghCursor);
		strictEqual(readFileSync(join(legacy, "facts-archive.md"), "utf8"), factsArch);
		ok(!existsSync(target), "target dir must be removed when only bot-owned entries remained");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("S4: rollback preflight refuses on destination conflict for post-cutover target entries, changing nothing", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	try {
		await migrateInbox("alfred", { root });
		writeFileSync(join(target, "cursors", "github.json"), '{"repos":{"a":"1"}}\n');
		mkdirSync(join(legacy, "cursors"), { recursive: true });
		writeFileSync(join(legacy, "cursors", "github.json"), '{"repos":{}}\n');
		const before = tree(tmp);
		await rejects(() => rollbackInbox("alfred", { root }), isRefusal(/cursors\/github\.json already exists in/));
		deepStrictEqual(tree(tmp), before, "a refusal must change nothing");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("S4: broken bot.yaml (listBots error entry) is a refusal on both migrate and rollback, changing nothing", async () => {
	const { tmp, root } = buildFixture();
	try {
		const broken = join(root, "wayne", "bot.yaml");
		const origWayne = readFileSync(broken, "utf8");
		writeFileSync(broken, "id: [unclosed\n");
		const beforeMig = tree(tmp);
		const dry = await migrateInbox("alfred", { root, dryRun: true });
		ok(dry.includes(`refusal: ${broken}:`), dry);
		await rejects(() => migrateInbox("alfred", { root }), isRefusal(/bot\.yaml:/));
		deepStrictEqual(tree(tmp), beforeMig, "migrate refusal must change nothing");

		writeFileSync(broken, origWayne);
		await migrateInbox("alfred", { root });
		writeFileSync(broken, "id: [unclosed\n");
		const beforeRb = tree(tmp);
		await rejects(() => rollbackInbox("alfred", { root }), isRefusal(/bot\.yaml:/));
		deepStrictEqual(tree(tmp), beforeRb, "rollback refusal must change nothing");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("U30: a rules.yaml with no teams_watch block moves whole, the manifest has no rules_split, and rollback restores it", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	const rules = readFileSync(join(legacy, "rules.yaml"), "utf8").replace(/\n# Teams watches[\s\S]*?\nagent_watch:/, "\nagent_watch:");
	try {
		ok(!/^teams_watch:/m.test(rules), "the fixture must hold no teams_watch key");
		writeFileSync(join(legacy, "rules.yaml"), rules);
		await migrateInbox("alfred", { root });
		ok(!existsSync(join(legacy, "rules.yaml")), "the plain move must take rules.yaml out of the legacy dir");
		const moved = readFileSync(join(target, "rules.yaml"), "utf8");
		ok(!/^teams_watch:/m.test(moved), "the moved file is the whole document, not a teams half");
		ok(moved.includes("github:"), moved);
		const [backup] = readdirSync(join(root, "alfred", "migration-backups"));
		const manifest = JSON.parse(readFileSync(join(root, "alfred", "migration-backups", backup, "manifest.json"), "utf8"));
		strictEqual(manifest.rules_split, undefined, "a move writes no rules_split");
		strictEqual(manifest.entries.find((e) => e.path === "rules.yaml").cls, "move");
		await rollbackInbox("alfred", { root });
		strictEqual(readFileSync(join(legacy, "rules.yaml"), "utf8"), moved, "rollback restores the unsplit file");
		ok(!existsSync(join(target, "rules.yaml")), "rollback takes the moved file back");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

await check("D26: a heal's rules.yaml.stray-* copy and cursors/*.stray-* rewrite migrate with the bot's data, plan as moves on --dry-run, and roll back", async () => {
	const { tmp, root, legacy } = buildFixture();
	const target = join(root, "alfred", "inbox");
	const strayRules = "rules.yaml.stray-20261210T000000";
	const strayCursor = "agent-events.json.stray-20261210T000000";
	try {
		// What a D26 heal leaves beside the database: an older build refilled rules.yaml with agent_watch, and rewrote a fenced cursor.
		writeFileSync(join(legacy, strayRules), RULES);
		writeFileSync(join(legacy, "cursors", strayCursor), '{"ts":1}\n');
		const rulesSha = sha(join(legacy, strayRules));
		const cursorSha = sha(join(legacy, "cursors", strayCursor));
		const before = tree(tmp);
		const dry = await migrateInbox("alfred", { root, dryRun: true });
		ok(new RegExp(`move\\s+${strayRules.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(dry), dry);
		ok(new RegExp(`move\\s+cursors/${strayCursor.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`).test(dry), dry);
		ok(dry.includes("refusals: none"), dry);
		deepStrictEqual(tree(tmp), before, "dry run must not write a byte");
		await migrateInbox("alfred", { root });
		strictEqual(sha(join(target, strayRules)), rulesSha, "the stray rules copy lands with the bot's data");
		strictEqual(sha(join(target, "cursors", strayCursor)), cursorSha, "the stray cursor lands with the bot's cursors");
		ok(!existsSync(join(legacy, strayRules)), "the stray rules copy must be gone from the legacy dir");
		ok(!existsSync(join(legacy, "cursors", strayCursor)), "the stray cursor must be gone from the legacy dir");
		const [backup] = readdirSync(join(root, "alfred", "migration-backups"));
		const manifest = JSON.parse(readFileSync(join(root, "alfred", "migration-backups", backup, "manifest.json"), "utf8"));
		strictEqual(manifest.entries.find((e) => e.path === strayRules).cls, "move");
		strictEqual(manifest.entries.find((e) => e.path === `cursors/${strayCursor}`).cls, "move");
		await rollbackInbox("alfred", { root });
		strictEqual(sha(join(legacy, strayRules)), rulesSha, "rollback restores the stray rules copy to the legacy dir");
		strictEqual(sha(join(legacy, "cursors", strayCursor)), cursorSha, "rollback restores the stray cursor to the legacy dir");
	} finally {
		rmSync(tmp, { recursive: true, force: true });
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
