/**
 * Unit I7: personal-channel board hooks (`channel-hooks.ts` + `core.ts` emit sites + `teams_send.board`)
 * and package boundary check (no m365 source imports wayne-bot). Covers U30 and U32.
 *
 *   unshare -rn bun test --preload ./tests/channel/preload.ts ./tests/channel/board-hooks.test.ts
 */
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Backend } from "../../teams/backend.ts";
import type * as ChannelHooksModule from "../../teams/channel-hooks.ts";
import { type ChannelBoardEvent, emitChannelBoardEvent, onChannelBoardEvent } from "../../teams/channel-hooks.ts";
import { createTeams, type TeamsHost } from "../../teams/core.ts";
import { cursorKey } from "../../teams/cursor-store.ts";
import type { RawSkypeMessage } from "../../teams/skype.ts";

const TEAM = "team-hooks";
const CHANNEL = "19:fake-personal@thread.skype";
const SHARED = "19:fake-shared@thread.skype";
const ME = "00000000-0000-4000-8000-000000000001";
const OTHER = "00000000-0000-4000-8000-000000000002";
const SESSION = "sess-hooks";

if (!process.env.WAYNE_INBOX_DIR) throw new Error("WAYNE_INBOX_DIR is not set: preload must run first");

type ToolResult = { content: { type: string; text: string }[]; details: Record<string, unknown> };
type Tool = { name: string; execute(id: string, params: Record<string, unknown>, signal: undefined, onUpdate: undefined, ctx: unknown): Promise<ToolResult> };

const raw = (id: string, text: string, author = ME, extra: Partial<RawSkypeMessage> = {}): RawSkypeMessage => ({
	id,
	from: `https://example.test/contacts/8:orgid:${author}`,
	imdisplayname: "Synthetic User",
	composetime: `2026-01-01T00:${String(Number(id) % 60).padStart(2, "0")}:00Z`,
	content: text,
	...extra,
});

const cleanups: Array<() => void> = [];
const originalInterval = globalThis.setInterval;
const originalWarn = console.warn;

afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	globalThis.setInterval = originalInterval;
	console.warn = originalWarn;
	rmSync(join(process.env.WAYNE_INBOX_DIR!, "cursors"), { recursive: true, force: true });
});

function setupHarness(opts: { members?: (addr: { teamId: string; channelId: string }) => Promise<{ membershipType: string; memberOids: string[] }> } = {}) {
	rmSync(join(process.env.WAYNE_INBOX_DIR!, "cursors"), { recursive: true, force: true });
	const stream: RawSkypeMessage[] = [];
	const events: ChannelBoardEvent[] = [];
	cleanups.push(onChannelBoardEvent((e) => void events.push(e)));

	let poll: (() => Promise<void>) | undefined;
	let sendSeq = 100;
	const tools = new Map<string, Tool>();
	const ctx = { cwd: "/tmp", isIdle: () => true, ui: { notify: () => {} }, sessionManager: { getSessionId: () => SESSION } };

	const defaultMembers = async (addr: { teamId: string; channelId: string }) =>
		addr.channelId === SHARED ? { membershipType: "standard", memberOids: [ME, OTHER] } : { membershipType: "private", memberOids: [ME] };

	const backend = {
		resolveChannel: async (a: { teamId?: string; channelId?: string }) => ({
			teamId: a.teamId ?? TEAM,
			channelId: a.channelId ?? CHANNEL,
			label: a.channelId === SHARED ? "Shared" : "Personal",
		}),
		me: async () => ({ oid: ME, name: "Synthetic User" }),
		channelMembers: opts.members ?? defaultMembers,
		channelStream: async (_a: unknown, size: number, cursor?: string) => {
			const all = [...stream].sort((a, b) => (BigInt(String(b.id)) < BigInt(String(a.id)) ? -1 : 1));
			const start = cursor === undefined ? 0 : Number(cursor);
			return { raw: all.slice(start, start + size), older: start + size < all.length ? String(start + size) : undefined };
		},
		reactChannel: async () => {},
		send: async (target: { kind: string }) => {
			if (target.kind !== "channel") return undefined;
			const id = `1700000000${sendSeq++}`;
			return { id, webUrl: `https://teams.test/l/message/${id}` };
		},
		selfMessages: async () => [],
		chatsPage: async () => ({ chats: [] }),
	} as unknown as Backend;

	globalThis.setInterval = ((fn: () => Promise<void>) => {
		poll = fn;
		return { unref() {} };
	}) as unknown as typeof setInterval;

	const teams = createTeams({
		backend,
		registerTool: (t) => void tools.set(t.name, t as unknown as Tool),
		exec: async () => ({ code: 0, stdout: "", stderr: "" }),
		sendMessage: () => {},
		sendUserMessage: () => {},
	} as TeamsHost);

	cleanups.push(() => teams.stopAllWatches());

	const call = async (name: string, params: Record<string, unknown>) => {
		const t = tools.get(name);
		if (!t) throw new Error(`missing tool ${name}`);
		const r = await t.execute("call", params, undefined, undefined, ctx);
		return r.content.map((c) => c.text).join("\n");
	};

	const start = (channelId = CHANNEL, mode: "personal" | "shared" = "personal", policy?: string) =>
		teams.startChannelWatch(ctx, { teamId: TEAM, channelId, mode, policy });

	const tick = async () => {
		if (!poll) throw new Error("watch timer missing");
		await poll();
	};

	return { stream, events, start, tick, call, teams, key: cursorKey({ teamId: TEAM, channelId: CHANNEL }) };
}

