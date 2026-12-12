/**
 * The teams-digest completion contract: the receipt the prompt asks for, and the check the runner applies.
 *
 * The prompt's `{{receipt}}` is replaced by receiptInstructions(), so the text the agent reads and the shape the
 * runner parses come from RECEIPT_FIELDS here and nowhere else. The receipt is only the agent's claim, so the
 * runner also checks the agent's `--mode json` event stream: every chat `teams_chats active_since` listed, plus the
 * self-chat, needs a successful `teams_read` with `since` at or before the window's start and `until` (if given) at or
 * after its end. Every finding returned in `receipt.records` is validated at this trust boundary and written
 * in-process via `recordDirect` (`ask`) or `upsertFact` (`fact`). A chat the stream does not show as read, or whose
 * record fails validation/write, is a failed chat, whatever `receipt.complete` says. A record's `chatId` must be an
 * id the run listed (`teams_chats` prints `id:`) and read; `48:notes` is the self-chat, which that list never shows.
 * `chat` is only the display name.
 */
import { FACT_KINDS, upsertFact } from "./facts.ts";
import { clean, InboxError, recordDirect, stamp } from "./ledger.ts";
import type { InboxStore } from "./store.ts";

const SELF = { id: "48:notes", name: "self-chat" };

const KEY_RE = /^[a-z0-9][a-z0-9._-]*$/;
const META_RE = /^(?:## |(?:source|since|superseded|updated|expires): )/;
const MAX_CHAT_LEN = 200;
const MAX_KEY_LEN = 128;
const MAX_NOTE_LEN = 500;
const MAX_TEXT_LEN = 2000;

/** The receipt's fields, in the order the prompt shows them. */
const RECEIPT_FIELDS = {
	complete: "true only when every chat was read",
	chats: "how many chats you read",
	records:
		'array of findings to record; each {"chatId": "<id from teams_chats; 48:notes for the self-chat>", "chat": "<chat name>", "op": "ask" | "fact", "key": "<lowercase-key>", "kind": "<endpoint|cred|decision|owed|info; fact only>", "note": "<CHAT, WHO, MM-DD HH:MM>", "text": "<one sentence>"}; [] when none',
	failed: 'one {"chat": "<chat name>", "reason": "<what failed>"} per chat you could not fully read; [] when none',
};

export type FailedChat = { chat: string; reason: string; chatId?: string };
export type DigestRecord =
	| { chatId: string; chat: string; op: "ask"; key: string; note: string; text: string }
	| { chatId: string; chat: string; op: "fact"; key: string; kind: string; note: string; text: string };
export type DigestCheck = { summary: string; records: DigestRecord[]; failed: FailedChat[] };

/** The text that replaces `{{receipt}}` in the digest prompt. */
export function receiptInstructions(): string {
	const example = JSON.stringify({
		complete: true,
		chats: 3,
		records: [
			{
				chatId: "19:ops@thread.v2",
				chat: "Ops",
				op: "fact",
				key: "build-server",
				kind: "endpoint",
				note: "Ops, lin, 11-10 11:00",
				text: "The build server is build.example.com.",
			},
		],
		failed: [],
	});
	const fields = Object.entries(RECEIPT_FIELDS).map(([name, meaning]) => `\`${name}\`: ${meaning}`).join("; ");
	return [
		`End your reply with the receipt: one line of JSON, nothing after it, for example ${example}`,
		`Fields: ${fields}. If a teams_read call fails, retry it once; if it still fails, set "complete" to false and name the chat in "failed".`,
		"When omp elides the middle of a teams_read result (`Showing lines 1-H and T-N of N; ... elided. Read artifact://N for full output`), read every elided line before you go on, with the `read` tool: `read artifact://N:A-B` (as many reads as it takes, from H+1 to T-1). Reading outside the `read` tool does not count: the run is checked against `read` calls only. The same holds when omp elides the middle of the teams_chats list.",
		'Return every finding inside `records` (`chatId` is the `id` `teams_chats` printed for that chat — the self-chat is not in that list, and its id is `48:notes`; `chat` is the display name; `op: "ask"` also needs `key`, `note`, `text`; `op: "fact"` also needs `kind` from `endpoint|cred|decision|owed|info`; `key` matches `^[a-z0-9][a-z0-9._-]*$`). Never record secret values (passwords, tokens, keys); record where they live instead.',
	].join("\n");
}

type Event = Record<string, unknown>;
type Call = { name: string; args: Record<string, unknown>; ok: boolean; text: string; details?: Record<string, unknown> };

/** The `--mode json` stream: one event per line. A line that is not an event means the run was not in JSON mode. */
function events(stdout: string): Event[] {
	const lines = stdout.split("\n").filter((line) => line.trim());
	return lines.map((line) => {
		try {
			return JSON.parse(line) as Event;
		} catch {
			throw new InboxError(`teams digest output is not a --mode json event stream: ${line.slice(0, 120)}`);
		}
	});
}

/** Every finished tool call, with the arguments its start event carried. */
function calls(evs: Event[]): Call[] {
	const args = new Map<unknown, Record<string, unknown>>();
	for (const e of evs) if (e.type === "tool_execution_start") args.set(e.toolCallId, (e.args ?? {}) as Record<string, unknown>);
	return evs
		.filter((e) => e.type === "tool_execution_end")
		.map((e) => {
			const result = e.result as { content?: { text?: string }[]; details?: Record<string, unknown> } | undefined;
			const content = (result?.content ?? []).map((c) => c?.text ?? "").join("");
			return { name: String(e.toolName), args: args.get(e.toolCallId) ?? {}, ok: e.isError !== true, text: content, details: result?.details };
		});
}

/** The last assistant message's text. */
function finalText(evs: Event[]): string {
	const ends = evs.filter((e) => e.type === "message_end" && (e.message as { role?: string } | undefined)?.role === "assistant");
	const content = (ends.at(-1)?.message as { content?: { type?: string; text?: string }[] } | undefined)?.content ?? [];
	return content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("").trim();
}

/** The receipt: the last line of the final text, checked against RECEIPT_FIELDS. */
export function parseReceipt(text: string): { complete: boolean; records: unknown[]; failed: FailedChat[] } {
	const last = text.trim().split("\n").at(-1)?.trim() ?? "";
	let r: Record<string, unknown>;
	try {
		r = JSON.parse(last.replace(/^`+|`+$/g, ""));
	} catch {
		throw new InboxError("teams digest has no completion receipt");
	}
	const keys = Object.keys(RECEIPT_FIELDS);
	if (!r || typeof r !== "object" || Array.isArray(r) || keys.some((k) => !(k in r)) || typeof r.complete !== "boolean" || !Array.isArray(r.records) || !Array.isArray(r.failed))
		throw new InboxError(`teams digest receipt needs ${keys.join(", ")}: ${last.slice(0, 200)}`);
	const failed = (r.failed as unknown[]).map((f) => {
		const item = (f && typeof f === "object" ? f : { chat: String(f) }) as Record<string, unknown>;
		return { chat: String(item.chat ?? "unknown chat"), reason: String(item.reason ?? "reported by the agent") };
	});
	if (!r.complete && !failed.length) failed.push({ chat: "unknown chat", reason: "the receipt says incomplete and names no chat" });
	return { complete: r.complete, records: r.records, failed };
}

/** True when `value` is a time (local `YYYY-MM-DD HH:MM` or ISO-8601, as the Teams tools take it) at or before `boundary`. */
function covers(value: unknown, boundary: number): boolean {
	return typeof value === "string" && new Date(value).getTime() <= boundary;
}

/** True when a read's `until` reaches `end`: no `until` reads to now. */
function reaches(value: unknown, end: number): boolean {
	return value === undefined || (typeof value === "string" && new Date(value).getTime() >= end);
}

type Truncation = { direction?: string; totalLines?: number; outputLines?: number; headRange?: { start?: number; end: number }; tailRange?: { start: number; end?: number }; artifactId?: string };

/** The lines `read artifact://ID:...` calls showed, as [first, last] pairs. A read stops at its "Use :X to continue". */
function artifactReads(all: Call[], id: string): [number, number][] {
	// The read tool's selectors: none (the whole output), `:A-B`, `:A+C`, `:A-` / `:A` (from A on), with `:raw`
	// before or after the range; with `:raw`, a bare `:A` is that one line.
	const path = new RegExp(`^artifact://${id}(?:(:raw)?:(\\d+)(?:(-)(\\d*)|\\+(\\d+))?(:raw)?|(:raw)?)$`);
	const out: [number, number][] = [];
	for (const c of all) {
		if (c.name !== "read" || !c.ok) continue;
		const m = path.exec(String(c.args.path ?? ""));
		if (!m) continue;
		const [, rawBefore, a, dash, b, count, rawAfter] = m;
		const raw = Boolean(rawBefore || rawAfter);
		const first = a ? Number(a) : 1;
		const asked = b ? Number(b) : count ? first + Number(count) - 1 : raw && a && !dash ? first : Number.POSITIVE_INFINITY;
		// Never past what came back: omp's "Use :N to continue" marks the first line not returned, and the result holds
		// at most as many lines as its text has (notice lines included, so this bound only ever errs long by them).
		const more = /Use :(\d+) to continue\]\s*$/.exec(c.text);
		const returned = first + c.text.replace(/\n$/, "").split("\n").length - 1;
		out.push([first, Math.min(asked, more ? Number(more[1]) - 1 : returned, returned)]);
	}
	return out;
}

