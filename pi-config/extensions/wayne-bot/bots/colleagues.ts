/**
 * Managed `## Colleague Bots` roster in every bot's `SOUL.md`, derived from `$WAYNE_BOTS_DIR/<slug>/bot.yaml`.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { BotConfigError, botsRoot, listBots, type BotProfile } from "./registry.ts";

export const BEGIN = "<!-- wayne-bot:colleagues:begin -->";
export const END = "<!-- wayne-bot:colleagues:end -->";

const HEADING = "## Colleague Bots";

function cell(value: string): string {
	return value.replaceAll("|", "\\|").replace(/\r?\n/g, " ");
}

/** Render the managed block including BEGIN and END markers for `self` viewing `bots`. */
export function renderColleagues(self: string, bots: BotProfile[]): string {
	const sorted = bots.slice().sort((a, b) => a.slug.localeCompare(b.slug));
	const lines = [
		BEGIN,
		"_Generated from `bot.yaml` — run `wb bot new|edit|enable|disable|rm` to change it._",
		"",
		"| Bot | Name | Role | Status | Home |",
		"| --- | --- | --- | --- | --- |",
	];
	for (const bot of sorted) {
		const who = bot.slug === self ? `${bot.slug} (you)` : bot.slug;
		const role = bot.role ? bot.role : "—";
		const status = bot.enabled ? "enabled" : "disabled";
		lines.push(`| ${cell(who)} | ${cell(bot.name)} | ${cell(role)} | ${status} | ${cell(bot.home)} |`);
	}
	lines.push(END);
	return lines.join("\n");
}

/**
 * Insert or replace `block` inside `text` without altering any text outside the managed markers.
 * Throws on malformed markers (only one present, or END before BEGIN).
 */
export function applyColleagues(text: string, block: string): string {
	const beginIdx = text.indexOf(BEGIN);
	const endIdx = text.indexOf(END);

	if (beginIdx !== -1 && endIdx === -1) {
		throw new Error(`malformed colleague markers: found ${BEGIN} without ${END}`);
	}
	if (beginIdx === -1 && endIdx !== -1) {
		throw new Error(`malformed colleague markers: found ${END} without ${BEGIN}`);
	}
	if (beginIdx !== -1 && endIdx !== -1) {
		if (endIdx < beginIdx) {
			throw new Error(`malformed colleague markers: ${END} appears before ${BEGIN}`);
		}
		if (text.indexOf(BEGIN, beginIdx + BEGIN.length) !== -1 || text.indexOf(END, endIdx + END.length) !== -1) {
			throw new Error(`malformed colleague markers: duplicate ${BEGIN} or ${END}`);
		}
		return `${text.slice(0, beginIdx)}${block}${text.slice(endIdx + END.length)}`;
	}

	const headingMatch = /^## Colleague Bots$/m.exec(text);
	if (headingMatch) {
		const headingEnd = headingMatch.index + headingMatch[0].length;
		const before = text.slice(0, headingEnd);
		const after = text.slice(headingEnd);
		return after ? `${before}\n\n${block}${after}` : `${before}\n\n${block}\n`;
	}

	if (text === "") return `${HEADING}\n\n${block}\n`;
	const sep = text.endsWith("\n") ? "\n" : "\n\n";
	return `${text}${sep}${HEADING}\n\n${block}\n`;
}

/**
 * Refresh the `## Colleague Bots` block in every valid bot's `SOUL.md` under `root`.
 * Writes atomically only when the content changes; skips broken profiles and records errors without stopping.
 */
export function syncColleagues(root = botsRoot()): { changed: string[]; errors: string[] } {
	const entries = listBots(root);
	const bots: BotProfile[] = [];
	const errors: string[] = [];
	for (const entry of entries) {
		if (entry instanceof BotConfigError) errors.push(entry.message);
		else bots.push(entry);
	}

	const changed: string[] = [];
	for (const bot of bots) {
		const soulPath = path.join(bot.home, "SOUL.md");
		try {
			const block = renderColleagues(bot.slug, bots);
			let current: string | undefined;
			try {
				current = fs.readFileSync(soulPath, "utf8");
			} catch (e) {
				if ((e as NodeJS.ErrnoException)?.code !== "ENOENT") throw e;
			}
			const next = current === undefined ? `${HEADING}\n\n${block}\n` : applyColleagues(current, block);
			if (next === current) continue;
			const tmpPath = path.join(bot.home, `SOUL.md.${process.pid}.tmp`);
			fs.writeFileSync(tmpPath, next, "utf8");
			try {
				fs.renameSync(tmpPath, soulPath);
			} catch (e) {
				try {
					fs.unlinkSync(tmpPath);
				} catch {}
				throw e;
			}
			changed.push(bot.slug);
		} catch (e) {
			errors.push(`${soulPath}: ${e instanceof Error ? e.message : String(e)}`);
		}
	}

	return { changed, errors };
}