describe("U30: channel-hooks registry and personal-channel emit sites", () => {
	test("registry shares listeners via globalThis Symbol.for across module copies and isolates listener failures", async () => {
		const seen: ChannelBoardEvent[] = [];
		const unsub = onChannelBoardEvent((e) => {
			seen.push(e);
		});
		cleanups.push(unsub);

		// Second module instance in the same process must share the same globalThis listener set (intentional module-boundary test).
		const copy = (await import(`../../teams/channel-hooks.ts?copy=${Date.now()}`)) as typeof ChannelHooksModule;
		const copySeen: ChannelBoardEvent[] = [];
		const unsubCopy = copy.onChannelBoardEvent((e) => {
			copySeen.push(e);
		});
		cleanups.push(unsubCopy);

		const unsubBad = copy.onChannelBoardEvent(() => {
			throw new Error("boom");
		});
		cleanups.push(unsubBad);

		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));

		await emitChannelBoardEvent({ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: "42" });
		expect(seen).toMatchObject([{ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: "42" }]);
		expect(copySeen).toMatchObject([{ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: "42" }]);
		expect(warnings).toEqual(["[m365:channel-hooks] resolved listener failed: boom"]);

		unsub();
		unsubBad();
		await copy.emitChannelBoardEvent({ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: "43" });
		expect(seen).toHaveLength(1);
		expect(copySeen).toHaveLength(2);
	});

	test("Wayne root in personal watch emits root/wayne; replies and shared-mode prompts emit nothing", async () => {
		const h = setupHarness();
		h.stream.push(raw("1", "baseline"));
		await h.start(CHANNEL, "personal");

		// 1. Root with subject
		h.stream.push(raw("2", "Body text\nSecond line", ME, { properties: { subject: "Subject wins" } }));
		// 2. Root without subject, multi-line >120 chars -> first line capped at 120 chars
		const longFirst = "A".repeat(140);
		h.stream.push(raw("3", `${longFirst}\nSecond line`, ME));
		// 3. Reply in thread "1" -> must NOT emit root
		h.stream.push(raw("4", "Reply to baseline", ME, { rootMessageId: "1" }));

		await h.tick();
		await Promise.resolve();

		expect(h.events).toMatchObject([
			{ type: "root", by: "wayne", teamId: TEAM, channelId: CHANNEL, rootId: "2", title: "Subject wins" },
			{ type: "root", by: "wayne", teamId: TEAM, channelId: CHANNEL, rootId: "3", title: "A".repeat(120) },
		]);

		// Shared channel command root must NOT emit root/wayne
		h.teams.stopAllWatches();
		h.events.length = 0;
		h.stream.length = 0;
		h.stream.push(raw("10", "baseline"));
		await h.start(SHARED, "shared", "answer commands");
		h.stream.push(raw("11", "omp: do something", ME));
		await h.tick();
		await Promise.resolve();
		expect(h.events).toEqual([]);
	});

	test("teams_send emits root/bot with default decision and explicit board, skips board=none, reply_to, and non-personal", async () => {
		const h = setupHarness();

		// 1. No watch held -> falls back to verifyPersonal; default board is "decision", title uses subject ?? title ?? message
		await h.call("teams_send", {
			target: "channel",
			team_id: TEAM,
			channel_id: CHANNEL,
			subject: "Approve deploy",
			title: "Card title",
			message: "Line one\nLine two",
		});
		// 2. No subject -> uses card title and explicit board
		await h.call("teams_send", {
			target: "channel",
			team_id: TEAM,
			channel_id: CHANNEL,
			board: "work",
			title: "Worker run",
			message: "Details",
		});
		// 3. No subject or title -> uses first line of message (<=120 chars)
		await h.call("teams_send", {
			target: "channel",
			team_id: TEAM,
			channel_id: CHANNEL,
			board: "alert",
			message: `${"B".repeat(130)}\nIgnored second line`,
		});
		// 4. board: "none" -> no event
		await h.call("teams_send", {
			target: "channel",
			team_id: TEAM,
			channel_id: CHANNEL,
			board: "none",
			message: "Silent root",
		});
		// 5. reply_to set -> no event
		await h.call("teams_send", {
			target: "channel",
			team_id: TEAM,
			channel_id: CHANNEL,
			reply_to: "1700000000100",
			message: "Thread reply",
		});
		// 6. Non-personal channel -> no event
		await h.call("teams_send", {
			target: "channel",
			team_id: TEAM,
			channel_id: SHARED,
			message: "Shared root",
		});
		// 7. Self-chat -> no event
		await h.call("teams_send", {
			target: "self",
			message: "Self note",
		});

		expect(h.events).toMatchObject([
			{
				type: "root",
				by: "bot",
				teamId: TEAM,
				channelId: CHANNEL,
				rootId: "1700000000100",
				title: "Approve deploy",
				link: "https://teams.test/l/message/1700000000100",
				board: "decision",
			},
			{
				type: "root",
				by: "bot",
				teamId: TEAM,
				channelId: CHANNEL,
				rootId: "1700000000101",
				title: "Worker run",
				link: "https://teams.test/l/message/1700000000101",
				board: "work",
			},
			{
				type: "root",
				by: "bot",
				teamId: TEAM,
				channelId: CHANNEL,
				rootId: "1700000000102",
				title: "B".repeat(120),
				link: "https://teams.test/l/message/1700000000102",
				board: "alert",
			},
		]);

		// Held personal watch uses watch mode without extra channelMembers query; listener throw does not fail send
		let memberCalls = 0;
		const watched = setupHarness({
			members: async () => {
				memberCalls++;
				return { membershipType: "private", memberOids: [ME] };
			},
		});
		watched.stream.push(raw("1", "baseline"));
		await watched.start(CHANNEL, "personal");
		const callsAfterStart = memberCalls;
		cleanups.push(
			onChannelBoardEvent(() => {
				throw new Error("listener exploded");
			}),
		);
		console.warn = () => {};
		const sendOut = await watched.call("teams_send", {
			target: "channel",
			team_id: TEAM,
			channel_id: CHANNEL,
			board: "routine",
			message: "Watched bot root",
		});
		expect(sendOut).toContain("Posted a card");
		expect(memberCalls).toBe(callsAfterStart);
		expect(watched.events).toHaveLength(1);
		expect(watched.events[0]).toMatchObject({ type: "root", by: "bot", board: "routine", title: "Watched bot root" });
	});

	test("teams_react ✅ on personal root emits resolved even without Lists board config; ignores remove, reply_to, other emoji, and non-personal", async () => {
		const h = setupHarness();

		// 1. Personal root ✅ (no rules.yaml Lists board configured) -> emits resolved
		await h.call("teams_react", { team_id: TEAM, channel_id: CHANNEL, message_id: "1700000000200", reaction: "✅" });
		// 2. Variation selector ✅️ -> emits resolved
		await h.call("teams_react", { team_id: TEAM, channel_id: CHANNEL, message_id: "1700000000201", reaction: "\u2705\ufe0f" });
		// 3. remove: true -> none
		await h.call("teams_react", { team_id: TEAM, channel_id: CHANNEL, message_id: "1700000000200", reaction: "✅", remove: true });
		// 4. reply_to set -> none
		await h.call("teams_react", { team_id: TEAM, channel_id: CHANNEL, message_id: "1700000000202", reply_to: "1700000000200", reaction: "✅" });
		// 5. Other emoji -> none
		await h.call("teams_react", { team_id: TEAM, channel_id: CHANNEL, message_id: "1700000000200", reaction: "👍" });
		// 6. Non-personal channel -> none
		await h.call("teams_react", { team_id: TEAM, channel_id: SHARED, message_id: "1700000000200", reaction: "✅" });

		expect(h.events).toMatchObject([
			{ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: "1700000000200" },
			{ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: "1700000000201" },
		]);
	});
});

