/**
 * U10 (S10): board_* tools (mcp/board.ts::makeBoardTools) execute bin/board as the resolved bot,
 * keep `author` out of parameter schemas, enforce status/id schemas, and surface CLI errors under `board <verb>:`.
 */
import { deepStrictEqual, match, ok, rejects, strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti, PI } from "./host.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = dirname(here);
const bin = join(pkg, "bin", "board");

globalThis.fetch = async (url) => {
	throw new Error(`a test reached the network: ${url}`);
};

const tmp = mkdtempSync(join(tmpdir(), "wayne-bot-board-tools-"));
const origHome = process.env.HOME;
const origBots = process.env.WAYNE_BOTS_DIR;
const origBot = process.env.WAYNE_BOT;
process.env.HOME = join(tmp, "home");
process.env.WAYNE_BOTS_DIR = join(tmp, "bots");
delete process.env.WAYNE_BOT;
mkdirSync(process.env.HOME, { recursive: true });

for (const slug of ["alfred", "trace-dev"]) {
	mkdirSync(join(process.env.WAYNE_BOTS_DIR, slug), { recursive: true });
	writeFileSync(join(process.env.WAYNE_BOTS_DIR, slug, "bot.yaml"), `id: ${slug}-id\nname: ${slug}\n`);
}

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});

const { makeBoardTools } = await jiti.import("../mcp/board.ts");

let activeBot = "trace-dev";
const tools = new Map(makeBoardTools(async () => activeBot).map((t) => [t.name, t]));
const dummyCtx = {
	cwd: process.env.WAYNE_BOTS_DIR,
	hasUI: false,
	isIdle: () => true,
	ui: { notify: () => {} },
	sessionManager: { getSessionId: () => "test-sess" },
};

const call = async (name, params, signal) => {
	const res = await tools.get(name).execute("t", params, signal, undefined, dummyCtx);
	return res.content[0].text;
};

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

