/**
 * The small model a spec names, on omp and on pi; the teams.json `gateModel` field; and the turn gate's use of it.
 * Nothing is spawned: child_process throws if anything tries, and the count must stay zero.
 *
 *   node tests/gate-model.test.mjs
 */
import { deepStrictEqual, ok, rejects, strictEqual } from "node:assert/strict";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// teams/core.ts computes its config path at import, so HOME must be a scratch dir before it loads.
const home = mkdtempSync(join(tmpdir(), "m365-gate-model-"));
mkdirSync(join(home, ".pi", "agent"), { recursive: true });
process.env.HOME = home;
const cfgPath = join(home, ".pi", "agent", "teams.json");
const writeConfig = (obj) => writeFileSync(cfgPath, JSON.stringify(obj));

// Load host.mjs before the tripwires: it runs `npm root -g` through a named import at load time.
const { createJiti, PI } = await import("./host.mjs");

// A named ESM import binds at link time, so patching `cp` alone misses `import { execFileSync }` in code
// loaded later. syncBuiltinESMExports() republishes the patched functions to those bindings.
const spawned = [];
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
	cp[name] = () => {
		spawned.push(name);
		throw new Error(`a test spawned a process: ${name}`);
	};
}
syncBuiltinESMExports();

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": `${PI}/dist/index.js`,
		"@earendil-works/pi-ai": `${PI}/node_modules/@earendil-works/pi-ai/dist/compat.js`,
		typebox: `${PI}/node_modules/typebox/build/index.mjs`,
	},
	interopDefault: true,
});
const { smallModel, askSmall } = await jiti.import("../core/small-model.ts");
const { askTurnGate } = await jiti.import("../teams/turn-gate.ts");
const { loadConfig } = await jiti.import("../teams/core.ts");
const { registerFauxProvider, fauxAssistantMessage } = await jiti.import("@earendil-works/pi-ai");
const faux = registerFauxProvider();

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

// --- fixtures -----------------------------------------------------------------------------------------------------

const fauxModel = faux.getModel();
const tiny = { provider: "omp", id: "tiny-model" };
const smol = { provider: "omp", id: "smol-model" };
const small = { provider: "magpie", id: "group/small-model" };
const nestedProvider = { provider: "openrouter/z-ai", id: "glm" };
const bareUnique = { provider: "acme", id: "unique-model" };
const twinA = { provider: "twin-a", id: "twin" };
const twinB = { provider: "twin-b", id: "twin" };
const available = [small, nestedProvider, bareUnique, twinA, twinB];
const registryAuth = { getApiKeyAndHeaders: async () => ({ ok: true, apiKey: "k", headers: {} }) };

/** omp: a `models` facade whose roles are `tiny` and `smol`; `resolve` records what it was asked. */
function ompCtx(table = { "@tiny": tiny, "@smol": smol, "magpie/group/small-model": small }) {
	const asked = [];
	return {
		asked,
		models: {
			resolve: (spec) => {
				asked.push(spec);
				return table[spec];
			},
		},
		modelRegistry: registryAuth,
	};
}

/** pi 1.5: no `models`; a session model and a registry that finds models by provider and id. */
function piCtx({ model = small, models = available } = {}) {
	const finds = [];
	return {
		finds,
		model,
		modelRegistry: {
			...registryAuth,
			find: (provider, id) => {
				finds.push([provider, id]);
				return models.find((m) => m.provider === provider && m.id === id);
			},
			getAvailable: () => models,
		},
	};
}

const answer = (text) => faux.setResponses([fauxAssistantMessage(text)]);
const asPi = (m) => ({ ...fauxModel, provider: m.provider, id: m.id });

// --- omp: smallModel ----------------------------------------------------------------------------------------------

await check("omp: no spec resolves the @tiny role", () => {
	const ctx = ompCtx();
	strictEqual(smallModel(ctx), tiny);
	deepStrictEqual(ctx.asked, ["@tiny"]);
});

await check("omp: @smol resolves as given", () => {
	const ctx = ompCtx();
	strictEqual(smallModel(ctx, "@smol"), smol);
	deepStrictEqual(ctx.asked, ["@smol"]);
});

await check("omp: a bare role name is the same role as @role", () => {
	const ctx = ompCtx();
	strictEqual(smallModel(ctx, "smol"), smol);
	strictEqual(smallModel(ctx, "tiny"), tiny);
	deepStrictEqual(ctx.asked, ["@smol", "@tiny"]);
});

await check("omp: an explicit provider/id is passed through unchanged", () => {
	const ctx = ompCtx();
	strictEqual(smallModel(ctx, "magpie/group/small-model"), small);
	deepStrictEqual(ctx.asked, ["magpie/group/small-model"]);
});

await check("omp: an unresolved spec throws and names the spec", () => {
	let msg = "";
	try {
		smallModel(ompCtx(), "nope/missing");
	} catch (e) {
		msg = e.message;
	}
	ok(/no model for nope\/missing/.test(msg), msg);
	ok(/gateModel/.test(msg), `names the setting: ${msg}`);
});

await check("omp: an unresolved default throws and names @tiny", () => {
	let msg = "";
	try {
		smallModel(ompCtx({}));
	} catch (e) {
		msg = e.message;
	}
	ok(/no model for @tiny/.test(msg), msg);
});

// --- pi: smallModel -----------------------------------------------------------------------------------------------

await check("pi: no spec is the session model", () => {
	const ctx = piCtx({ model: nestedProvider });
	strictEqual(smallModel(ctx), nestedProvider);
	deepStrictEqual(ctx.finds, []);
});

await check("pi: no spec and no session model throws", () => {
	let msg = "";
	try {
		smallModel({ ...piCtx(), model: undefined });
	} catch (e) {
		msg = e.message;
	}
	ok(/no model selected/.test(msg), msg);
});

