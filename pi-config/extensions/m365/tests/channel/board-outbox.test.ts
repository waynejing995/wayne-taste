/**
 * Unit I10: durable channel board outbox (`channel-hooks.ts`). Covers U38.
 *
 *   unshare -rn bun test --preload ./tests/channel/preload.ts ./tests/channel/board-outbox.test.ts
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { type ChannelBoardEvent, emitChannelBoardEvent, onChannelBoardEvent } from "../../teams/channel-hooks.ts";

const REGISTRY_KEY = Symbol.for("pi-ext-m365.channel-hooks");
const OUTBOX = join(process.env.WAYNE_INBOX_DIR!, "channel-board-outbox");
const TEAM = "team-outbox";
const CHANNEL = "19:fake-personal@thread.v2";

const resolved = (rootId: string): ChannelBoardEvent => ({ type: "resolved", teamId: TEAM, channelId: CHANNEL, rootId });
const root = (rootId: string): ChannelBoardEvent => ({ type: "root", by: "bot", teamId: TEAM, channelId: CHANNEL, rootId, title: `card ${rootId}` });
const FLUSH = resolved("flush");

/** A fresh registry, as a new process starts with; the outbox directory is left as it is. */
function restartProcess() {
	delete (globalThis as Record<symbol, unknown>)[REGISTRY_KEY];
}

const pending = () => (existsSync(OUTBOX) ? readdirSync(OUTBOX).filter((name) => name.endsWith(".json")) : []);

/**
 * Resolves once the replay a registration started has finished: an emit's drain is queued behind the
 * drain in flight, and the emit resolves only after its own drain, so FLUSH is delivered last.
 */
const flush = () => emitChannelBoardEvent(FLUSH);

const cleanups: Array<() => void> = [];
const originalWarn = console.warn;

beforeEach(() => {
	restartProcess();
	rmSync(OUTBOX, { recursive: true, force: true });
});

afterEach(() => {
	while (cleanups.length) cleanups.pop()?.();
	console.warn = originalWarn;
	restartProcess();
	rmSync(OUTBOX, { recursive: true, force: true });
});

