/**
 * One bot's inbox, the first argument of every in-process inbox function. The inbox dir holds the bot's files
 * (rules.yaml, facts.md, cursors); its rows and every other bot-scoped record live in the state database under
 * the bots root, partitioned by the bot's slug. No inbox code reads the slug or the directory from process state,
 * so two bots hosted in one process never touch each other's records.
 */
import * as os from "node:os";
import * as path from "node:path";
import { type BotProfile, BotConfigError, BotNotFound, botsRoot, defaultBotSlug, findBot, listBots, SLUG, slugForCwd } from "../../bots/registry.ts";
import type { BotScope } from "../../state/db.ts";
import { InboxError } from "./ledger.ts";

export interface InboxStore extends BotScope {
	/** Absolute inbox state dir of one bot. */
	readonly dir: string;
	/** Overrides the state database's lock wait (12 s by default); the injection hook uses 200 ms. */
	readonly busyTimeoutMs?: number;
	/** A path under the dir. */
	file(...parts: string[]): string;
	/** Child-process env: WAYNE_BOT_INBOX pointing at the dir. WAYNE_INBOX_DIR is m365's variable and is not set here, so a job child keeps the m365 dir it inherited. */
	env(): Record<string, string>;
}

/** The store of the bot `slug` whose inbox is `dir`. `dir` must be absolute and `slug` must match the registry's SLUG. */
export function openStore(dir: string, slug: string, root = botsRoot(), opts: { busyTimeoutMs?: number } = {}): InboxStore {
	if (!path.isAbsolute(dir)) throw new InboxError(`the inbox dir must be absolute, got '${dir}'`);
	// RegExp.test coerces a missing slug to "undefined", which the pattern accepts: check the type first.
	if (typeof slug !== "string" || !SLUG.test(slug)) throw new InboxError(`bot slug '${String(slug)}' must match ${SLUG}`);
	return {
		dir,
		slug,
		root,
		busyTimeoutMs: opts.busyTimeoutMs,
		file: (...parts: string[]) => path.join(dir, ...parts),
		env: () => ({ WAYNE_BOT_INBOX: dir }),
	};
}

/**
 * The slug of the bot that owns the inbox `dir`. One profile names it: that bot. Several name it: the one enabled
 * bot, when exactly one is enabled. Otherwise the directory has no single owner and this throws, naming the bots.
 */
export function inboxOwner(dir: string, root = botsRoot()): string {
	return ownerAmong(dir, listBots(root), root);
}

/** `inboxOwner`'s rule over profiles already read from `root`, so a caller can ask about a planned change to them. */
export function ownerAmong(dir: string, listed: Array<BotProfile | BotConfigError>, root: string): string {
	const want = path.resolve(dir);
	// A profile that does not parse names no inbox, so it can only be the owner when it is the dir's parent folder: that one fails loud.
	const broken = listed.find((p): p is BotConfigError => p instanceof BotConfigError && path.dirname(p.file) === path.dirname(want));
	if (broken) throw broken;
	const named = listed.filter((p): p is BotProfile => !(p instanceof BotConfigError) && path.resolve(p.inbox) === want);
	if (named.length === 0) throw new BotConfigError(root, `no bot profile uses inbox ${dir}`);
	if (named.length === 1) return named[0].slug;
	const enabled = named.filter((p) => p.enabled);
	if (enabled.length === 1) return enabled[0].slug;
	const bots = (enabled.length ? enabled : named).map((p) => p.slug).join(", ");
	if (enabled.length > 1) throw new BotConfigError(named[0].home, `inbox ${dir} is shared by enabled bots ${bots}; give each its own inbox or disable one`);
	const own = named.find((p) => p.home === path.dirname(want));
	if (own) return own.slug;
	throw new BotConfigError(named[0].home, `inbox ${dir} is shared by disabled bots ${bots}; enable the one that owns it`);
}

/**
 * The store of one bot profile: its inbox, owned by the bot the profile names. The bots root is the profile's own
 * parent folder, the root it was read from, so a profile resolves its owner in the same tree it came from.
 */
export function storeForBot(bot: BotProfile, opts: { busyTimeoutMs?: number } = {}): InboxStore {
	const root = path.dirname(bot.home);
	return openStore(bot.inbox, inboxOwner(bot.inbox, root), root, opts);
}

/**
 * The m365 extension's inbox dir, the one its Teams watch list lives in. Same resolution as
 * `WATCH_LIST` in m365/teams/watch-list.ts: `$WAYNE_INBOX_DIR`, else `~/.wayne/inbox`.
 */
export function m365Dir(): string {
	return process.env.WAYNE_INBOX_DIR ?? path.join(os.homedir(), ".wayne", "inbox");
}

/**
 * The CLI entry's store: `--bot` first, then $WAYNE_BOT_INBOX, then `slugForCwd(process.cwd())`, then $WAYNE_INBOX_DIR,
 * then the default bot's profile. WAYNE_INBOX_DIR stays m365's variable; it is the fallback so a child launched before
 * WAYNE_BOT_INBOX existed still resolves its bot inbox. A missing default profile is no silent fallback: the deploy step
 * creates it (`wb bot new wayne --name Wayne --inbox ~/.wayne/inbox`) before this build takes over the inbox.
 */
export function cliStore(argv: { bot?: string }): InboxStore {
	if (argv.bot !== undefined) return storeForBot(findBot(argv.bot));
	if (process.env.WAYNE_BOT_INBOX !== undefined) return openStore(process.env.WAYNE_BOT_INBOX, inboxOwner(process.env.WAYNE_BOT_INBOX));
	const cwdSlug = slugForCwd(process.cwd());
	if (cwdSlug !== undefined) return storeForBot(findBot(cwdSlug));
	if (process.env.WAYNE_INBOX_DIR !== undefined) return openStore(process.env.WAYNE_INBOX_DIR, inboxOwner(process.env.WAYNE_INBOX_DIR));
	const slug = defaultBotSlug();
	try {
		return storeForBot(findBot(slug));
	} catch (e) {
		if (e instanceof BotNotFound)
			throw new BotNotFound(slug, `create the default profile first: wb bot new ${slug} --name Wayne --inbox ~/.wayne/inbox`);
		throw e;
	}
}