describe("U39: synchronous handover to channel-hooks listeners", () => {
	test("every listener has run, in order, with an id on the event, before emit returns; a throwing listener does not stop the rest; no outbox is written", () => {
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
		const calls: string[] = [];
		const got: Array<{ id: string; type: string; rootId: string }> = [];
		cleanups.push(onChannelBoardEvent(() => void calls.push("first")));
		cleanups.push(
			onChannelBoardEvent(() => {
				calls.push("throws");
				throw new Error("card write down");
			}),
		);
		cleanups.push(
			onChannelBoardEvent((e) => {
				calls.push("third");
				got.push({ id: e.id, type: e.type, rootId: e.rootId });
			}),
		);

		emitChannelBoardEvent({ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: "900" });
		expect(calls).toEqual(["first", "throws", "third"]);
		expect(got).toHaveLength(1);
		expect(got[0]).toMatchObject({ type: "resolved", rootId: "900" });
		expect(warnings).toEqual(["[m365:channel-hooks] resolved listener failed: card write down"]);
		expect(existsSync(join(process.env.WAYNE_INBOX_DIR!, "channel-board-outbox"))).toBe(false);
	});

	test("an emit with no listener is logged as dropped", () => {
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
		emitChannelBoardEvent({ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: "901" });
		expect(warnings).toEqual(["[m365:channel-hooks] resolved dropped: no listener"]);
	});

	test("ids are unique and sort by emit order within one process", () => {
		const ids: string[] = [];
		cleanups.push(onChannelBoardEvent((e) => void ids.push(e.id)));
		for (let i = 0; i < 50; i++) emitChannelBoardEvent({ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId: String(i) });
		expect(new Set(ids).size).toBe(50);
		expect(ids.every((id) => /^\d{13}-\d+-[0-9a-f]+$/.test(id))).toBe(true);
		expect([...ids].sort()).toEqual(ids);
	});
});

