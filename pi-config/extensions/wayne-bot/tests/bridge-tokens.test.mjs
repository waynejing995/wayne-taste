/**
 * U1, U2: the coordinator token store — hash files, host match, revoke, loose-mode ignore.
 *
 * State lives under a mkdtemp root that HOME and WAYNE_BOTS_DIR point at; nothing touches ~/.wayne.
 */
import { createHash } from "node:crypto";
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "./host.mjs";

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-bridge-tokens-"));
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
mkdirSync(process.env.HOME, { recursive: true });

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { HOST_NAME, TokenStoreError, hostForToken, revokeToken, scanTokens, storeTokenHash, tokenDir } =
	await jiti.import("../remote/tokens.ts");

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

const root = process.env.WAYNE_BOTS_DIR;

function mode(path) {
	return statSync(path).mode & 0o777;
}

try {
	await check("U1: store, match, revoke, and reject a bad host", () => {
		const t = "trace-token";
		const file = storeTokenHash("trace-srdc", t, root);
		strictEqual(file, join(root, "bridge", "tokens", "trace-srdc.sha256"));
		strictEqual(tokenDir(root), join(root, "bridge", "tokens"));
		strictEqual(mode(file), 0o600);
		strictEqual(mode(tokenDir(root)), 0o700);
		const hex = createHash("sha256").update(t).digest("hex");
		strictEqual(readFileSync(file, "utf8"), `${hex}\n`);
		strictEqual(hex.length, 64);
		strictEqual(hostForToken(t, root), "trace-srdc");
		strictEqual(hostForToken("x", root), undefined);

		const other = "ci-token";
		storeTokenHash("ci-box", other, root);
		strictEqual(hostForToken(other, root), "ci-box");
		strictEqual(hostForToken(t, root), "trace-srdc");

		strictEqual(revokeToken("trace-srdc", root), true);
		strictEqual(revokeToken("trace-srdc", root), false);
		strictEqual(hostForToken(t, root), undefined);
		strictEqual(hostForToken(other, root), "ci-box");

		throws(() => storeTokenHash("bad host", t, root), TokenStoreError);
		ok(HOST_NAME.test("trace-srdc"));
		ok(!HOST_NAME.test("bad host"));
	});

	await check("U2: a loose hash is ignored and a non-hex file is skipped", () => {
		const t = "trace-token-2";
		const loose = storeTokenHash("trace-srdc", t, root);
		chmodSync(loose, 0o644);
		const warnings = [];
		strictEqual(hostForToken(t, root, (line) => warnings.push(line)), undefined);
		deepStrictEqual(warnings, ["token file trace-srdc.sha256 has mode 644; ignored"]);

		const other = "ci-token-2";
		storeTokenHash("ci-box", other, root);
		strictEqual(hostForToken(other, root, (line) => warnings.push(line)), "ci-box");

		writeFileSync(join(tokenDir(root), "junk.sha256"), "not-hex\n", { mode: 0o600 });
		const scan = scanTokens(root);
		deepStrictEqual(scan.hosts, ["ci-box"]);
		deepStrictEqual(scan.loose, [{ host: "trace-srdc", mode: 0o644 }]);
		strictEqual(scanTokens(join(tmp, "missing")).hosts.length, 0);
		strictEqual(scanTokens(join(tmp, "missing")).loose.length, 0);
	});
} finally {
	rmSync(tmp, { recursive: true, force: true });
}

process.exit(failed ? 1 : 0);
