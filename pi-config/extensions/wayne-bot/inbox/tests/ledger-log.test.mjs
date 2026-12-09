import { deepStrictEqual, strictEqual } from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createJiti } from "../../tests/host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { inbox } = await jiti.import("../cli/main.ts");
const { addEvent, formatTsv, recordDirect } = await jiti.import("../cli/ledger.ts");
const { openStore } = await jiti.import("../cli/store.ts");
const { live, archived, reseed } = await import("./rows.mjs");
let failed = 0;
async function check(label, fn) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "inbox-ledger-log-"));
	const store = openStore(dir);
	try {
		await fn(dir, store);
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}
const rows = (dir, name) => (name === "archive.tsv" ? archived(dir) : live(dir));

await check("classified and direct logs archive and deduplicate across both files", (dir, store) => {
	fs.writeFileSync(path.join(dir, "rules.yaml"), 'github:\n  "*":\n    - action: log\n      tag: merged\n');
	const existing = { id: "9", key: "existing", subject: "work", action: "do", state: "open" };
	reseed(dir, { ledger: formatTsv([existing]) });
	const event = { source: "github", place: "repo", key: "pr:1", subject: "merged", note: "kept" };
	strictEqual(addEvent(store, { source: "github", place: "repo", key: "existing", subject: "duplicate" }), "seen 9 ");
	strictEqual(addEvent(store, event), "log 10 merged");
	strictEqual(addEvent(store, event), "seen 10 merged");
	strictEqual(recordDirect(store, "direct", "log", "item", "subject", "test", "note"), "log 11 direct");
	strictEqual(recordDirect(store, "direct", "log", "item", "subject", "test"), "seen 11 direct");
	deepStrictEqual(rows(dir, "ledger.tsv").map((r) => r.id), ["9"]);
	strictEqual(recordDirect(store, "merged", "log", "archive-seed", "subject", "test"), "log 12 merged");
	strictEqual(addEvent(store, { ...event, key: "merged:archive-seed" }), "seen 12 merged");
	deepStrictEqual(rows(dir, "archive.tsv").map(({ id, key, state, note }) => [id, key, state, note]), [["10", "pr:1", "done", "kept"], ["11", "direct:item", "done", "note"], ["12", "merged:archive-seed", "done", ""]]);
});

await check("compact previews and archives only live log rows", async (dir, store) => {
	const seeded = [
		{ id: "1", key: "one", tag: "merge", action: "log", state: "open", note: "one note" },
		{ id: "2", key: "two", tag: "work", action: "do", state: "open" },
		{ id: "3", key: "three", tag: "merge", action: "log", state: "claimed", note: "three note" },
		{ id: "4", key: "four", tag: "review", action: "log", state: "open", note: "four note" },
	];
	const seededArchive = [{ id: "5", key: "old", tag: "old", action: "do", state: "done" }];
	reseed(dir, { ledger: formatTsv(seeded), archive: formatTsv(seededArchive) });
	const preview = await inbox(["compact"], store);
	strictEqual(preview, "ledger: 4 live rows -> 1\nmerge: 2\nreview: 1");
	deepStrictEqual(rows(dir, "ledger.tsv").map((r) => r.id), ["1", "2", "3", "4"]);
	deepStrictEqual(rows(dir, "archive.tsv").map((r) => r.id), ["5"]);
	strictEqual(await inbox(["compact", "--apply"], store), preview);
	deepStrictEqual(rows(dir, "ledger.tsv").map((r) => r.id), ["2"]);
	deepStrictEqual(rows(dir, "archive.tsv").map(({ id, state, note }) => [id, state, note]), [["5", "done", ""], ["1", "done", "one note"], ["3", "done", "three note"], ["4", "done", "four note"]]);
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
