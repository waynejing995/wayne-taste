/**
 * The package's offline tests.
 *
 *   node tests/run.mjs        # npm test
 *
 * Needs `npm install` in this directory, and pi installed (see tests/host.mjs).
 */
import { existsSync } from "node:fs";
import { groups, runGroup } from "./groups.mjs";

let failed = 0;
for (const group of groups) {
	const { label, script, local } = group;
	if (local && !existsSync(script)) {
		console.log(`SKIP  ${label}: not in this checkout`);
		continue;
	}
	const r = runGroup(group);
	const ok = r.status === 0;
	if (!ok) failed++;
	console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
	if (!ok) console.log(`${r.stdout}${r.stderr}`);
}
console.log(failed === 0 ? "\nall green" : `\n${failed} group(s) failed`);
process.exit(failed === 0 ? 0 : 1);
