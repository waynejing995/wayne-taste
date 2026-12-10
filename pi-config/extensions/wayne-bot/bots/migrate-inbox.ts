/**
 * `bot migrate-inbox`: move a bot's shared inbox onto its own dir, and undo the move.
 *
 * The plan classifies every entry of the source dir: bot state moves, `rules.yaml` splits (the target keeps
 * every section but `teams_watch`, whose block stays in the legacy dir for m365), `card-note.md` is copied
 * (m365 and the bot both read it), m365 and host-wide files stay, locks are skipped, and any other entry
 * refuses the run. A run claims both source inbox leases and holds the source's ledger and rules locks for
 * the whole move, snapshots every changed file with its sha256 into `<home>/migration-backups/<stamp>/`
 * and writes the manifest the rollback reverses from the current state, so rows written after the cutover
 * come back with it.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { claim, describeOwner, listOwners, type WatchLease } from "pi-ext-m365/lease";
import { replaceBlock } from "pi-ext-m365/rules-block";
import { InboxError, ledgerLockWaitMs, parseYaml, withLock, withRulesLock } from "../inbox/cli/ledger.ts";
import { inboxOwner, openStore, type InboxStore } from "../inbox/cli/store.ts";
import { rekeyPartition } from "../state/db.ts";
import { ensureBotImported } from "../state/legacy-import.ts";
import { BotConfigError, type BotProfile, botsRoot, expandHome, findBot, leaseIds, listBots } from "./registry.ts";

export type EntryClass = "move" | "split" | "copy" | "keep" | "skip";

export interface PlanEntry {
	path: string;
	cls: EntryClass;
	why: string;
}

export interface MigrationPlan {
	slug: string;
	source: string;
	target: string;
	entries: PlanEntry[];
	profiles: string[];
	refusals: string[];
}

/** How `teams_watch` was cut out of rules.yaml: what rollback needs to put the block back. */
interface RulesSplit {
	/** Byte offset where the block, with its header comment, was removed. */
	offset: number;
	/** First line of the target half after the cut, or null when the block sat at the end. */
	next_line: string | null;
	/** sha256 of the target half as written. */
	target_sha256: string;
}

interface ManifestEntry {
	path: string;
	cls: "move" | "split" | "copy";
	sha256: string;
}

interface ManifestProfile {
	slug: string;
	/** The profile's bot.yaml copy inside the backup dir, relative to it. */
	bot_yaml: string;
	/** The original `inbox:` line, or null when the profile had none. */
	inbox_line: string | null;
}

interface Manifest {
	version: 1;
	slug: string;
	source: string;
	target: string;
	profiles: ManifestProfile[];
	entries: ManifestEntry[];
	rules_split?: RulesSplit;
	rekey?: { from: string; to: string };
	at: string;
	rolled_back_at?: string;
}

/** The header lead m365 writes above the `teams_watch` block. */
const TEAMS_HEADER = "# Teams watches";
const MOVE_FILES: Record<string, true> = {
	"ledger.tsv": true,
	"archive.tsv": true,
	"inbox.sqlite": true,
	"inbox.sqlite.migrated": true,
	"ledger.tsv.migrated": true,
	"archive.tsv.migrated": true,
	"thens.json": true,
	"thens.json.migrated": true,
	"rules.yaml.migrated": true,
	"facts.md": true,
	"facts-archive.md": true,
};
const KEEP_FILES: Record<string, true> = {
	"personal-channel-note.md": true,
	"agent-events.jsonl": true,
	"retro-queue.md": true,
	"retro-archive.md": true,
	"retro-archive": true,
};
const KEEP_DIRS: Record<string, true> = { bin: true, __pycache__: true };

const sha256 = (buf: Buffer): string => createHash("sha256").update(buf).digest("hex");

