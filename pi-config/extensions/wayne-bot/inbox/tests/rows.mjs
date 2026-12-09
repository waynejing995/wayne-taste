/**
 * Row reads for tests after the TSV cutover. `reseed` puts an inbox back to unimported TSV text.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createJiti } from "../../tests/host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { readLive, readArchive } = await jiti.import("../cli/db.ts");
const { openStore } = await jiti.import("../cli/store.ts");

export const live = (dir) => readLive(openStore(dir, "alfred"));
export const archived = (dir) => readArchive(openStore(dir, "alfred"));

/** Drop the imported database and its backups, then write the given TSV text so the next open imports it. */
export function reseed(dir, { ledger, archive } = {}) {
	for (const name of ["inbox.sqlite", "inbox.sqlite-wal", "inbox.sqlite-shm", "ledger.tsv.migrated", "archive.tsv.migrated"])
		fs.rmSync(path.join(dir, name), { force: true });
	if (ledger !== undefined) fs.writeFileSync(path.join(dir, "ledger.tsv"), ledger);
	if (archive !== undefined) fs.writeFileSync(path.join(dir, "archive.tsv"), archive);
}
