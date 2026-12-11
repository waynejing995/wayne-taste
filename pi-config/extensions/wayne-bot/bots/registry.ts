/**
 * Bot profiles: one folder per bot under the bots root (`$WAYNE_BOTS_DIR` ?? `~/.wayne/bots`), holding
 * `bot.yaml` (id, name, inbox, enabled), `SOUL.md` and `MEMORY.md`, with its own inbox state dir.
 *
 * Read-only at runtime; `createBot` is the `bot new` writer and never overwrites an existing file.
 */
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { InboxError, parseYaml } from "../inbox/cli/ledger.ts";

/** The directory name is the bot's name to the user; the same bound for `createBot`. */
export const SLUG = /^[a-z][a-z0-9-]{0,30}$/;

export interface BotProfile {
	id: string;
	slug: string;
	name: string;
	role?: string;
	/** Absolute bot home dir (the profile folder). */
	home: string;
	/** Absolute inbox state dir. */
	inbox: string;
	enabled: boolean;
}

/** A profile folder that exists but cannot be used: `message` starts with the file's path. */
export class BotConfigError extends Error {
	readonly file: string;
	constructor(file: string, message: string) {
		super(`${file}: ${message}`);
		this.file = file;
	}
}

/** No profile folder with that slug. `how` replaces the default fix-it advice. */
export class BotNotFound extends Error {
	constructor(slug: string, how?: string) {
		super(`no bot '${slug}'${how ? `; ${how}` : `; create it with 'wb bot new ${slug}'`}`);
	}
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES = path.resolve(HERE, "..", "templates");
const RULES_TEMPLATE = path.resolve(HERE, "..", "inbox", "templates", "rules.yaml");

export function botsRoot(): string {
	return process.env.WAYNE_BOTS_DIR ?? path.join(os.homedir(), ".wayne", "bots");
}

export function defaultBotSlug(): string {
	return process.env.WAYNE_BOT ?? "wayne";
}

/**
 * Resolve `cwd` against `root` using `realpathSync`: `<root>/<slug>` or `<root>/<slug>/...`
 * with a valid `SLUG` returns `slug`; anything else returns `undefined`.
 */
export function slugForCwd(cwd: string, root = botsRoot()): string | undefined {
	let realRoot: string;
	let realCwd: string;
	try {
		realRoot = fs.realpathSync(root);
		realCwd = fs.realpathSync(cwd);
	} catch {
		return undefined;
	}
	const rel = path.relative(realRoot, realCwd);
	if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
	const slug = rel.split(path.sep)[0];
	return slug && SLUG.test(slug) ? slug : undefined;
}

/** `~` and `~/...` as `$HOME`; anything else unchanged. */
export function expandHome(p: string): string {
	return p === "~" || p.startsWith("~/") ? path.join(os.homedir(), p.slice(1)) : p;
}

/** One profile's bot.yaml, checked. Throws BotConfigError naming the file. */
function readProfile(slug: string, home: string): BotProfile {
	const file = path.join(home, "bot.yaml");
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (e) {
		throw new BotConfigError(file, e instanceof Error ? e.message : String(e));
	}
	return parseProfile(slug, home, text);
}

/** A bot.yaml's text, checked; `readProfile` and `editBot` share these rules. Throws BotConfigError naming the file. */
function parseProfile(slug: string, home: string, text: string): BotProfile {
	const file = path.join(home, "bot.yaml");
	let data: unknown;
	try {
		data = parseYaml(text);
	} catch (e) {
		throw new BotConfigError(file, e instanceof Error ? e.message : String(e));
	}
	if (typeof data !== "object" || data === null || Array.isArray(data)) throw new BotConfigError(file, "top level must be a mapping");
	const { id, name, inbox, enabled, role } = data as Record<string, unknown>;
	if (typeof id !== "string" || !id) throw new BotConfigError(file, "id must be a string");
	if (typeof name !== "string" || !name) throw new BotConfigError(file, "name must be a string");
	if (inbox !== undefined && typeof inbox !== "string") throw new BotConfigError(file, "inbox must be a string");
	if (enabled !== undefined && typeof enabled !== "boolean") throw new BotConfigError(file, "enabled must be a boolean");
	if (role !== undefined && typeof role !== "string") throw new BotConfigError(file, "role must be a string");
	const dir = inbox === undefined ? path.join(home, "inbox") : expandHome(inbox);
	if (!path.isAbsolute(dir)) throw new BotConfigError(file, `inbox must be an absolute path, got '${String(inbox)}'`);
	return { id, slug, name, ...(role !== undefined ? { role } : {}), home, inbox: dir, enabled: enabled ?? true };
}

/** Every profile under `root`, or its error, sorted by slug. A missing root is no bots. */
export function listBots(root = botsRoot()): Array<BotProfile | BotConfigError> {
	if (!fs.existsSync(root)) return [];
	const out: Array<BotProfile | BotConfigError> = [];
	for (const entry of fs.readdirSync(root, { withFileTypes: true }).slice().sort((a, b) => a.name.localeCompare(b.name))) {
		if (!entry.isDirectory() || !SLUG.test(entry.name)) continue;
		const home = path.join(root, entry.name);
		if (!fs.existsSync(path.join(home, "bot.yaml"))) continue;
		try {
			out.push(readProfile(entry.name, home));
		} catch (e) {
			out.push(e instanceof BotConfigError ? e : new BotConfigError(path.join(home, "bot.yaml"), e instanceof Error ? e.message : String(e)));
		}
	}
	return out;
}

/** The profile `slug`, or a thrown BotConfigError (broken profile) / BotNotFound (no profile). */
export function findBot(slug: string, root = botsRoot()): BotProfile {
	const home = path.join(root, slug);
	if (!fs.existsSync(path.join(home, "bot.yaml"))) throw new BotNotFound(slug);
	return readProfile(slug, home);
}

/**
 * `bot edit <slug>`: the one writer of `name` and `role`. Rewrites only those keys through the yaml Document API, so
 * comments, key order and unknown keys survive. `role: ""` removes the key. The new text passes the `findBot` rules
 * before it replaces bot.yaml (temp file, then rename). An edit that changes nothing writes nothing.
 */
export function editBot(slug: string, opts: { name?: string; role?: string }, root = botsRoot()): BotProfile {
	if (opts.name === undefined && opts.role === undefined) throw new InboxError("edit needs --name or --role");
	const name = opts.name?.trim();
	if (name !== undefined && !name) throw new InboxError("edit: --name must not be empty");
	const role = opts.role?.trim() || undefined;
	const before = findBot(slug, root);
	const nameChanged = name !== undefined && name !== before.name;
	const roleChanged = opts.role !== undefined && role !== (before.role || undefined);
	if (!nameChanged && !roleChanged) return before;
	const file = path.join(before.home, "bot.yaml");
	// YAML 1.1, as `parseYaml` reads it, so the rewrite keeps every value's meaning.
	const doc = YAML.parseDocument(fs.readFileSync(file, "utf8"), { version: "1.1" });
	if (nameChanged) doc.set("name", name);
	if (roleChanged) {
		if (role) doc.set("role", role);
		else doc.delete("role");
	}
	const text = String(doc);
	const profile = parseProfile(slug, before.home, text);
	const tmp = path.join(before.home, `bot.yaml.${process.pid}.tmp`);
	fs.writeFileSync(tmp, text, "utf8");
	try {
		fs.renameSync(tmp, file);
	} catch (e) {
		try {
			fs.unlinkSync(tmp);
		} catch {}
		throw e;
	}
	return profile;
}

/** Today's lease names, one pair per inbox dir: an old m365 build in another process contends on the same sockets. */
export function leaseIds(bot: BotProfile): { heartbeat: string; home: string } {
	return { heartbeat: `wayne-inbox-schedule:${bot.inbox}`, home: `wayne-inbox:${bot.inbox}` };
}

/** Write `text` only when the file is not there yet, so nothing existing is ever replaced. */
function writeNew(file: string, text: string): void {
	if (fs.existsSync(file)) return;
	fs.writeFileSync(file, text, { flag: "wx" });
}

function botYamlText(id: string, name: string, inbox: string, role?: string): string {
	return `id: ${id}\nname: ${JSON.stringify(name)}\ninbox: ${JSON.stringify(inbox)}\nenabled: true\n${role !== undefined ? `role: ${JSON.stringify(role)}\n` : ""}`;
}

/**
 * `bot new <slug>`: the one writer. Creates the home (bot.yaml, SOUL.md, MEMORY.md) and the inbox dir
 * (rules.yaml from the inbox template, `cursors/`). Idempotent: an existing file is kept byte-equal.
 */
export function createBot(slug: string, opts: { name?: string; inbox?: string; role?: string } = {}, root = botsRoot()): BotProfile {
	const home = path.join(root, slug);
	const botYaml = path.join(home, "bot.yaml");
	if (!SLUG.test(slug)) throw new BotConfigError(botYaml, `slug '${slug}' must match ${SLUG}`);
	const inbox = opts.inbox === undefined ? path.join(home, "inbox") : expandHome(opts.inbox);
	if (!path.isAbsolute(inbox)) throw new BotConfigError(botYaml, `inbox must be an absolute path, got '${opts.inbox}'`);
	if (opts.role !== undefined && typeof opts.role !== "string") throw new BotConfigError(botYaml, "role must be a string");
	const existing = fs.existsSync(botYaml) ? readProfile(slug, home) : undefined;
	const name = existing?.name ?? opts.name ?? slug;
	const id = randomUUID();
	fs.mkdirSync(home, { recursive: true });
	fs.mkdirSync(inbox, { recursive: true });
	if (!existing) writeNew(botYaml, botYamlText(id, name, inbox, opts.role));
	writeNew(path.join(home, "SOUL.md"), fs.readFileSync(path.join(TEMPLATES, "SOUL.md"), "utf8"));
	writeNew(path.join(home, "MEMORY.md"), fs.readFileSync(path.join(TEMPLATES, "MEMORY.md"), "utf8"));
	writeNew(
		path.join(home, "AGENTS.md"),
		fs.readFileSync(path.join(TEMPLATES, "AGENTS.md"), "utf8").replaceAll("<name>", name),
	);
	writeNew(path.join(inbox, "rules.yaml"), fs.readFileSync(RULES_TEMPLATE, "utf8"));
	fs.mkdirSync(path.join(inbox, "cursors"), { recursive: true });
	return existing ?? { id, slug, name, ...(opts.role !== undefined ? { role: opts.role } : {}), home, inbox, enabled: true };
}
