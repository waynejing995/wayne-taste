// Runs one Luau test file under luau-web with a require() shim: every lib/*.luau module
// is loaded lazily on first require and cached by basename. host_*.test.luau files get
// test/fake_tern.luau prepended (a fake global `tern`) and the root host.luau as the
// module `host`; window_*.test.luau likewise get the fake and the root window.luau as
// the module `window`.
// Usage: bun test/run.ts test/<name>.luau
import { LuauState } from "luau-web";
import { existsSync, readFileSync, readdirSync } from "fs";
import { join } from "path";

const root = join(import.meta.dir, "..");
// `export type` is only legal at chunk top level; inside the loader functions it must be a plain type.
const body = (p: string) => readFileSync(p, "utf8").replace(/^export type /gm, "type ");

const file = process.argv[2];
const base = file.split("/").pop()!;
const isHostTest = base.startsWith("host_");
const isWindowTest = base.startsWith("window_");
const usesFakeTern = isHostTest || isWindowTest;

const loaders: string[] = [];
for (const f of readdirSync(join(root, "lib")).sort()) {
	if (!f.endsWith(".luau")) continue;
	loaders.push(`__fn[${JSON.stringify(f.slice(0, -5))}] = function()\n${body(join(root, "lib", f))}\nend`);
}
if (isHostTest) {
	const hostPath = join(root, "host.luau");
	if (existsSync(hostPath)) {
		// A Tern entry file has no top-level return; run its body and hand the caller a marker.
		loaders.push(`__fn["host"] = function()\n(function()\n${body(hostPath)}\nend)()\nreturn true\nend`);
	}
}
if (isWindowTest) {
	const windowPath = join(root, "window.luau");
	if (existsSync(windowPath)) {
		loaders.push(`__fn["window"] = function()\n(function()\n${body(windowPath)}\nend)()\nreturn true\nend`);
	}
}

const preludeParts: string[] = [];
if (usesFakeTern) {
	preludeParts.push(readFileSync(join(root, "test", "fake_tern.luau"), "utf8"));
}
preludeParts.push(`
local os = (function() local p = {} for k, v in pairs(os) do p[k] = v end return p end)() -- luau-web os is readonly; tests override time/date on this copy
local __fn = {}
local __mods = setmetatable({}, { __index = function(t, k)
	local f = __fn[k]
	if f == nil then error("require: no module " .. tostring(k)) end
	local v = f()
	rawset(t, k, v)
	return v
end })
local function require(p) return __mods[p:match("([%w_]+)$")] end
local function reload(p)
	local k = p:match("([%w_]+)$")
	__mods[k] = nil
	return require(p)
end
${loaders.join("\n")}
`);

const test = readFileSync(file, "utf8");
const s = await LuauState.createAsync();
const f: unknown = s.loadstring(preludeParts.join("\n") + test);
if (typeof f !== "function") {
	console.log("COMPILE:", f);
	process.exit(1);
}
try {
	await f();
} catch (e) {
	console.log("ERR", e);
	process.exit(1);
}