try {
	await check("U10: makeBoardTools exposes the five board_* tools with expected schemas and no author property", () => {
		deepStrictEqual([...tools.keys()].sort(), [
			"board_comment",
			"board_create",
			"board_list",
			"board_show",
			"board_update",
		]);
		for (const tool of tools.values()) {
			const props = tool.parameters?.properties ?? {};
			strictEqual(Object.hasOwn(props, "author"), false, `${tool.name} must not expose author in schema`);
		}
		for (const name of ["board_show", "board_update", "board_comment"]) {
			const idSchema = tools.get(name).parameters.properties.id;
			strictEqual(idSchema.type, "integer", `${name}.id must be integer`);
			strictEqual(idSchema.minimum, 1, `${name}.id must have minimum 1`);
		}
		for (const name of ["board_create", "board_list", "board_update"]) {
			const statusSchema = tools.get(name).parameters.properties.status;
			const literals = (statusSchema.anyOf ?? []).map((s) => s.const);
			deepStrictEqual(literals, ["open", "working", "waiting", "done", "dismissed"], `${name}.status union mismatch`);
		}
		for (const name of ["board_create", "board_update"]) {
			const props = tools.get(name).parameters.properties;
			for (const key of ["kind", "agentName", "prRef"]) {
				ok(props[key], `${name} schema missing ${key}`);
			}
		}
		ok(tools.get("board_list").parameters.properties.kind, "board_list schema missing kind");
		ok(tools.get("board_list").description.includes("dismissed"), tools.get("board_list").description);
		ok(tools.get("board_update").description.includes("dismissed"), tools.get("board_update").description);
	});

	await check("U10: board_create, board_list, board_update, board_show, and board_comment round trip with resolver author", async () => {
		activeBot = "trace-dev";
		const created = await call("board_create", {
			title: "--flag-title",
			owner: "alfred",
			watchers: ["trace-dev"],
			links: ["https://example.com/1", "SWDEV-10"],
			summary: "investigate flake",
			status: "open",
		});
		match(created, /^created #1\nwake alfred: queued \(offline\)$/);

		const listed = await call("board_list", { owner: "alfred" });
		strictEqual(listed, "#1  open  work  alfred  --flag-title");

		const updated = await call("board_update", {
			id: 1,
			status: "working",
			summary: "updated summary",
			watchers: ["trace-dev"],
			links: ["SWDEV-10"],
		});
		match(updated, /^updated #1\nwake alfred: queued \(offline\)$/);

		activeBot = "alfred";
		const commented = await call("board_comment", { id: 1, body: "--hello @trace-dev" });
		match(commented, /^comment #1 on #1\nwake trace-dev: queued \(offline\)$/);

		const shownByTool = await call("board_show", { id: 1 });
		const shownByCli = execFileSync(bin, ["show", "1"], { encoding: "utf8" });
		strictEqual(shownByTool.trim(), shownByCli.trim());
		ok(shownByCli.includes("alfred "), `expected comment by alfred in:\n${shownByCli}`);
		ok(shownByCli.includes(": --hello @trace-dev"), `expected comment body in:\n${shownByCli}`);
	});

	await check("U7: board_create and board_update map kind, agentName and prRef onto --kind/--agent/--pr", async () => {
		const created = await call("board_create", { title: "tracked", kind: "review", agentName: "a1", prRef: "o/r#7" });
		match(created, /^created #\d+/);
		const id = Number(created.match(/created #(\d+)/)[1]);
		const shown = await call("board_show", { id });
		ok(shown.includes("kind: review"), shown);
		ok(shown.includes("agent: a1 (not watched)"), shown);
		ok(shown.includes("pr: o/r#7 (not watched)"), shown);
		const cleared = await call("board_update", { id, agentName: "", prRef: "" });
		match(cleared, /^updated #\d+/);
		const after = await call("board_show", { id });
		ok(after.includes("agent: -"), after);
		ok(after.includes("pr: -"), after);
	});

	await check("U10: non-zero CLI exit surfaces as Error starting `board comment:`", async () => {
		activeBot = "alfred";
		await rejects(
			call("board_comment", { id: 999, body: "missing" }),
			(e) => e instanceof Error && /^board comment: Error: no card #999$/.test(e.message),
		);
	});

	await check("U10: pre-aborted write verb rejects without writing", async () => {
		const ac = new AbortController();
		ac.abort();
		await rejects(
			call("board_comment", { id: 1, body: "should not write" }, ac.signal),
			(e) => e instanceof Error && e.message === "board comment: cancelled, nothing written",
		);
		const shown = execFileSync(bin, ["show", "1"], { encoding: "utf8" });
		strictEqual(shown.includes("should not write"), false);
	});

	await check("D12: board_update with links: [] replaces links with an empty list", async () => {
		await call("board_update", { id: 1, links: ["https://example.com/x"] });
		const withLink = execFileSync(bin, ["show", "1"], { encoding: "utf8" });
		ok(withLink.includes("links: https://example.com/x"), `expected one link in:\n${withLink}`);
		const cleared = await call("board_update", { id: 1, links: [] });
		match(cleared, /^updated #1/);
		const shown = execFileSync(bin, ["show", "1"], { encoding: "utf8" });
		ok(shown.includes("links: -"), `expected empty links in:\n${shown}`);
	});

	await check("U10: author falls back to WAYNE_BOT then human when resolver returns undefined", async () => {
		activeBot = undefined;
		process.env.WAYNE_BOT = "trace-dev";
		await call("board_comment", { id: 1, body: "from env" });
		delete process.env.WAYNE_BOT;
		await call("board_comment", { id: 1, body: "from human" });
		const shown = execFileSync(bin, ["show", "1"], { encoding: "utf8" });
		ok(shown.includes("trace-dev "), shown);
		ok(shown.includes(": from env"), shown);
		ok(shown.includes("human "), shown);
		ok(shown.includes(": from human"), shown);
	});
} finally {
	if (origHome === undefined) delete process.env.HOME;
	else process.env.HOME = origHome;
	if (origBots === undefined) delete process.env.WAYNE_BOTS_DIR;
	else process.env.WAYNE_BOTS_DIR = origBots;
	if (origBot === undefined) delete process.env.WAYNE_BOT;
	else process.env.WAYNE_BOT = origBot;
	rmSync(tmp, { recursive: true, force: true });
}

console.log(failed === 0 ? "\nall green" : `\n${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
