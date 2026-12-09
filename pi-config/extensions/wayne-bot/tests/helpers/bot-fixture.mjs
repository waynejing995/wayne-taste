/**
 * A bot profile on disk for tests: `<root>/<slug>/bot.yaml` with the fields `inboxOwner` and `findBot` read.
 * Nothing else about the profile is written; tests that need SOUL.md or the inbox template call `createBot`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Writes the profile of bot `slug` under `root`. `inbox` is an absolute dir (default `<root>/<slug>/inbox`); `enabled`
 * defaults to true and is written only when false, so the file reads like a hand-written profile.
 */
export function makeBot(root, slug, { inbox, enabled = true, name = slug } = {}) {
	const home = join(root, slug);
	mkdirSync(home, { recursive: true });
	const dir = inbox ?? join(home, "inbox");
	const lines = [`id: ${slug}-id`, `name: ${JSON.stringify(name)}`, `inbox: ${JSON.stringify(dir)}`];
	if (!enabled) lines.push("enabled: false");
	writeFileSync(join(home, "bot.yaml"), `${lines.join("\n")}\n`);
	return { slug, home, inbox: dir };
}
