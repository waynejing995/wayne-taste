/**
 * The user's standing notes in the inbox directory, read fresh on every use: an edit applies to the next card or
 * prompt, and no file means no note. They are the user's own text, so they sit outside the untrusted fence.
 *   card-note.md: said on each card that wakes the agent (inbox and Teams watch), so it survives compaction.
 *   personal-channel-note.md: said on each instruction prompt from a verified personal channel only.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

function readInboxNote(filename: string): string {
	const file = path.join(process.env.WAYNE_INBOX_DIR ?? path.join(os.homedir(), ".wayne", "inbox"), filename);
	try {
		return fs.readFileSync(file, "utf8").trim();
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return "";
		throw e;
	}
}

export function cardNote(): string {
	return readInboxNote("card-note.md");
}

export function personalChannelNote(): string {
	return readInboxNote("personal-channel-note.md");
}