describe("U38: durable channel board outbox", () => {
	test("an event emitted with no listener waits on disk and a listener registered after a restart gets it once", async () => {
		await emitChannelBoardEvent(resolved("1"));
		expect(pending()).toHaveLength(1);

		restartProcess();
		const got: ChannelBoardEvent[] = [];
		cleanups.push(onChannelBoardEvent((e) => void got.push(e)));
		await flush();

		expect(got).toEqual([resolved("1"), FLUSH]);
		expect(pending()).toEqual([]);
	});

	test("a throwing listener keeps the file, holds back a later event, and both are delivered in order on the next emit", async () => {
		const warnings: string[] = [];
		console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
		let failing = true;
		const got: string[] = [];
		cleanups.push(
			onChannelBoardEvent((e) => {
				if (failing) throw new Error("card write down");
				got.push(e.type === "root" ? e.rootId : `resolved ${e.rootId}`);
			}),
		);

		await emitChannelBoardEvent(root("1"));
		await emitChannelBoardEvent(resolved("2"));
		expect(got).toEqual([]);
		expect(pending()).toHaveLength(2);
		// Draining stops at the blocked root, so the resolved is never offered to the listener while it waits.
		expect(warnings.length).toBeGreaterThan(0);
		expect(warnings.every((w) => w === "[m365:channel-hooks] root listener failed: card write down")).toBe(true);

		failing = false;
		await emitChannelBoardEvent(resolved("3"));
		expect(got).toEqual(["1", "resolved 2", "resolved 3"]);
		expect(pending()).toEqual([]);
	});

	test("a file is removed only after every listener resolved for it", async () => {
		const fast: ChannelBoardEvent[] = [];
		const gate = Promise.withResolvers<void>();
		cleanups.push(onChannelBoardEvent(() => gate.promise));
		cleanups.push(onChannelBoardEvent((e) => void fast.push(e)));

		const emitted = emitChannelBoardEvent(resolved("1"));
		expect(pending()).toHaveLength(1);
		expect(fast).toEqual([]);

		gate.resolve();
		await emitted;
		expect(fast).toEqual([resolved("1")]);
		expect(pending()).toEqual([]);
	});

  test("a root then a resolved emitted while the listener is down are replayed in that order", async () => {
    await emitChannelBoardEvent(root("1"));
    await emitChannelBoardEvent(resolved("1"));
    expect(pending()).toHaveLength(2);

    restartProcess();
    const got: ChannelBoardEvent[] = [];
    cleanups.push(onChannelBoardEvent((e) => void got.push(e)));
    await flush();

    expect(got).toEqual([root("1"), resolved("1"), FLUSH]);
    expect(pending()).toEqual([]);
  });

  test("a listener that already resolved a file is not offered it again while a failing one retries", async () => {
    console.warn = () => {};
    let failing = true;
    const ok: ChannelBoardEvent[] = [];
    const bad: ChannelBoardEvent[] = [];
    cleanups.push(onChannelBoardEvent((e) => void ok.push(e)));
    cleanups.push(
      onChannelBoardEvent((e) => {
        if (failing) throw new Error("card write down");
        bad.push(e);
      }),
    );

    await emitChannelBoardEvent(resolved("1"));
    expect(ok).toEqual([resolved("1")]);
    expect(bad).toEqual([]);
    expect(pending()).toHaveLength(1);

    failing = false;
    await emitChannelBoardEvent(resolved("2"));
    // ok already resolved file 1, so it is never offered it again; bad gets it on its retry.
    expect(ok).toEqual([resolved("1"), resolved("2")]);
    expect(bad).toEqual([resolved("1"), resolved("2")]);
    expect(pending()).toEqual([]);
  });

  test("a throwing listener holds back later files for itself only; other listeners continue", async () => {
    const warnings: string[] = [];
    console.warn = (...args: unknown[]) => warnings.push(args.map(String).join(" "));
    let failing = true;
    const ok: ChannelBoardEvent[] = [];
    const bad: string[] = [];
    cleanups.push(onChannelBoardEvent((e) => void ok.push(e)));
    cleanups.push(
      onChannelBoardEvent((e) => {
        if (failing) throw new Error("card write down");
        bad.push(e.type === "root" ? e.rootId : `resolved ${e.rootId}`);
      }),
    );

    await emitChannelBoardEvent(root("1"));
    expect(ok).toEqual([root("1")]);
    expect(pending()).toHaveLength(1);

    // The failing listener is held back at the root, but ok still gets the resolved behind it.
    await emitChannelBoardEvent(resolved("2"));
    expect(ok).toEqual([root("1"), resolved("2")]);
    expect(bad).toEqual([]);
    expect(pending()).toHaveLength(2);
    expect(warnings.every((w) => w === "[m365:channel-hooks] root listener failed: card write down")).toBe(true);

    failing = false;
    await flush();
    // The failing listener gets the held-back root first, so later events never overtake it.
    expect(bad).toEqual(["1", "resolved 2", "resolved flush"]);
    expect(ok).toEqual([root("1"), resolved("2"), FLUSH]);
    expect(pending()).toEqual([]);
  });

  test("unsubscribing the failing listener retires a file the remaining listeners already resolved", async () => {
    console.warn = () => {};
    let failing = true;
    const ok: ChannelBoardEvent[] = [];
    cleanups.push(onChannelBoardEvent((e) => void ok.push(e)));
    const unsubBad = onChannelBoardEvent(() => {
      if (failing) throw new Error("card write down");
    });

    await emitChannelBoardEvent(resolved("1"));
    expect(ok).toEqual([resolved("1")]);
    expect(pending()).toHaveLength(1);

    unsubBad();
    // Only the failing listener was missing from file 1's record, so it can go now.
    expect(pending()).toEqual([]);

    await flush();
    expect(ok).toEqual([resolved("1"), FLUSH]);
    expect(pending()).toEqual([]);
  });
});