/** The dir as it lives on disk, so a symlinked or relative setting compares equal to its target. */
function resolveDir(dir: string): string {
	try {
		return fs.realpathSync(dir);
	} catch {
		return path.resolve(dir);
	}
}

/** Whether rules.yaml holds a `teams_watch` block, by the same line test `replaceBlock` uses. */
function hasTeamsWatch(text: string): boolean {
	return text
		.split("\n")
		.some((l) => l === "teams_watch:" || (l.startsWith("teams_watch:") && /^\s|^$/.test(l.slice("teams_watch:".length))));
}

/** One top-level entry of the source dir, or undefined when nothing may classify it (a refusal). */
function classifyTop(name: string, teamsInRules: boolean): PlanEntry | undefined {
	if (name === "rules.yaml")
		return teamsInRules
			? { path: name, cls: "split", why: "the target keeps every section but teams_watch; the legacy dir keeps the block for m365" }
			: { path: name, cls: "move", why: "the bot's rules (no teams_watch block)" };
	if (MOVE_FILES[name] || (name.endsWith(".migrated") && MOVE_FILES[name.slice(0, -".migrated".length)]))
		return { path: name, cls: "move", why: "the bot's own state" };
	// The D26 heal's evidence copy of rules.yaml (an older build wrote run state back after the import): bot data, like `.migrated`.
	if (name.startsWith("rules.yaml.stray-"))
		return { path: name, cls: "move", why: "the bot's own state" };
	if (name === "card-note.md") return { path: name, cls: "copy", why: "read by both m365 and wayne-bot; both keep a copy" };
	if (name === "personal-channel-note.md") return { path: name, cls: "keep", why: "m365 reads it from the legacy dir" };
	if (KEEP_FILES[name] || KEEP_DIRS[name] || name.startsWith("retro-queue-archived-") || name.startsWith("rules.yaml.pre-"))
		return { path: name, cls: "keep", why: "host-wide file" };
	if (name === ".ledger.lock" || name.endsWith(".lock")) return { path: name, cls: "skip", why: "transient lock" };
	if (name === "inbox.sqlite-wal" || name === "inbox.sqlite-shm") return { path: name, cls: "skip", why: "transient SQLite sidecar" };
	if (name === "inbox.changed") return { path: name, cls: "skip", why: "transient change marker" };
	return undefined;
}

/** One child of `cursors/`, classified on its own. */
function classifyCursor(name: string): PlanEntry {
	if (name.startsWith("teams-") && (name.endsWith(".json") || name.endsWith(".json.migrated")))
		return { path: `cursors/${name}`, cls: "keep", why: "m365's Teams cursor" };
	if (name.startsWith("trace-monitor.") || name === "srdc-w2-tracker.json") return { path: `cursors/${name}`, cls: "keep", why: "host-wide cursor" };
	if (name.endsWith(".lock") || name.endsWith(".claim")) return { path: `cursors/${name}`, cls: "skip", why: "transient lock or claim" };
	return { path: `cursors/${name}`, cls: "move", why: "the bot's own cursor" };
}

/** True when `p` exists on disk, including a dangling symlink. */
function pathExists(p: string): boolean {
	try {
		fs.lstatSync(p);
		return true;
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw err;
	}
}

/** Partition `listBots(root)` into valid profiles and broken-profile errors. */
function splitListedBots(root?: string): { bots: BotProfile[]; errors: BotConfigError[] } {
	const bots: BotProfile[] = [];
	const errors: BotConfigError[] = [];
	for (const p of listBots(root)) {
		if (p instanceof Error) errors.push(p);
		else bots.push(p);
	}
	return { bots, errors };
}