/**
 * The lines omp elided from a tool result that no artifact read covered, as a reason; undefined when nothing is
 * missing. Any truncation counts: a middle cut, a head-only result (tail cut) or a tail-only one (head cut).
 */
function unreadMiddle(read: Call, all: Call[]): string | undefined {
	const t = (read.details?.meta as { truncation?: Truncation } | undefined)?.truncation;
	if (!t?.direction) return undefined;
	const total = t.totalLines ?? Number.POSITIVE_INFINITY;
	const from = t.headRange ? t.headRange.end + 1 : 1;
	const to = t.tailRange ? t.tailRange.start - 1 : total;
	if (from > to) return undefined;
	const id = String(t.artifactId ?? "");
	let next = from;
	for (const [a, b] of artifactReads(all, id).sort((x, y) => x[0] - y[0])) if (a <= next && b >= next) next = b + 1;
	if (next > to) return undefined;
	return `lines ${from}-${to} of the ${read.name} output were elided by omp and lines ${next}-${to} never read from artifact://${id}`;
}

/** The text of every `read artifact://ID...` result for the artifact a truncated call spilled to. */
function artifactText(call: Call, all: Call[]): string {
	const id = (call.details?.meta as { truncation?: Truncation } | undefined)?.truncation?.artifactId;
	if (id === undefined) return "";
	const path = new RegExp(`^artifact://${id}(?::|$)`);
	return all.filter((c) => c.name === "read" && c.ok && path.test(String(c.args.path ?? ""))).map((c) => c.text).join("\n");
}

