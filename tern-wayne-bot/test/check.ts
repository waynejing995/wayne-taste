// Runs every test/*.test.luau through test/run.ts. Exit 1 on any ERR, FAIL or COMPILE
// line or a non-zero exit code.
import { readdirSync } from "fs";
import { join } from "path";

const dir = import.meta.dir;
const files = readdirSync(dir)
	.filter((f) => f.endsWith(".test.luau"))
	.sort();

let failed = 0;
for (const f of files) {
	const proc = Bun.spawnSync(["bun", join(dir, "run.ts"), join(dir, f)], { cwd: join(dir, "..") });
	const out = proc.stdout.toString() + proc.stderr.toString();
	const bad = out.split("\n").filter((l) => /^(ERR|FAIL|COMPILE)/.test(l));
	if (bad.length > 0 || proc.exitCode !== 0) {
		failed++;
		console.log(`FAIL ${f}\n${out}`);
	} else {
		console.log(`ok ${f}`);
	}
}
process.exit(failed > 0 ? 1 : 0);