/** Every bot-owned entry now in `target` under the migration classifier, sorted by path. */
function targetBotEntries(target: string, rulesSplit: boolean): string[] {
	if (!fs.existsSync(target)) return [];
	const out: string[] = [];
	for (const ent of fs.readdirSync(target, { withFileTypes: true }).slice().sort((a, b) => a.name.localeCompare(b.name))) {
		if (ent.name === "cursors" && ent.isDirectory()) {
			for (const child of fs.readdirSync(path.join(target, "cursors"), { withFileTypes: true }).slice().sort((a, b) => a.name.localeCompare(b.name))) {
				if (classifyCursor(child.name).cls === "move") out.push(`cursors/${child.name}`);
			}
			continue;
		}
		if (ent.name === "rules.yaml") {
			if (!rulesSplit) out.push("rules.yaml");
			continue;
		}
		if (classifyTop(ent.name, false)?.cls === "move") out.push(ent.name);
	}
	return out.sort();
}

/** Cut the `teams_watch` block out of `text`: the target half, exactly the removed bytes, and the split record. */
function planSplit(text: string): { targetText: string; half: string; split: RulesSplit } {
	const targetText = replaceBlock(text, "teams_watch", TEAMS_HEADER, "");
	let cut = 0;
	while (cut < text.length && cut < targetText.length && text.charCodeAt(cut) === targetText.charCodeAt(cut)) cut++;
	if (cut > 0 && text.charCodeAt(cut - 1) !== 10) cut = text.lastIndexOf("\n", cut - 1) + 1;
	const half = text.slice(cut, cut + (text.length - targetText.length));
	if (targetText.slice(0, cut) + half + targetText.slice(cut) !== text) throw new InboxError("rules.yaml: the teams_watch split did not reassemble");
	const rest = targetText.slice(cut);
	return {
		targetText,
		half,
		split: { offset: cut, next_line: rest === "" ? null : rest.split("\n", 1)[0], target_sha256: sha256(Buffer.from(targetText, "utf8")) },
	};
}

/** The split must hold only `teams_watch` on the source side and change no other key on the target side. */
function checkSplitYaml(text: string, half: string, targetText: string): void {
	const parseSide = (yamlText: string, side: string): Record<string, unknown> => {
		try {
			const parsed = parseYaml(yamlText) ?? {};
			if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed))
				throw new InboxError(`rules.yaml: ${side} must be a mapping`);
			return parsed as Record<string, unknown>;
		} catch (err) {
			if (err instanceof InboxError) throw err;
			throw new InboxError(`rules.yaml: failed to parse ${side}: ${err instanceof Error ? err.message : String(err)}`);
		}
	};
	const halfKeys = Object.keys(parseSide(half, "the teams_watch half"));
	if (halfKeys.length !== 1 || halfKeys[0] !== "teams_watch")
		throw new InboxError(`rules.yaml: the teams_watch half must hold only teams_watch, got [${halfKeys.join(", ")}]`);
	const want = { ...parseSide(text, "source") };
	delete want.teams_watch;
	const got = parseSide(targetText, "the target half");
	if (JSON.stringify(want) !== JSON.stringify(got)) throw new InboxError("rules.yaml: the split would change another section");
}

/** bot.yaml with its `inbox:` line replaced by `line`, removed (`null`), or inserted after `name:`. */
function setInboxLine(text: string, line: string | null): string {
	const lines = text.split("\n");
	const at = lines.findIndex((l) => /^inbox:.*$/.test(l));
	if (line === null) {
		if (at < 0) return text;
		lines.splice(at, 1);
		return lines.join("\n");
	}
	if (at >= 0) lines[at] = line;
	else {
		const nameAt = lines.findIndex((l) => /^name:.*$/.test(l));
		if (nameAt < 0) throw new InboxError("bot.yaml has no name: line to insert the inbox line after");
		lines.splice(nameAt + 1, 0, line);
	}
	return lines.join("\n");
}

/** A tmp file in the same dir, renamed over the target: a reader never sees half a file. */
function writeFileAtomic(file: string, text: string): void {
	const tmp = `${file}.${process.pid}.tmp`;
	fs.writeFileSync(tmp, text);
	fs.renameSync(tmp, file);
}

