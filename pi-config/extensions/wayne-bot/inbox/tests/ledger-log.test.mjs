import { deepStrictEqual, strictEqual } from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti } from "../../tests/host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../cli/main.ts");
const { addEvent, formatTsv, readTsv, recordDirect } = await jiti.import("../cli/ledger.ts");
let failed = 0;
async function check(label, fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-ledger-log-"));
	const old = process.env.WAYNE_INBOX_DIR;
	process.env.WAYNE_INBOX_DIR = dir;
	try {
		await fn(dir);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		if (old === undefined) delete process.env.WAYNE_INBOX_DIR;
		else process.env.WAYNE_INBOX_DIR = old;
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
const rows = (dir, name) => readTsv(path.join(dir, name));

await check("classified and direct logs archive and deduplicate across both files", (dir) => {
	fs.writeFileSync(path.join(dir, "rules.yaml"), 'github:\n  "*":\n    - action: log\n      tag: merged\n');
	const live = { id: "9", key: "existing", subject: "work", action: "do", state: "open" };
	fs.writeFileSync(path.join(dir, "ledger.tsv"), formatTsv([live]));
	const before = fs.readFileSync(path.join(dir, "ledger.tsv"), "utf8");
	const event = { source: "github", place: "repo", key: "pr:1", subject: "merged", note: "kept" };
	strictEqual(addEvent({ source: "github", place: "repo", key: "existing", subject: "duplicate" }), "seen 9 ");
	strictEqual(addEvent(event), "log 10 merged");
	strictEqual(addEvent(event), "seen 10 merged");
	strictEqual(recordDirect("direct", "log", "item", "subject", "test", "note"), "log 11 direct");
	strictEqual(recordDirect("direct", "log", "item", "subject", "test"), "seen 11 direct");
	strictEqual(fs.readFileSync(path.join(dir, "ledger.tsv"), "utf8"), before);
	strictEqual(recordDirect("merged", "log", "archive-seed", "subject", "test"), "log 12 merged");
	strictEqual(addEvent({ ...event, key: "merged:archive-seed" }), "seen 12 merged");
	deepStrictEqual(rows(dir, "archive.tsv").map(({ id, key, state, note }) => [id, key, state, note]), [["10", "pr:1", "done", "kept"], ["11", "direct:item", "done", "note"], ["12", "merged:archive-seed", "done", ""]]);
});

await check("compact previews and archives only live log rows", async (dir) => {
	const live = [
		{ id: "1", key: "one", tag: "merge", action: "log", state: "open", note: "one note" },
		{ id: "2", key: "two", tag: "work", action: "do", state: "open" },
		{ id: "3", key: "three", tag: "merge", action: "log", state: "claimed", note: "three note" },
		{ id: "4", key: "four", tag: "review", action: "log", state: "open", note: "four note" },
	];
	const archive = [{ id: "5", key: "old", tag: "old", action: "do", state: "done" }];
	fs.writeFileSync(path.join(dir, "ledger.tsv"), formatTsv(live));
	fs.writeFileSync(path.join(dir, "archive.tsv"), formatTsv(archive));
	const ledgerBefore = fs.readFileSync(path.join(dir, "ledger.tsv"), "utf8");
	const archiveBefore = fs.readFileSync(path.join(dir, "archive.tsv"), "utf8");
	const preview = await inbox(["compact"]);
	strictEqual(preview, "ledger: 4 live rows -> 1\nmerge: 2\nreview: 1");
	strictEqual(fs.readFileSync(path.join(dir, "ledger.tsv"), "utf8"), ledgerBefore);
	strictEqual(fs.readFileSync(path.join(dir, "archive.tsv"), "utf8"), archiveBefore);
	strictEqual(await inbox(["compact", "--apply"]), preview);
	deepStrictEqual(rows(dir, "ledger.tsv").map((r) => r.id), ["2"]);
	deepStrictEqual(rows(dir, "archive.tsv").map(({ id, state, note }) => [id, state, note]), [["5", "done", ""], ["1", "done", "one note"], ["3", "done", "three note"], ["4", "done", "four note"]]);
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
