/**
 * Move open teams-fact ledger rows into facts.md and close those rows.
 *
 * Usage: node --experimental-strip-types inbox/cli/migrate-facts.ts --bot <slug> --dir DIR [--dry-run]
 * The bots root is $WAYNE_BOTS_DIR (~/.wayne/bots by default); run it against a copied bots root, the way the
 * copied inbox is used. Archived facts are not migrated. Do not point --dir at the live inbox until the checkout is applied.
 */
import * as path from "node:path";
import { readLive } from "../../state/rows.ts";
import { migrateFacts, planMigration } from "./facts.ts";
import { openStore } from "./store.ts";

const args = process.argv.slice(2);
const dirIndex = args.indexOf("--dir");
const dir = dirIndex >= 0 ? args[dirIndex + 1] : undefined;
if (!dir) throw new Error("--dir is required; point it at a copy, not the live inbox");
const botIndex = args.indexOf("--bot");
const slug = botIndex >= 0 ? args[botIndex + 1] : undefined;
if (!slug) throw new Error("--bot is required: the slug of the bot that owns --dir");

const store = openStore(path.resolve(dir), slug);
const openFacts = readLive(store).filter((row) => row.tag === "teams-fact");
const dry = args.includes("--dry-run");
const result = dry ? planMigration(store, openFacts) : migrateFacts(store, openFacts);
console.log(`${dry ? "would write" : "wrote"} ${result.written} facts and ${dry ? "close" : "closed"} ${result.closed.length} rows`);
for (const r of result.refused) console.error(`${dry ? "would refuse" : "refused"} row ${r.id}, left open: ${r.reason}`);
if (result.refused.length) process.exitCode = 1;