/** `<YYYYMMDD-HHMMSS>` in local time, the ledger's stamp convention. */
function backupStamp(at: Date): string {
	const p = (n: number) => String(n).padStart(2, "0");
	return `${at.getFullYear()}${p(at.getMonth() + 1)}${p(at.getDate())}-${p(at.getHours())}${p(at.getMinutes())}${p(at.getSeconds())}`;
}

/** The plan as one stdout block: every entry with its class, the profiles to repoint, every refusal. */
function renderPlan(plan: MigrationPlan): string {
	return [
		`migrate ${plan.slug}: ${plan.source} -> ${plan.target}`,
		"entries:",
		...plan.entries.map((e) => `  ${e.cls.padEnd(5)} ${e.path}  (${e.why})`),
		`profiles to repoint: ${plan.profiles.join(", ") || "none"}`,
		plan.refusals.length ? plan.refusals.map((r) => `refusal: ${r}`).join("\n") : "refusals: none",
	].join("\n");
}

/** Held inbox leases of `bot`'s inbox dir as refusals, found without claiming. */
async function leaseRefusals(bot: BotProfile): Promise<string[]> {
	const ids = leaseIds(bot);
	const owners = await listOwners();
	const out: string[] = [];
	for (const chatId of [ids.home, ids.heartbeat]) {
		const owner = owners.find((o) => o.chatId === chatId);
		if (owner) out.push(`lease ${chatId} held by ${describeOwner(owner)}`);
	}
	return out;
}

/** Claim both inbox leases of `bot`'s inbox dir, or throw naming the live holder. */
async function claimBoth(bot: BotProfile, now: Date): Promise<WatchLease[]> {
	const ids = leaseIds(bot);
	const since = now.toISOString();
	const leases: WatchLease[] = [];
	const held: string[] = [];
	for (const chatId of [ids.home, ids.heartbeat]) {
		const res = await claim({ chatId, label: "bot migrate-inbox", pid: process.pid, sessionId: "migrate", cwd: process.cwd(), since });
		if ("lease" in res) leases.push(res.lease);
		else held.push(`lease ${chatId} held by ${describeOwner(res.owner)}`);
	}
	if (held.length) {
		for (const l of leases) l.close();
		throw new InboxError(held.join("\n"));
	}
	return leases;
}

export function planMigration(slug: string, o: { to?: string; root?: string } = {}): MigrationPlan {
	const bot = findBot(slug, o.root);
	const source = resolveDir(bot.inbox);
	const to = o.to === undefined ? path.join(bot.home, "inbox") : expandHome(o.to);
	if (!path.isAbsolute(to)) throw new InboxError(`--to must be an absolute dir, got '${o.to}'`);
	const target = resolveDir(to);
	const refusals: string[] = [];
	const entries: PlanEntry[] = [];
	if (!fs.existsSync(source)) refusals.push(`source inbox ${source} does not exist`);
	if (source === target) refusals.push(`target ${target} is the source inbox`);
	if (fs.existsSync(target) && fs.readdirSync(target).length > 0) refusals.push(`target ${target} exists and is not empty`);
	const rulesFile = path.join(source, "rules.yaml");
	if (!fs.existsSync(rulesFile)) refusals.push(`no rules.yaml at ${rulesFile}`);
	if (fs.existsSync(source)) {
		const teamsInRules = fs.existsSync(rulesFile) && hasTeamsWatch(fs.readFileSync(rulesFile, "utf8"));
		for (const ent of fs.readdirSync(source, { withFileTypes: true }).slice().sort((a, b) => a.name.localeCompare(b.name))) {
			if (ent.name === "cursors" && ent.isDirectory()) {
				for (const child of fs.readdirSync(path.join(source, "cursors"), { withFileTypes: true }).slice().sort((a, b) => a.name.localeCompare(b.name)))
					entries.push(classifyCursor(child.name));
				continue;
			}
			const e = classifyTop(ent.name, teamsInRules);
			if (e) entries.push(e);
			else refusals.push(`unclassified entry ${ent.name}`);
		}
	}
	const { bots, errors } = splitListedBots(o.root);
	for (const err of errors) refusals.push(err.message);
	const profiles = bots
		.filter((p) => resolveDir(p.inbox) === source)
		.map((p) => p.slug)
		.sort();
	return { slug, source, target, entries, profiles, refusals };
}

