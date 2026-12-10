/**
 * Coverage loader, registered by `npm run coverage` through `NODE_OPTIONS=--import`.
 *
 * Resolves the bare specifiers tests hand to jiti as aliases, then type-strips `.ts` the same way
 * `bin/strip-types.mjs` does. A child that also registers that hook (every `bin/*` launcher) is fine:
 * both hooks skip a module whose source is already set, so a file is never stripped twice.
 */
import { register } from "node:module";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { stripTypeScriptSource } from "../bin/strip-types.mjs?source";

/** Paths under pi's install for the aliases, relative to pi's root. */
const ALIAS = {
	"@earendil-works/pi-coding-agent": "dist/index.js",
	"@earendil-works/pi-ai": "node_modules/@earendil-works/pi-ai/dist/compat.js",
	typebox: "node_modules/typebox/build/index.mjs",
};

// pi is located on the first aliased import only: a child that never imports pi (a bin/* CLI, or one run with
// PI_CODING_AGENT_DIR pointing at a temp agent dir) must not fail on host.mjs's pi lookup.
let pi;

export async function resolve(specifier, context, next) {
	const rel = ALIAS[specifier];
	if (!rel) return next(specifier, context);
	pi ??= (await import("./host.mjs")).PI;
	return { url: pathToFileURL(join(pi, rel)).href, shortCircuit: true };
}

export async function load(url, context, next) {
	if (!url.endsWith(".ts") || context.source != null) return next(url, context);
	return { format: "module", source: stripTypeScriptSource(await readFile(new URL(url), "utf8")), shortCircuit: true };
}

if (!import.meta.url.includes("?hook")) register(new URL("coverage-hooks.mjs?hook", import.meta.url));
