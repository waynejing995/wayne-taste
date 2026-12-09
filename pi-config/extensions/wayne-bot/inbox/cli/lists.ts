/**
 * The program-kept `schedule` definition list in rules.yaml.
 *
 * rules.yaml is hand-written, so only one list's block is rewritten in place (core/rules-block.ts): every other
 * byte stays as the user wrote it. Callers hold the rules lock around read + write.
 * Items are dumped the way PyYAML's safe_dump wrote them (single quotes, nested lists not indented), so
 * rewrites of an existing file stay close to what was there.
 */
import * as fs from "node:fs";
import YAML from "yaml";
import { replaceBlock } from "pi-ext-m365/rules-block";
import { RUN_FIELDS } from "../../state/schedule.ts";
import { InboxError, readRulesFile } from "./ledger.ts";
import type { InboxStore } from "./store.ts";

export type Item = Record<string, unknown>;

export interface ListSection {
	key: string;
	/** The comment line written above the key; its first words find an old header to replace. */
	header: string;
}

export const SCHEDULE_LIST: ListSection = {
	key: "schedule",
	header: "# Scheduled jobs. Written by `inbox schedule add|rm`; run by the m365 inbox extension and `inbox schedule run`.\n",
};

export function readList(store: InboxStore, list: ListSection): Item[] {
	const items = readRulesFile(store)[list.key] ?? [];
	if (!Array.isArray(items)) throw new InboxError(`${store.file("rules.yaml")}: \`${list.key}\` must be a list`);
	return items as Item[];
}

/** The rules.yaml text with this list's block rewritten, where it is (appended when missing); every other byte stays. */
export function listText(text: string, list: ListSection, items: Item[]): string {
	const dump = YAML.stringify(items, { version: "1.1", singleQuote: true, indentSeq: false, lineWidth: 80 });
	const body = items.length ? `${list.key}:\n${dump.replace(/\n$/, "").split("\n").map((line) => `  ${line}`).join("\n")}\n` : `${list.key}: []\n`;
	// The header's first words find an older wording of it (e.g. "… Written by `inbox.py agent add|rm` …") to replace.
	const lead = list.header.split(" ").slice(0, 4).join(" ");
	return replaceBlock(text, list.key, lead, list.header + body);
}

/** Rewrite only the `schedule` definitions block of the store's rules.yaml; refuses any run field. */
export function writeList(store: InboxStore, list: ListSection, items: Item[]): void {
	if (list.key !== SCHEDULE_LIST.key) throw new InboxError(`writeList handles ${SCHEDULE_LIST.key} only, not ${list.key}`);
	for (const item of items) {
		for (const field of RUN_FIELDS) {
			if (field in item && item[field] !== undefined) {
				throw new InboxError(`schedule definition for '${String(item.name ?? "")}' must not carry runtime field '${field}'`);
			}
		}
	}
	const file = store.file("rules.yaml");
	const text = fs.existsSync(file) ? fs.readFileSync(file, "utf8") : "";
	const tmp = `${file}.${process.pid}.tmp`;
	fs.mkdirSync(store.dir, { recursive: true });
	fs.writeFileSync(tmp, listText(text, list, items));
	fs.renameSync(tmp, file);
}
