/**
 * `bot rm <slug>`: remove a bot's profile dir. The refusals are the ones that would strand live state: an enabled
 * bot, a live lease is held, unarchived inbox rows, the default bot, and an inbox dir shared with
 * another profile (the shared rule keeps the owner question out of removal: any sharer is refused).
 *
 * Only the profile dir goes. An inbox dir inside it goes with it; one outside stays. Archived rows and every other
 * record in wayne-bot.sqlite stay, keyed by the removed slug; a still-unimported legacy archive whose inbox goes
 * with the profile is imported there first, so it survives the removal. The row counts are peeked, never
 * imported: a dry run and a refusal write nothing.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { InboxError } from "../inbox/cli/ledger.ts";
import { storeForBot } from "../inbox/cli/store.ts";
import { stateDbPath } from "../state/db.ts";
import { peekRowCounts, readArchive } from "../state/rows.ts";
import { syncColleagues } from "./colleagues.ts";
import { BotConfigError, BotNotFound, SLUG, botsRoot, defaultBotSlug, findBot, leaseIds, listBots, type BotProfile } from "./registry.ts";

/** One held lease, as `pi-ext-m365/lease` lists it. */
export interface LeaseOwner {
	chatId: string;
	pid: number;
	sessionId: string;
	cwd: string;
	since: string;
}

export interface LeaseApi {
	describeOwner: (o: LeaseOwner) => string;
	listOwners: () => Promise<LeaseOwner[]>;
}

export interface RemoveDeps {
	/** The bots root; default `botsRoot()`. */
	root?: string;
	/** The lease reader; default pi-ext-m365's `lease` module. */
	lease?: LeaseApi;
}

/** True when `child` is `parent` or a path under it. Both sides are resolved first. */
export function isInsideOrEqual(child: string, parent: string): boolean {
	const c = path.resolve(child);
	const p = path.resolve(parent);
	return c === p || c.startsWith(p + path.sep);
}

/**
 * m365's lease module. Dynamic on purpose: `bots/cli.ts` loads this file for every bot verb, and a static import
 * would make `bot ls`, `bot enable` and the rest require pi-ext-m365's node_modules. Same as `bot ls`.
 */
async function leaseModule(): Promise<LeaseApi> {
	try {
		return await import("pi-ext-m365/lease");
	} catch (e) {
		throw new InboxError(`wb bot rm needs the pi-ext-m365 dependency (its lease module lists hosts): ${e instanceof Error ? e.message : String(e)}`);
	}
}

/**
 * Remove the profile `slug`. Returns the output text. `opts.yes` false changes nothing and prints the plan.
 * A refusal throws InboxError before anything is touched.
 */
export async function removeBot(slug: string, opts: { yes: boolean }, deps: RemoveDeps = {}): Promise<string> {
	const root = deps.root ?? botsRoot();
	// The slug names a folder under root: an unchecked `../x` would reach outside it.
	if (!SLUG.test(slug) || !fs.existsSync(path.join(root, slug, "bot.yaml"))) throw new BotNotFound(slug, "nothing to remove");
	const bot = findBot(slug, root);
	if (bot.enabled) throw new InboxError(`refuses to remove ${slug}: it is enabled; run 'wb bot disable ${slug}' first`);
	if (slug === defaultBotSlug()) throw new InboxError(`refuses to remove ${slug}: it is the default bot`);

	const inbox = path.resolve(bot.inbox);
	const others = listBots(root).filter((p): p is BotProfile => !(p instanceof BotConfigError) && p.slug !== slug);
	const sharers = others.filter((p) => path.resolve(p.inbox) === inbox).map((p) => p.slug);
	if (sharers.length > 0) throw new InboxError(`refuses to remove ${slug}: its inbox ${bot.inbox} is shared with ${sharers.join(", ")}`);
	// rmSync(bot.home) deletes everything under it. An exact inbox match is not enough: another bot's inbox or home
	// nested inside this home would go with it.
	const nested = others.flatMap((p) => {
		const hits: string[] = [];
		if (isInsideOrEqual(p.inbox, bot.home)) hits.push(`inbox ${p.inbox}`);
		if (isInsideOrEqual(p.home, bot.home)) hits.push(`home ${p.home}`);
		return hits.length > 0 ? [`${p.slug} (${hits.join(", ")})`] : [];
	});
	if (nested.length > 0) throw new InboxError(`refuses to remove ${slug}: ${nested.join("; ")} lies inside ${bot.home}`);

	const lease = deps.lease ?? (await leaseModule());
	const ids = new Set(Object.values(leaseIds(bot)));
	const owners = await lease.listOwners();
	const held = owners.filter((o) => ids.has(o.chatId));
	if (held.length > 0) {
		throw new InboxError(
			`refuses to remove ${slug}: a live lease is held:\n${held.map((o) => `- ${o.chatId} held by ${lease.describeOwner(o)}`).join("\n")}`,
		);
	}

	const store = storeForBot(bot);
	// Peeked counts: a dry run and a refusal write nothing — an unimported bot's legacy rows are read, never imported.
	const counts = peekRowCounts(store);
	if (counts.live > 0) {
		throw new InboxError(`refuses to remove ${slug}: ${counts.live} unarchived inbox row(s); close them with 'inbox --bot ${slug} done' first`);
	}

	const inside = isInsideOrEqual(inbox, bot.home);
	if (!opts.yes) {
		const archivedLine =
			counts.imported || counts.archive === 0
				? `${counts.archive} archived row(s) stay in ${stateDbPath(root)}`
				: inside
					? `${counts.archive} unimported legacy archived row(s) would be imported into ${stateDbPath(root)} before removal`
					: `${counts.archive} unimported legacy archived row(s) stay in ${bot.inbox}`;
		return [
			`would remove ${bot.home}`,
			inside ? `inbox ${bot.inbox} goes with it` : `inbox ${bot.inbox} stays`,
			archivedLine,
			"rerun with --yes to remove",
		].join("\n");
	}

	// The inbox goes with the home: a still-unimported legacy archive is imported first, so its rows survive the removal.
	if (!counts.imported && counts.archive > 0 && inside) readArchive(store);
	fs.rmSync(bot.home, { recursive: true });
	const { changed, errors } = syncColleagues(root);
	return [`removed ${slug}`, `colleagues: refreshed ${changed.length} bot(s)`, ...errors.map((e) => `warning: ${e}`)].join("\n");
}
