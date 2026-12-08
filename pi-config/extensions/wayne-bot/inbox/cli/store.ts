/**
 * One bot's inbox state dir, the first argument of every in-process inbox function. No inbox code reads the
 * directory from process state, so two bots hosted in one process never touch each other's files.
 */
import * as os from "node:os";
import * as path from "node:path";
import { BotNotFound, defaultBotSlug, findBot } from "../../bots/registry.ts";
import { InboxError } from "./ledger.ts";

export interface InboxStore {
	/** Absolute inbox state dir of one bot. */
	readonly dir: string;
	/** A path under the dir. */
	file(...parts: string[]): string;
	/** Child-process env: WAYNE_BOT_INBOX pointing at the dir. WAYNE_INBOX_DIR is m365's variable and is not set here, so a job child keeps the m365 dir it inherited. */
	env(): Record<string, string>;
}

export function openStore(dir: string): InboxStore {
	if (!path.isAbsolute(dir)) throw new InboxError(`the inbox dir must be absolute, got '${dir}'`);
	return { dir, file: (...parts: string[]) => path.join(dir, ...parts), env: () => ({ WAYNE_BOT_INBOX: dir }) };
}

/**
 * The m365 extension's inbox dir, the one its Teams watch list lives in. Same resolution as
 * `WATCH_LIST` in m365/teams/watch-list.ts: `$WAYNE_INBOX_DIR`, else `~/.wayne/inbox`.
 */
export function m365Dir(): string {
	return process.env.WAYNE_INBOX_DIR ?? path.join(os.homedir(), ".wayne", "inbox");
}

/**
 * The CLI entry's store: `--bot` first, then $WAYNE_BOT_INBOX, then $WAYNE_INBOX_DIR, then the default bot's
 * profile. WAYNE_INBOX_DIR stays m365's variable; it is the fallback so a child launched before WAYNE_BOT_INBOX
 * existed still resolves its bot inbox. A missing default profile is no silent fallback: the deploy step creates
 * it (`bot new wayne --name Wayne --inbox ~/.wayne/inbox`) before this build takes over the inbox.
 */
export function cliStore(argv: { bot?: string }): InboxStore {
	if (argv.bot !== undefined) return openStore(findBot(argv.bot).inbox);
	const fromEnv = process.env.WAYNE_BOT_INBOX ?? process.env.WAYNE_INBOX_DIR;
	if (fromEnv !== undefined) return openStore(fromEnv);
	const slug = defaultBotSlug();
	try {
		return openStore(findBot(slug).inbox);
	} catch (e) {
		if (e instanceof BotNotFound)
			throw new BotNotFound(slug, `create the default profile first: bot new ${slug} --name Wayne --inbox ~/.wayne/inbox`);
		throw e;
	}
}
