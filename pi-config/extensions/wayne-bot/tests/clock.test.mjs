/**
 * U27: Clock gap classification (classifyGap) and Heartbeat 1-hour status display + warn logging.
 */
import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import { createJiti } from "./host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { classifyGap } = await jiti.import("../bots/clock.ts");
const { Heartbeat } = await jiti.import("../bots/heartbeat.ts");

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

await check("U27: classifyGap table (stall, suspend, wall-back, normal, boundary 45s)", () => {
	const base = { wall: 1_000_000, mono: 500_000 };
	deepStrictEqual(classifyGap(base, { wall: base.wall + 60_000, mono: base.mono + 60_000 }), { kind: "stall", seconds: 60 });
	deepStrictEqual(classifyGap(base, { wall: base.wall + 300_000, mono: base.mono + 15_000 }), { kind: "suspend", seconds: 300 });
	deepStrictEqual(classifyGap(base, { wall: base.wall - 10_000, mono: base.mono + 15_000 }), { kind: "wall-back", seconds: 10 });
	strictEqual(classifyGap(base, { wall: base.wall + 15_000, mono: base.mono + 15_000 }), undefined);
	strictEqual(classifyGap(base, { wall: base.wall + 45_000, mono: base.mono + 45_000 }), undefined);
	// Precedence: wall-back beats suspend/stall even if mono jumped too
	deepStrictEqual(classifyGap(base, { wall: base.wall - 5_000, mono: base.mono + 90_000 }), { kind: "wall-back", seconds: 5 });
	// Precedence: suspend beats stall when both >45s and |dWall - dMono| > 20s
	deepStrictEqual(classifyGap(base, { wall: base.wall + 120_000, mono: base.mono + 60_000 }), { kind: "suspend", seconds: 120 });
});

await check("U27: detected gap shows in status part for 1h (59m present, 61m gone) and logs warn", () => {
	let wall = 1_700_000_000_000;
	let mono = 10_000;
	const statuses = [];
	const warns = [];
	const origWarn = console.warn;
	console.warn = (...args) => warns.push(args.map(String).join(" "));
	try {
		const hb = new Heartbeat({
			bots: () => [],
			claim: async () => ({ owner: "other" }),
			host: () => {
				throw new Error("unexpected host");
			},
			now: () => ({ wall, mono }),
			status: (line) => statuses.push(line),
			setInterval: () => 1,
			clearInterval: () => {},
		});

		// Tick 1: baseline, no gap
		hb.tick("timer");
		ok(!statuses.at(-1)?.includes("gap "), statuses.at(-1));
		strictEqual(warns.length, 0);

		// Tick 2: +60s stall
		wall += 60_000;
		mono += 60_000;
		hb.tick("timer");
		ok(statuses.at(-1)?.includes("gap 60s"), `expected gap 60s, got ${statuses.at(-1)}`);
		strictEqual(warns.length, 1);
		ok(warns[0].includes("stall") && warns[0].includes("60"), warns[0]);

		// Advance in 30s steps up to 59m (no new gap triggered): gap 60s stays visible
		for (let m = 0; m < 118; m++) {
			wall += 30_000;
			mono += 30_000;
			hb.tick("timer");
		}
		ok(statuses.at(-1)?.includes("gap 60s"), `expected gap 60s at 59m, got ${statuses.at(-1)}`);

		// Advance 2 more minutes (past 61m): gap 60s is cleared
		for (let m = 0; m < 4; m++) {
			wall += 30_000;
			mono += 30_000;
			hb.tick("timer");
		}
		ok(!statuses.at(-1)?.includes("gap 60s"), `expected gap 60s gone at 61m, got ${statuses.at(-1)}`);
		strictEqual(warns.length, 1);
	} finally {
		console.warn = origWarn;
	}
});

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
