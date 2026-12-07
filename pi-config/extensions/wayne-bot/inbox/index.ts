/**
 * Legacy default-bot inbox delivery kept until I7 moves delivery into `bots/home.ts`.
 *
 * Binds the default bot's home lease on `session_start` (main interactive session) so cards keep
 * flowing between I6 and I7. Scheduler, `/inbox`, `AgentTailer`, `checkThens`, tools, and guards
 * moved to `index.ts` and `bots/host.ts`.
 */
import * as fs from "node:fs";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claim, type WatchLease } from "pi-ext-m365/lease";
import { leaseIds } from "../bots/registry.ts";
import { setStatusPart } from "../core/status-row.ts";
import { card, type Row } from "./card.ts";
import { isSetUp } from "./cli/setup.ts";
import type { InboxStore } from "./cli/store.ts";
import { LAUNCHER, PUSHED, readCursor, readRows, writeCursor } from "./delivery.ts";

const BACKSTOP_MS = 60_000;

export default function legacyDelivery(pi: ExtensionAPI, getStore: () => InboxStore | undefined): void {
	let lease: WatchLease | undefined;
	let ctx: ExtensionContext | undefined;
	let store: InboxStore | undefined;
	let dirWatch: fs.FSWatcher | undefined;
	let timer: ReturnType<typeof setInterval> | undefined;
	let held: Row[] = [];
	let error = "";

	function renderStatus(): void {
		if (!ctx?.hasUI) return;
		const t = ctx.ui.theme;
		const status = `◉inbox${error ? ` ⚠ ${error}` : ""}`;
		setStatusPart(ctx.ui, "inbox", lease || error ? t.fg(error ? "error" : "dim", status) : undefined);
	}

	function scan(): void {
		if (!lease || !store) return;
		try {
			const cursor = readCursor(store) ?? 0;
			const known = Math.max(cursor, ...held.map((r) => Number(r.id)));
			const fresh = readRows(store).filter((r) => Number(r.id) > known && PUSHED.has(r.action));
			held.push(...fresh);
			error = "";
		} catch (e) {
			error = String(e instanceof Error ? e.message : e);
		}
		renderStatus();
		flush();
	}

	function flush(): void {
		if (!ctx || !store || held.length === 0 || !ctx.isIdle()) return;
		const rows = held;
		held = [];
		pi.sendMessage(
			{ customType: "inbox", content: card(store, rows, LAUNCHER), display: true, details: { ids: rows.map((r) => r.id) } },
			{ triggerTurn: rows.some((r) => r.action === "do") },
		);
		writeCursor(store, Math.max(...rows.map((r) => Number(r.id))));
	}

	function stop(): void {
		dirWatch?.close();
		clearInterval(timer);
		lease?.close();
		dirWatch = timer = lease = store = undefined;
		held = [];
		error = "";
		if (ctx?.hasUI) setStatusPart(ctx.ui, "inbox", undefined);
		ctx = undefined;
	}

	async function start(c: ExtensionContext, targetStore: InboxStore): Promise<void> {
		if (lease || !isSetUp(targetStore)) return;
		const homeId = leaseIds({ id: "", name: "", enabled: true, home: "", inbox: targetStore.dir }).home;
		const claimed = await claim({
			chatId: homeId,
			label: "wayne inbox",
			pid: process.pid,
			sessionId: c.sessionManager.getSessionId(),
			cwd: c.cwd,
			since: new Date().toISOString(),
		});
		if ("owner" in claimed) return;
		lease = claimed.lease;
		ctx = c;
		store = targetStore;
		try {
			dirWatch = fs.watch(targetStore.dir, () => scan());
			timer = setInterval(() => scan(), BACKSTOP_MS);
			timer.unref?.();
			scan();
		} catch (e) {
			stop();
			throw e;
		}
	}

	pi.on("session_start", async (_event, c) => {
		if (c.agent?.kind !== "main" || !c.hasUI) return;
		const target = getStore();
		if (!target) return;
		await start(c, target).catch((e) => {
			console.error("[wayne-bot] legacy delivery start failed:", e);
		});
	});

	pi.on("agent_end", async () => {
		setTimeout(flush, 0);
	});

	pi.on("session_switch", async (_event, c) => {
		if (c.agent && c.agent.kind !== "main") return;
		stop();
	});

	pi.on("session_shutdown", async (_event, c) => {
		if (c?.agent && c.agent.kind !== "main") return;
		stop();
	});
}