export async function migrateInbox(slug: string, o: { to?: string; root?: string; dryRun?: boolean; now?: Date; afterDetach?: () => void } = {}): Promise<string> {
	const now = o.now ?? new Date();
	const plan = planMigration(slug, o);
	const bot = findBot(slug, o.root);
	plan.refusals.push(...(await leaseRefusals(bot)));
	if (o.dryRun) return renderPlan(plan);
	if (plan.refusals.length) throw new InboxError(`refuses to migrate ${slug}:\n${plan.refusals.map((r) => `- ${r}`).join("\n")}`);
	const leases = await claimBoth(bot, now);
	try {
		const root = o.root ?? botsRoot();
		const store = openStore(plan.source, inboxOwner(plan.source, root), root);
		return withLock(store.file("ledger.tsv.lock"), ledgerLockWaitMs(), () =>
			withRulesLock(store, () => runMigration(root, bot, store, plan, now, o.afterDetach)),
		).join("\n");
	} finally {
		for (const l of leases) l.close();
	}
}

/** The whole move, already under the source's ledger and rules locks and both of its leases. */
function runMigration(root: string, bot: BotProfile, store: InboxStore, initialPlan: MigrationPlan, now: Date, afterDetach?: () => void): string[] {
	const rulesFile = path.join(initialPlan.source, "rules.yaml");
	const preRulesText = fs.readFileSync(rulesFile, "utf8");
	const preSplit = hasTeamsWatch(preRulesText) ? planSplit(preRulesText) : undefined;
	if (preSplit) checkSplitYaml(preRulesText, preSplit.half, preSplit.targetText);
	const { bots: preBots, errors: preErrors } = splitListedBots(root);
	if (preErrors.length) throw new InboxError(`refuses to migrate ${bot.slug}:\n${preErrors.map((e) => `- ${e.message}`).join("\n")}`);

	const oldOwner = store.slug;
	ensureBotImported(store);
	const plan = planMigration(bot.slug, { to: initialPlan.target, root });
	if (plan.refusals.length) throw new InboxError(`refuses to migrate ${bot.slug}:\n${plan.refusals.map((r) => `- ${r}`).join("\n")}`);

	const { source, target } = plan;
	const out = [`migrated ${bot.slug}: ${source} -> ${target}`];
	const rulesText = fs.readFileSync(rulesFile, "utf8");
	const split = hasTeamsWatch(rulesText) ? planSplit(rulesText) : undefined;
	if (split) checkSplitYaml(rulesText, split.half, split.targetText);
	const profiles = preBots.filter((p) => resolveDir(p.inbox) === source).sort((a, b) => a.slug.localeCompare(b.slug));
	afterDetach?.();
	// Snapshot every file the run changes, with its sha256, and the manifest that reverses it.
	const backup = path.join(bot.home, "migration-backups", backupStamp(now));
	const manifestEntries: ManifestEntry[] = [];
	const manifestProfiles: ManifestProfile[] = [];
	for (const e of plan.entries) {
		if (e.cls === "keep" || e.cls === "skip") continue;
		const buf = fs.readFileSync(path.join(source, e.path));
		const dst = path.join(backup, "files", e.path);
		fs.mkdirSync(path.dirname(dst), { recursive: true });
		fs.writeFileSync(dst, buf);
		manifestEntries.push({ path: e.path, cls: e.path === "rules.yaml" ? (split ? "split" : "move") : (e.cls as ManifestEntry["cls"]), sha256: sha256(buf) });
	}
	for (const p of profiles) {
		const file = path.join(p.home, "bot.yaml");
		const text = fs.readFileSync(file, "utf8");
		fs.mkdirSync(path.join(backup, "profiles"), { recursive: true });
		fs.copyFileSync(file, path.join(backup, "profiles", `${p.slug}.yaml`));
		manifestProfiles.push({ slug: p.slug, bot_yaml: `profiles/${p.slug}.yaml`, inbox_line: text.match(/^inbox:.*$/m)?.[0] ?? null });
	}
	const manifest: Manifest = {
		version: 1,
		slug: bot.slug,
		source,
		target,
		profiles: manifestProfiles,
		entries: manifestEntries,
		...(split ? { rules_split: split.split } : {}),
		at: now.toISOString(),
	};
	fs.mkdirSync(backup, { recursive: true });
	writeFileAtomic(path.join(backup, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	out.push(`backup ${backup}`);
	// The move itself.
	fs.mkdirSync(target, { recursive: true });
	fs.mkdirSync(path.join(target, "cursors"), { recursive: true });
	const move = (rel: string) => {
		const from = path.join(source, rel);
		const to = path.join(target, rel);
		try {
			fs.renameSync(from, to);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
			const sha = sha256(fs.readFileSync(from));
			fs.copyFileSync(from, to);
			if (sha256(fs.readFileSync(to)) !== sha) throw new InboxError(`copying ${rel} to ${target} changed its bytes`);
			fs.unlinkSync(from);
		}
		out.push(`moved ${from} -> ${to}`);
	};
	for (const e of plan.entries) if (e.cls === "move" && e.path !== "rules.yaml") move(e.path);
	for (const e of plan.entries)
		if (e.cls === "copy") {
			fs.copyFileSync(path.join(source, e.path), path.join(target, e.path));
			out.push(`copied ${path.join(source, e.path)} -> ${path.join(target, e.path)}`);
		}
	if (split) {
		writeFileAtomic(path.join(target, "rules.yaml"), split.targetText);
		writeFileAtomic(rulesFile, split.half);
		out.push(`split rules.yaml: ${path.join(target, "rules.yaml")} without teams_watch; ${rulesFile} keeps the teams_watch block`);
	} else if (plan.entries.some((e) => e.path === "rules.yaml")) move("rules.yaml");
	for (const p of profiles) {
		const file = path.join(p.home, "bot.yaml");
		writeFileAtomic(file, setInboxLine(fs.readFileSync(file, "utf8"), `inbox: ${JSON.stringify(target)}`));
		out.push(`repointed ${p.slug}: inbox -> ${target}`);
	}
	const newOwner = inboxOwner(target, root);
	if (newOwner !== oldOwner) {
		rekeyPartition(root, oldOwner, newOwner);
		manifest.rekey = { from: oldOwner, to: newOwner };
		writeFileAtomic(path.join(backup, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
		out.push(`rekeyed ${oldOwner} -> ${newOwner}`);
	}
	return out;
}

export async function rollbackInbox(slug: string, o: { root?: string } = {}): Promise<string> {
	const root = o.root ?? botsRoot();
	const bot = findBot(slug, o.root);
	const inbox = resolveDir(bot.inbox);
	const backupsDir = path.join(bot.home, "migration-backups");
	let found: { manifest: Manifest; dir: string } | undefined;
	if (fs.existsSync(backupsDir))
		for (const name of fs.readdirSync(backupsDir).sort().reverse()) {
			const file = path.join(backupsDir, name, "manifest.json");
			if (!fs.existsSync(file)) continue;
			const m = JSON.parse(fs.readFileSync(file, "utf8")) as Manifest;
			if (m.version === 1 && m.target === inbox && !m.rolled_back_at) {
				found = { manifest: m, dir: path.join(backupsDir, name) };
				break;
			}
		}
	if (!found) throw new InboxError(`no migration to roll back: no manifest under ${backupsDir} targets ${inbox}`);
	const { manifest, dir: backupDir } = found;
	const source = manifest.source;
	const target = manifest.target;
	const refusals: string[] = [];
	const moveBack = targetBotEntries(target, Boolean(manifest.rules_split));
	const moveBackSet = new Set(moveBack);
	const manifestMoves = manifest.entries.filter((e) => e.cls === "move").map((e) => e.path);
	for (const rel of manifestMoves) {
		if (!moveBackSet.has(rel) && !fs.existsSync(path.join(target, rel))) refusals.push(`${rel} is missing from ${target}`);
	}
	for (const rel of new Set([...moveBack, ...manifestMoves])) {
		if (pathExists(path.join(source, rel))) refusals.push(`${rel} already exists in ${source}`);
	}
	if (manifest.rules_split) {
		if (!fs.existsSync(path.join(source, "rules.yaml"))) refusals.push(`no rules.yaml at ${path.join(source, "rules.yaml")}: the teams_watch half is gone`);
		if (!fs.existsSync(path.join(target, "rules.yaml"))) refusals.push(`no rules.yaml at ${path.join(target, "rules.yaml")}`);
	}
	const { bots, errors } = splitListedBots(root);
	for (const err of errors) refusals.push(err.message);
	for (const prof of manifest.profiles) {
		const broken = errors.some((e) => e.file === path.join(root, prof.slug, "bot.yaml"));
		if (!broken && !bots.some((b) => b.slug === prof.slug))
			refusals.push(`profile ${prof.slug} of the migration is gone; restore ${path.join(backupDir, prof.bot_yaml)} by hand`);
	}
	if (refusals.length) throw new InboxError(`refuses to roll back ${slug}:\n${refusals.map((r) => `- ${r}`).join("\n")}`);
	const leases = await claimBoth(bot, new Date());
	let runOut: string[];
	try {
		// Both dirs belong to the bot the manifest names: the profiles already point back at the source by now, so the owner is recorded, not looked up.
		const legacy = openStore(source, manifest.slug, root);
		const tgt = openStore(target, manifest.slug, root);
		runOut = withLock(legacy.file("ledger.tsv.lock"), ledgerLockWaitMs(), () =>
			withRulesLock(legacy, () => withLock(tgt.file("ledger.tsv.lock"), ledgerLockWaitMs(), () => withRulesLock(tgt, () => runRollback(root, manifest, backupDir)))),
		);
	} finally {
		for (const l of leases) l.close();
	}
	const out = [`rolled back ${slug}: ${target} -> ${source}`, ...runOut];
	// Only after the locks are gone can the then-empty target dir go.
	for (const dir of [path.join(target, "cursors"), target]) {
		if (!fs.existsSync(dir)) continue;
		try {
			fs.rmdirSync(dir);
		} catch {
			out.push(`kept ${dir} (not empty)`);
		}
	}
	manifest.rolled_back_at = new Date().toISOString();
	writeFileAtomic(path.join(backupDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
	out.push(`backup kept at ${backupDir}`);
	return out.join("\n");
}

/** The whole rollback, already under both dirs' locks and both of the current inbox's leases. */
function runRollback(root: string, manifest: Manifest, backupDir: string): string[] {
	const source = manifest.source;
	const target = manifest.target;
	const out: string[] = [];
	const notes: string[] = [];
	const moveBack = targetBotEntries(target, Boolean(manifest.rules_split));
	for (const rel of moveBack) {
		if (pathExists(path.join(source, rel))) throw new InboxError(`refuses to roll back ${manifest.slug}:\n- ${rel} already exists in ${source}`);
	}
	const { bots: profiles, errors } = splitListedBots(root);
	if (errors.length) throw new InboxError(`refuses to roll back ${manifest.slug}:\n${errors.map((e) => `- ${e.message}`).join("\n")}`);
	fs.rmSync(path.join(target, "inbox.changed"), { force: true });
	const back = (rel: string) => {
		const from = path.join(target, rel);
		const to = path.join(source, rel);
		try {
			fs.renameSync(from, to);
		} catch (err) {
			if ((err as NodeJS.ErrnoException).code !== "EXDEV") throw err;
			const sha = sha256(fs.readFileSync(from));
			fs.copyFileSync(from, to);
			if (sha256(fs.readFileSync(to)) !== sha) throw new InboxError(`copying ${rel} back to ${source} changed its bytes`);
			fs.unlinkSync(from);
		}
	};
	if (moveBack.some((rel) => rel.startsWith("cursors/"))) fs.mkdirSync(path.join(source, "cursors"), { recursive: true });
	for (const rel of moveBack) {
		back(rel);
		out.push(`moved back ${path.join(target, rel)} -> ${path.join(source, rel)}`);
	}
	if (manifest.rules_split) {
		const block = fs.readFileSync(path.join(source, "rules.yaml"), "utf8"); // the teams_watch half, m365 may have rewritten it
		const targetRulesFile = path.join(target, "rules.yaml");
		const targetText = fs.readFileSync(targetRulesFile, "utf8");
		let joined: string;
		if (sha256(Buffer.from(targetText, "utf8")) === manifest.rules_split.target_sha256) {
			joined = targetText.slice(0, manifest.rules_split.offset) + block + targetText.slice(manifest.rules_split.offset);
			out.push(`rejoined rules.yaml at byte ${manifest.rules_split.offset}`);
		} else {
			const blockText = block === "" || block.endsWith("\n") ? block : `${block}\n`;
			let insertAt = -1;
			if (manifest.rules_split.next_line !== null) {
				let at = 0;
				for (const line of targetText.split("\n")) {
					if (line === manifest.rules_split.next_line) {
						insertAt = at;
						break;
					}
					at += line.length + 1;
				}
			}
			if (insertAt >= 0) {
				joined = targetText.slice(0, insertAt) + blockText + targetText.slice(insertAt);
				out.push(`rejoined rules.yaml before ${JSON.stringify(manifest.rules_split.next_line)}`);
			} else {
					const base = targetText === "" || targetText.endsWith("\n") ? targetText : `${targetText}\n`;
					joined = base + blockText;
					notes.push("rules.yaml: teams_watch appended at end (original place not found)");
				}
		}
		writeFileAtomic(path.join(source, "rules.yaml"), joined);
		fs.rmSync(targetRulesFile, { force: true });
	}
	for (const prof of manifest.profiles) {
		const p = profiles.find((b) => b.slug === prof.slug);
		if (!p) throw new InboxError(`profile ${prof.slug} of the migration is gone; restore ${path.join(backupDir, prof.bot_yaml)} by hand`);
		const file = path.join(p.home, "bot.yaml");
		writeFileAtomic(file, setInboxLine(fs.readFileSync(file, "utf8"), prof.inbox_line));
		out.push(`restored the inbox line of ${prof.slug}`);
	}
	if (manifest.rekey) {
		rekeyPartition(root, manifest.rekey.to, manifest.rekey.from);
		out.push(`rekeyed ${manifest.rekey.to} -> ${manifest.rekey.from}`);
	}
	for (const e of manifest.entries) {
		if (e.cls !== "copy") continue;
		const inTarget = path.join(target, e.path);
		const inSource = path.join(source, e.path);
		if (!fs.existsSync(inTarget)) continue;
		if (!fs.existsSync(inSource) || !fs.readFileSync(inTarget).equals(fs.readFileSync(inSource))) {
			notes.push(`kept ${inTarget} (differs from ${inSource})`);
			continue;
		}
		fs.rmSync(inTarget);
		out.push(`removed ${inTarget}`);
	}
	return [...out, ...notes];
}