/** Validate one untrusted receipt record before writing it in-process. `chatId` is the identity; `chat` is display only. */
function validateRecord(raw: unknown): { ok: true; record: DigestRecord } | { ok: false; chatId: string; chat: string; reason: string } {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { ok: false, chatId: "", chat: "unknown chat", reason: "invalid record: expected object" };
	const rec = raw as Record<string, unknown>;
	const rawChat = typeof rec.chat === "string" ? clean(rec.chat) : "";
	const chat = rawChat.slice(0, 80) || "unknown chat";
	const chatId = typeof rec.chatId === "string" ? rec.chatId.trim() : "";
	if (!chatId || chatId.length > MAX_CHAT_LEN || /\s/.test(chatId)) {
		return { ok: false, chatId: "", chat, reason: "invalid record: chatId must be the id from teams_chats" };
	}
	const fail = (reason: string) => ({ ok: false as const, chatId, chat: rawChat || chat, reason });
	if (typeof rec.chat !== "string" || !rawChat || rec.chat.length > MAX_CHAT_LEN) {
		return fail(`invalid record: chat must be 1..${MAX_CHAT_LEN} chars`);
	}
	if (rec.op !== "ask" && rec.op !== "fact") {
		return fail("invalid record: op must be ask or fact");
	}
	if (typeof rec.key !== "string" || rec.key.length > MAX_KEY_LEN || !KEY_RE.test(rec.key)) {
		return fail(`invalid record: key must match ${KEY_RE.source} (max ${MAX_KEY_LEN} chars)`);
	}
	if (rec.op === "fact") {
		if (typeof rec.kind !== "string" || !FACT_KINDS.includes(rec.kind)) {
			return fail(`invalid record: fact kind must be one of ${FACT_KINDS.join(", ")}`);
		}
	} else if (rec.kind !== undefined && rec.kind !== null && rec.kind !== "") {
		return fail("invalid record: kind is only for fact");
	}
	if (typeof rec.text !== "string" || rec.text.length > MAX_TEXT_LEN) {
		return fail(`invalid record: text must be a string of at most ${MAX_TEXT_LEN} chars`);
	}
	const text = clean(rec.text);
	if (!text) return fail("invalid record: text must be non-empty");
	if (META_RE.test(text)) return fail("invalid record: text cannot start with facts.md metadata prefix");
	if (rec.note !== undefined && rec.note !== null && typeof rec.note !== "string") {
		return fail("invalid record: note must be a string");
	}
	const rawNote = typeof rec.note === "string" ? rec.note : "";
	if (rawNote.length > MAX_NOTE_LEN) {
		return fail(`invalid record: note must be at most ${MAX_NOTE_LEN} chars`);
	}
	const note = clean(rawNote);
	if (rec.op === "ask") return { ok: true, record: { chatId, chat: rawChat, op: "ask", key: rec.key, note, text } };
	return { ok: true, record: { chatId, chat: rawChat, op: "fact", key: rec.key, kind: rec.kind as string, note, text } };
}

const CHAT_LINE = /^- (.*)  \[[^\]]*\]  id: (\S+)$/;

