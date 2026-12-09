/**
 * Row reads for tests after the TSV cutover. `reseed` puts an inbox back to unimported TSV text: it drops the
 * legacy per-inbox database and its backups, and the state database under the store's own bots root, so the next
 * open imports the fresh TSVs again. The root comes from the store the test built, never from a guess: guessing
 * it would land on another test's database, or on the live ~/.wayne/bots.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { createJiti } from "../../tests/host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { readLive, readArchive } = await jiti.import("../../state/rows.ts");
const { stateDbPath } = await jiti.import("../../state/db.ts");

export const live = (store) => readLive(store);
export const archived = (store) => readArchive(store);

/** Drop the imported databases and their backups, then write the given TSV text so the next open imports it. */
export function reseed(store, { ledger, archive } = {}) {
	for (const name of ["inbox.sqlite", "inbox.sqlite-wal", "inbox.sqlite-shm", "ledger.tsv.migrated", "archive.tsv.migrated"])
		fs.rmSync(store.file(name), { force: true });
	// The import record and the imported rows live in the state database under the store's bots root; without
	// dropping it the fence would reject the fresh TSV bytes as written after the import.
	for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(`${stateDbPath(store.root)}${suffix}`, { force: true });
	if (ledger !== undefined) fs.writeFileSync(store.file("ledger.tsv"), ledger);
	if (archive !== undefined) fs.writeFileSync(store.file("archive.tsv"), archive);
}
