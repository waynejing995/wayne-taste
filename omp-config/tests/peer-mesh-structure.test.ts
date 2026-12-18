import { describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as path from "node:path";

const ROOT = path.resolve(import.meta.dir, "..");
const PROTOCOL_CONSTANTS = [
	"PROTOCOL_VERSION", "MAX_TEXT_BYTES", "HEARTBEAT_MS", "LEASE_MS", "BACKOFF_MIN_MS",
	"BACKOFF_MAX_MS", "QUEUE_TTL_MS", "RETAIN_MS", "SEND_TIMEOUT_MS", "DEFAULT_MAX_HOPS",
	"HISTORY_DEFAULT_LIMIT", "HISTORY_MAX_LIMIT",
];

function source(file: string): string {
	return fs.readFileSync(path.join(ROOT, file), "utf8");
}

describe("U35: peer mesh protocol single source of truth", () => {
	test("hub, store and extension import protocol types and constants", () => {
		for (const file of ["peer-mesh/hub.ts", "peer-mesh/store.ts", "extensions/peer-mesh.ts"]) {
			const text = source(file);
			expect(text).toContain(file.endsWith("peer-mesh.ts") ? "../peer-mesh/protocol.ts" : "./protocol.ts");
		}
	});

	test("protocol frame fields and constants are not redeclared", () => {
		for (const file of ["peer-mesh/hub.ts", "peer-mesh/store.ts", "extensions/peer-mesh.ts"]) {
			const text = source(file);
			expect(text).not.toMatch(/\b(?:type|interface)\s+\w+[^{}]*\{[^{}]*\bt\s*:/s);
			for (const name of PROTOCOL_CONSTANTS) {
				expect(text).not.toMatch(new RegExp(`\\b(?:const|let)\\s+${name}\\b`));
			}
		}
	});
});
