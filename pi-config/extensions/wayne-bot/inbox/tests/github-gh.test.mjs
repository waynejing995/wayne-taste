/**
 * Tests for gh runner, redaction, and the versioned GitHub cursor file (U1-U4, E4).
 *
 *   node inbox/tests/github-gh.test.mjs
 */
import { deepStrictEqual, match, ok, rejects, strictEqual, throws } from "node:assert/strict";
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { createJiti } from "../../tests/host.mjs";

const jiti = createJiti(import.meta.url, { interopDefault: true });
const { redact } = await jiti.import("../cli/github/redact.ts");
const { GH_TIMEOUT_MS, ghJson, realGh } = await jiti.import("../cli/github/gh.ts");
const { readCursor, writeCursor } = await jiti.import("../cli/github/cursor.ts");
const { getCursor } = await jiti.import("../../state/cursors.ts");
const { InboxError } = await jiti.import("../cli/ledger.ts");
const { openStore } = await jiti.import("../cli/store.ts");

let failed = 0;

async function check(label, fn) {
	const dir = mkdtempSync(join(tmpdir(), "inbox-gh-"));
	try {
		await fn(dir, openStore(dir, "alfred", join(dir, "bots")));
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

// U1 + E4: fake exec exits 1 with secrets in stderr -> redacted InboxError
await check("U1: ghJson redacts tokens, Bearer, JWT, and token= in failing stderr", async () => {
	const ghp = "ghp_1234567890abcdefghijklmnop";
	const pat = "github_pat_1234567890_abcdefghijklmnop";
	const bearer = "Bearer abcSecretBearerValue";
	const jwt = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3OCJ9.sig1234567890";
	const kv = "token=xyzSecretValue";
	const fakeExec = async () => ({
		code: 1,
		stdout: "",
		stderr: ` auth failed: ${ghp} ${pat} ${bearer} ${jwt} ${kv}\n`,
	});

	let caught;
	try {
		await ghJson(fakeExec, ["pr", "list"]);
	} catch (e) {
		caught = e;
	}
	ok(caught instanceof InboxError, "expected InboxError");
	ok(caught.message.includes("gh pr failed (exit 1)"), `unexpected message: ${caught.message}`);
	for (const secret of [ghp, pat, "abcSecretBearerValue", jwt, "xyzSecretValue"]) {
		ok(!caught.message.includes(secret), `secret leaked in error: ${caught.message}`);
	}
	ok(caught.message.includes("«redacted»"), "expected «redacted» mask");
});

await check("redact covers all orca token and key-value patterns", () => {
	const bareEyj = "eyJabcdefghijklmnopqr";
	const zeroA = "0.A" + "x".repeat(42);
	const sample = [
		`gho_${"a".repeat(22)}`,
		`ghs_${"b".repeat(22)}`,
		bareEyj,
		zeroA,
		'authorization: "Basic dXNlcjpwYXNz"',
		"access_token=myAccess123",
		"refresh_token=myRefresh123",
		"id_token=myId123",
		"client_secret=myClient123",
		"secret=mySecret123",
		"password=myPass123",
	].join(" ");
	const out = redact(sample);
	for (const leak of ["a".repeat(22), "b".repeat(22), bareEyj, zeroA, "dXNlcjpwYXNz", "myAccess123", "myRefresh123", "myId123", "myClient123", "mySecret123", "myPass123"]) {
		ok(!out.includes(leak), `leak remained: ${leak} -> ${out}`);
	}
});

// U2: realGh timeout kills stub process + non-JSON stdout + ENOENT
await check("U2: realGh kills hanging stub after timeoutMs and ghJson throws redacted errors", async (dir) => {
	strictEqual(GH_TIMEOUT_MS, 30_000);
	const binDir = join(dir, "bin");
	mkdirSync(binDir, { recursive: true });
	const ghStub = join(binDir, "gh");
	writeFileSync(ghStub, "#!/bin/sh\nsleep 5\n");
	chmodSync(ghStub, 0o755);

	const oldPath = process.env.PATH;
	process.env.PATH = `${binDir}${delimiter}${oldPath ?? ""}`;
	try {
		const t0 = Date.now();
		await rejects(
			() => ghJson(realGh, ["pr", "list"], 200),
			(err) => {
				ok(err instanceof InboxError, "expected InboxError");
				match(err.message, /gh pr failed \(exit 124\): timed out after 200 ms/);
				return true;
			},
		);
		const elapsed = Date.now() - t0;
		ok(elapsed < 2000, `timeout took too long: ${elapsed} ms`);
	} finally {
		process.env.PATH = oldPath;
	}

	// Non-JSON stdout -> InboxError with first 200 chars, redacted
	const secret = "ghp_secretTokenValue1234567890";
	const longOut = `not-json-${secret}-` + "x".repeat(250);
	const nonJsonExec = async () => ({ code: 0, stdout: longOut, stderr: "" });
	await rejects(
		() => ghJson(nonJsonExec, ["api", "notifications"]),
		(err) => {
			ok(err instanceof InboxError, "expected InboxError");
			ok(err.message.startsWith("gh api returned non-JSON output: "), `bad prefix: ${err.message}`);
			ok(!err.message.includes(secret), "secret leaked in non-JSON error");
			const prefixLen = "gh api returned non-JSON output: ".length;
			ok(err.message.length <= prefixLen + 200, `output not capped at 200 chars: ${err.message.length}`);
			return true;
		},
	);

	// ENOENT -> InboxError("gh not found on PATH")
	const emptyBin = join(dir, "empty-bin");
	mkdirSync(emptyBin, { recursive: true });
	process.env.PATH = emptyBin;
	try {
		await rejects(
			() => realGh(["pr", "list"], { timeoutMs: 1000 }),
			(err) => err instanceof InboxError && err.message === "gh not found on PATH",
		);
	} finally {
		process.env.PATH = oldPath;
	}
});

// U3: cursor missing, write + read round-trip, no temp files left
await check("U3: missing cursor -> empty v1; writeCursor then readCursor round-trips cleanly", (_dir, store) => {
	deepStrictEqual(readCursor(store), { version: 1, prs: {}, events: {} });

	const cursor = {
		version: 1,
		prs: { "owner/repo": "2026-12-08T10:00:00Z" },
		notifications: "2026-12-08T09:30:00Z",
		events: { "owner/repo": "ts:2026-12-08T10:00:00.000Z" },
	};
	writeCursor(store, cursor);
	deepStrictEqual(readCursor(store), cursor);
	deepStrictEqual(getCursor(store, "github"), cursor);
	ok(!existsSync(store.file("cursors", "github.json")), "cursor must live in state db, not cursors/github.json");
});

// U4: malformed cursor files throw InboxError naming the file and leave bytes unchanged
await check("U4: corrupt or invalid cursor throws InboxError naming file without changing bytes", (_dir, store) => {
	const file = store.file("cursors", "github.json");
	mkdirSync(store.file("cursors"), { recursive: true });

	const badPayloads = [
		"{corrupt json",
		"[]",
		"null",
		JSON.stringify({ version: 2, prs: {}, events: {} }),
		JSON.stringify({ version: 1, prs: [], events: {} }),
		JSON.stringify({ version: 1, prs: {}, events: [] }),
		JSON.stringify({ version: 1, prs: { "a/b": 123 }, events: {} }),
		JSON.stringify({ version: 1, prs: {}, events: {}, notifications: 42 }),
	];

	for (const payload of badPayloads) {
		writeFileSync(file, payload);
		throws(
			() => readCursor(store),
			(err) => err instanceof InboxError && err.message.includes(file),
			`expected InboxError naming ${file} for payload ${payload}`,
		);
		strictEqual(readFileSync(file, "utf8"), payload, "file bytes must remain unchanged");
	}
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