await check("pi: provider/id is found by splitting on the first slash", () => {
	const ctx = piCtx();
	strictEqual(smallModel(ctx, "magpie/group/small-model"), small);
	deepStrictEqual(ctx.finds[0], ["magpie", "group/small-model"]);
});

await check("pi: a provider that contains a slash is found by the exact scan", () => {
	const ctx = piCtx();
	strictEqual(smallModel(ctx, "openrouter/z-ai/glm"), nestedProvider);
	deepStrictEqual(ctx.finds[0], ["openrouter", "z-ai/glm"]);
});

await check("pi: a bare id that is unique is found", () => {
	strictEqual(smallModel(piCtx(), "unique-model"), bareUnique);
});

await check("pi: a bare id shared by two providers throws as ambiguous", () => {
	let msg = "";
	try {
		smallModel(piCtx(), "twin");
	} catch (e) {
		msg = e.message;
	}
	ok(/ambiguous/.test(msg) && /twin-a\/twin/.test(msg) && /twin-b\/twin/.test(msg), msg);
});

await check("pi: an @role spec throws loudly", () => {
	let msg = "";
	try {
		smallModel(piCtx(), "@tiny");
	} catch (e) {
		msg = e.message;
	}
	ok(/pi does not support model roles; configure gateModel as provider\/model-id/.test(msg), msg);
});

await check("pi: a missing model throws and names the spec", () => {
	let msg = "";
	try {
		smallModel(piCtx(), "magpie/absent");
	} catch (e) {
		msg = e.message;
	}
	ok(/no model magpie\/absent/.test(msg), msg);
});

// --- askSmall: the completion itself, through the faux provider ---------------------------------------------------

await check("askSmall (pi): an explicit spec answers through that model", async () => {
	answer("YES");
	const ctx = piCtx({ models: [{ provider: small.provider, id: small.id }] });
	ctx.modelRegistry.find = (p, id) => (p === "magpie" && id === "group/small-model" ? asPi(small) : undefined);
	const got = await askSmall(ctx, "sys", "user", "magpie/group/small-model");
	deepStrictEqual(got, { text: "YES", model: "magpie/group/small-model" });
});

await check("askSmall (omp): no spec asks @tiny", async () => {
	answer("NO");
	const ctx = ompCtx({ "@tiny": asPi(tiny) });
	const got = await askSmall(ctx, "sys", "user");
	strictEqual(got.text, "NO");
	deepStrictEqual(ctx.asked, ["@tiny"]);
});

await check("askSmall (pi): @role spec fails before any credential lookup", async () => {
	let looked = false;
	const ctx = piCtx();
	ctx.modelRegistry.getApiKeyAndHeaders = async () => {
		looked = true;
		return { ok: true, apiKey: "k", headers: {} };
	};
	await rejects(() => askSmall(ctx, "sys", "user", "@tiny"), /pi does not support model roles/);
	strictEqual(looked, false);
});

// --- teams.json gateModel -----------------------------------------------------------------------------------------

await check("loadConfig: gateModel absent is undefined", () => {
	writeConfig({});
	strictEqual(loadConfig().gateModel, undefined);
});

await check("loadConfig: a role and a provider/id are accepted", () => {
	writeConfig({ gateModel: "@tiny" });
	strictEqual(loadConfig().gateModel, "@tiny");
	writeConfig({ gateModel: "magpie/group/small-model" });
	strictEqual(loadConfig().gateModel, "magpie/group/small-model");
});

for (const [label, value] of [
	["an empty string", ""],
	["a blank string", "   "],
	["an untrimmed string", " @tiny "],
	["a number", 5],
	["null", null],
	["an array", ["@tiny"]],
]) {
	await check(`loadConfig: ${label} throws`, () => {
		writeConfig({ gateModel: value });
		let msg = "";
		try {
			loadConfig();
		} catch (e) {
			msg = e.message;
		}
		ok(/gateModel must be a non-empty model name/.test(msg), `got: ${msg}`);
	});
}

// --- turn gate: the configured model reaches askSmall -------------------------------------------------------------

const gateMessages = [{ from: "a", from_user: false, mentions_user: false, text: "hi", files: [] }];

await check("askTurnGate: an explicit gateModel is the model asked", async () => {
	answer("YES");
	const ctx = piCtx();
	ctx.modelRegistry.find = (p, id) => (p === "magpie" && id === "group/small-model" ? asPi(small) : undefined);
	const got = await askTurnGate(ctx, "only questions", gateMessages, "magpie/group/small-model");
	deepStrictEqual(got, { turn: true, answer: "YES", model: "magpie/group/small-model" });
});

await check("askTurnGate: without an argument it reads gateModel from teams.json", async () => {
	writeConfig({ gateModel: "magpie/group/small-model" });
	answer("NO");
	const ctx = piCtx();
	ctx.modelRegistry.find = (p, id) => (p === "magpie" && id === "group/small-model" ? asPi(small) : undefined);
	const got = await askTurnGate(ctx, "only questions", gateMessages);
	deepStrictEqual(got, { turn: false, answer: "NO", model: "magpie/group/small-model" });
});

await check("askTurnGate: without gateModel in teams.json, pi uses the session model", async () => {
	writeConfig({});
	answer("NO");
	const sessionModel = asPi(bareUnique);
	const ctx = piCtx({ model: sessionModel });
	const got = await askTurnGate(ctx, "only questions", gateMessages);
	strictEqual(got.model, "acme/unique-model");
});

await check("nothing was spawned", () => {
	strictEqual(spawned.length, 0, `spawned: ${spawned.join(", ")}`);
});

console.log(failed === 0 ? "\nall ok" : `\nFAIL ${failed}`);
process.exit(failed === 0 ? 0 : 1);
