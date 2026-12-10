/**
 * Where pi is installed, for tests that load the extension the way pi does (through pi's own jiti,
 * with pi's packages as the aliases). Nothing machine-specific is written in a test file.
 *
 * PI_CODING_AGENT_DIR wins when set; otherwise pi's global npm install
 * (`npm root -g`/@earendil-works/pi-coding-agent). Not found is an error that says how to point at it.
 */
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { isBuiltin } from "node:module";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

function locate() {
	const given = process.env.PI_CODING_AGENT_DIR;
	if (given) return given;
	// `npm` is node. `npm run coverage` puts the coverage loader on NODE_OPTIONS, and this file is what
	// that loader imports, so the lookup must not inherit the preload or it locates pi forever.
	const env = { ...process.env };
	delete env.NODE_OPTIONS;
	const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8", env }).trim();
	return join(root, "@earendil-works", "pi-coding-agent");
}

/** pi's install directory: the root the jiti aliases point into. */
export const PI = locate();
if (!existsSync(join(PI, "package.json"))) {
	throw new Error(`pi is not installed at ${PI}; install it (npm i -g @earendil-works/pi-coding-agent) or set PI_CODING_AGENT_DIR`);
}

/** pi's own jiti, so modules load exactly as pi loads them. */
const { createJiti: createPiJiti } = await import(join(PI, "node_modules", "jiti", "lib", "jiti.mjs"));

/**
 * jiti >=2.1's interopDefault: a Proxy over the module namespace that also reads `default`'s properties.
 * Mirrors `jitiInteropDefault` so destructuring and `mod.default` both behave as they do under jiti.
 */
function interopDefault(mod) {
	const kind = typeof mod;
	if (mod === null || (kind !== "object" && kind !== "function")) return mod;
	const def = mod.default;
	const defKind = typeof def;
	const missing = def == null;
	const defObject = defKind === "object" || defKind === "function";
	if (missing && mod instanceof Promise) return mod;
	const callable = defKind === "function" && kind !== "function";
	const merge = defObject && !(def instanceof Promise);
	const cache = new Map();
	return new Proxy(mod, {
		get(target, prop) {
			if (cache.has(prop)) return cache.get(prop);
			let value;
			if (prop === "__esModule") value = true;
			else if (prop === "default") {
				value = missing ? target : typeof def?.default === "function" && target.__esModule ? def.default : def;
			} else if (prop in target) value = target[prop];
			else if (merge) {
				value = def[prop];
				if (typeof value === "function") value = value.bind(def);
			}
			cache.set(prop, value);
			return value;
		},
		apply: callable ? (target, thisArg, args) => Reflect.apply(def, thisArg, args) : undefined,
	});
}

/** Native dynamic import of one spec, resolved the way Node resolves it from the test file. */
async function nativeImport(spec, base, jitiOpts, importOpts) {
	let href;
	if (isBuiltin(spec)) href = spec;
	else if (spec.startsWith(".") || spec.startsWith("/") || spec.startsWith("file:")) {
		href = pathToFileURL(fileURLToPath(new URL(spec, base))).href;
	} else {
		href = import.meta.resolve(spec, base);
	}
	const mod = await import(href);
	if (importOpts?.default === true) return mod.default;
	return jitiOpts.interopDefault === false ? mod : interopDefault(mod);
}

/**
 * Coverage-only loader. `WAYNE_BOT_COVERAGE=native` (set by `npm run coverage`) loads through Node instead of
 * jiti: jiti evaluates babel output with `vm.runInThisContext` and leaves V8 no source map, so c8 maps the
 * transformed offsets onto the raw .ts text. Native strip-types keeps every position. Unset, this is pi's jiti.
 */
export function createJiti(base, opts = {}) {
	if (process.env.WAYNE_BOT_COVERAGE !== "native") return createPiJiti(base, opts);
	return { import: (spec, importOpts) => nativeImport(spec, base, opts, importOpts) };
}