/** Check one digest run's event stream against the contract for the window `since`..`until`. Throws when the run cannot be judged at all. */
export function checkDigest(stdout: string, since: string, until: string): DigestCheck {
	const boundary = new Date(since).getTime();
	const end = new Date(until).getTime();
	if (!Number.isFinite(boundary) || !Number.isFinite(end)) throw new InboxError(`teams digest window is not a time: ${since} to ${until}`);
	const evs = events(stdout);
	const all = calls(evs);
	const lists = all.filter((c) => c.name === "teams_chats" && c.ok && covers(c.args.active_since, boundary));
	if (!lists.length) throw new InboxError(`teams digest never listed the chats active since ${since}`);
	const wanted = new Map<string, string>([[SELF.id, SELF.name]]);
	const failed = new Map<string, string>();
	for (const list of lists) {
		const gap = unreadMiddle(list, all);
		if (gap) failed.set("chat list", gap);
		for (const line of `${list.text}\n${artifactText(list, all)}`.split("\n")) {
			const m = CHAT_LINE.exec(line);
			if (m) wanted.set(m[2], m[1]);
		}
	}
	const reads = all.filter((c) => c.name === "teams_read");
	const failedIds = new Map<string, string>();
	const shown = new Map<string, string>();
	const show = (chat: string, id: string, reason: string) => {
		const label = shown.has(chat) && shown.get(chat) !== id ? `${chat} (${id})` : chat;
		if (failed.has(label)) return;
		failed.set(label, reason);
		shown.set(label, id);
	};
	for (const [id, name] of wanted) {
		const mine = reads.filter((c) => (c.args.target === "self" ? SELF.id : c.args.chat_id) === id || (!c.args.chat_id && c.args.chat === name));
		const read = mine.filter((c) => c.ok && covers(c.args.since, boundary) && reaches(c.args.until, end));
		const gaps = read.map((c) => unreadMiddle(c, all));
		if (gaps.some((g) => g === undefined)) continue;
		const err = mine.find((c) => !c.ok);
		const reason = gaps[0] ?? (err ? `teams_read failed: ${err.text.slice(0, 120)}` : mine.length ? `teams_read did not read since ${since} until ${until}` : "never read");
		failedIds.set(id, reason);
		show(name, id, reason);
	}
	const text = finalText(evs);
	const receipt = parseReceipt(text);
	const verified = new Set([...wanted.keys()].filter((id) => !failedIds.has(id)));
	const validated: DigestRecord[] = [];
	for (const item of receipt.records) {
		const res = validateRecord(item);
		if (!res.ok) {
			if (res.chatId) failedIds.set(res.chatId, failedIds.get(res.chatId) ?? res.reason);
			if (res.chatId) show(res.chat, res.chatId, res.reason);
			else if (!failed.has(res.chat)) failed.set(res.chat, res.reason);
		} else if (!verified.has(res.record.chatId) || failedIds.has(res.record.chatId)) {
			show(res.record.chat, res.record.chatId, failedIds.get(res.record.chatId) ?? `record for a chat not read: ${res.record.chatId}`);
		} else {
			validated.push(res.record);
		}
	}
	for (const f of receipt.failed) if (!failed.has(f.chat)) failed.set(f.chat, f.reason);
	const records = validated.filter((r) => !failedIds.has(r.chatId));
	const summary = text.split("\n").slice(0, -1).join("\n").trim() || `read ${wanted.size} chat(s)`;
	return { summary, records, failed: [...failed].map(([chat, reason]) => ({ chat, reason, ...(shown.has(chat) ? { chatId: shown.get(chat) } : {}) })) };
}

/** Write validated digest records in-process via `recordDirect` (`ask`) and `upsertFact` (`fact`); any error marks its chat failed. */
export function applyDigestRecords(store: InboxStore, check: DigestCheck): FailedChat[] {
	const failed = new Map(check.failed.map((f) => [f.chat, f]));
	const failedIds = new Set(check.failed.flatMap((f) => (f.chatId ? [f.chatId] : [])));
	const at = stamp();
	for (const rec of check.records) {
		if (failed.has(rec.chat) || failedIds.has(rec.chatId)) continue;
		try {
			if (rec.op === "ask") {
				recordDirect(store, "ask-wayne", "notify", rec.key, rec.text, "teams-digest", rec.note, "");
			} else {
				upsertFact(store, rec.kind, rec.key, rec.text, ["teams-digest", rec.note].filter(Boolean).join(" "), at);
			}
		} catch (e) {
			const reason = e instanceof Error ? e.message : String(e);
			failed.set(rec.chat, { chat: rec.chat, chatId: rec.chatId, reason: `inbox write failed: ${reason.slice(0, 120)}` });
			failedIds.add(rec.chatId);
		}
	}
	return [...failed.values()];
}
