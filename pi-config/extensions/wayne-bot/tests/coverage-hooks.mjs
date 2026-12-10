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
import { PI } from "./host.mjs";
import { stripTypeScriptSource } from "../bin/strip-types.mjs?source";

const ALIAS = {
	"@earendil-works/pi-coding-agent": join(PI, "dist/index.js"),
	"@earendil-works/pi-ai": join(PI, "node_modules/@earendil-works/pi-ai/dist/compat.js"),
	typebox: join(PI, "node_modules/typebox/build/index.mjs"),
};

export async function resolve(specifier, context, next) {
	const target = ALIAS[specifier];
	if (target) return { url: pathToFileURL(target).href, shortCircuit: true };
	return next(specifier, context);
}

export async function load(url, context, next) {
	if (!url.endsWith(".ts") || context.source != null) return next(url, context);
	return { format: "module", source: stripTypeScriptSource(await readFile(new URL(url), "utf8")), shortCircuit: true };
}

if (!import.meta.url.includes("?hook")) register(new URL("coverage-hooks.mjs?hook", import.meta.url));