describe("U32: package boundary", () => {
	function walkSources(dir: string): string[] {
		const out: string[] = [];
		for (const entry of readdirSync(dir, { withFileTypes: true })) {
			if (entry.name === "node_modules" || entry.name === "tests" || entry.name.startsWith(".")) continue;
			const full = join(dir, entry.name);
			if (entry.isDirectory()) out.push(...walkSources(full));
			else if (/\.(ts|mts|js|mjs)$/.test(entry.name)) out.push(full);
		}
		return out;
	}

	test("no m365 source file imports or depends on wayne-bot", () => {
		const m365Root = resolve(import.meta.dir, "../..");
		const pkg = JSON.parse(readFileSync(join(m365Root, "package.json"), "utf8")) as {
			dependencies?: Record<string, string>;
			devDependencies?: Record<string, string>;
		};
		expect(Object.keys(pkg.dependencies ?? {})).not.toContain("wayne-bot");
		expect(Object.keys(pkg.devDependencies ?? {})).not.toContain("wayne-bot");

		const sources = walkSources(m365Root);
		expect(sources.length).toBeGreaterThan(0);
		for (const file of sources) {
			const text = readFileSync(file, "utf8");
			const imports = [...text.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/gm)];
			for (const m of imports) {
				const spec = m[1] ?? m[2] ?? "";
				expect(spec, `${file} must not import wayne-bot`).not.toMatch(/(?:^|\/)wayne-bot(?:$|\/)/);
			}
		}
	});
});
