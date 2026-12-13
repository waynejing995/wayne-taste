/**
 * HomeBinding: a main interactive session working in a bot's folder (`$WAYNE_BOTS_DIR/<slug>` or below)
 * is that bot's home. Binds the `wayne-inbox:<inbox>` lease, watches that bot's inbox dir, delivers
 * `notify`/`do` ledger rows as `inbox` cards when idle and not compacting, and releases on leaving.
 *
 * Every consumer calls `await syncHome(ctx)` against the live cwd (`sessionManager.getCwd()`) before reading `homeBot()`, so a
 * `/move` between bot folders never uses the previous bot's store, lease, or rows.
 */
import * as fs from "node:fs";
import type { Server } from "node:net";
import * as path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claim, describeOwner, type WatchLease } from "pi-ext-m365/lease";
import { startBoardAuto } from "./board-auto-child.ts";
import { listenBell, type BellReply } from "../board/bell.ts";
import { openBoard } from "../state/board.ts";
import { drainWakes, wakeIdsInBranch } from "../board/wake.ts";
import { setStatusPart } from "../core/status-row.ts";
import { card, type Row } from "../inbox/card.ts";
import { markTurnRunning, readJobs, settleTurnFire, type Job } from "../inbox/cli/jobs.ts";
import { storeForBot, type InboxStore } from "../inbox/cli/store.ts";
import { LAUNCHER, PUSHED, readCursor, readRows, writeCursor } from "../inbox/delivery.ts";
import { DIR_DEBOUNCE_MS } from "./clock.ts";
import { syncColleagues } from "./colleagues.ts";
import { botsRoot, findBot, leaseIds, slugForCwd, type BotProfile } from "./registry.ts";
import { removePeer, writePeer } from "./peers.ts";
import { callDaemon } from "../daemon/control.ts";
import { readLive } from "../state/rows.ts";

export type SyncHomeResult = { bound: BotProfile } | { owner: string } | { none: true };

type SendFn = (
	message: { customType: string; content: string; display: boolean; details?: Record<string, unknown> },
	options: { triggerTurn: boolean },
) => void;
type StatusFn = (line: string | undefined) => void;

interface Binding {
	bot: BotProfile;
	store: InboxStore;
	lease: WatchLease;
	sessionId: string;
	watcher: fs.FSWatcher | undefined;
	debounce: ReturnType<typeof setTimeout> | undefined;
	bell: Server | undefined;
	wakesSent: Set<number>;
}

let binding: Binding | undefined;
let lastCtx: ExtensionContext | undefined;
let heldOwner: string | undefined;
let lastHomeError: string | undefined;
let boardError: string | undefined;
let bellError: string | undefined;
let daemonDown = false;
let openIncidents = 0;
let compacting = false;
let syncGen = 0;
let inFlight: Promise<void> | undefined;
let pendingKey: string | undefined;
let pendingPromise: Promise<SyncHomeResult> | undefined;
let sendFn: SendFn | undefined;
let statusFn: StatusFn | undefined;

export function configureHome(opts: { send?: SendFn; status?: StatusFn }): void {
	if (opts.send !== undefined) sendFn = opts.send;
	if (opts.status !== undefined) statusFn = opts.status;
}

export function homeBot(): BotProfile | undefined {
	return binding?.bot;
}

export function homeOwner(): string | undefined {
	return heldOwner;
}

export function homeError(): string | undefined {
	return lastHomeError ?? boardError ?? bellError;
}

export function homeCtx(): ExtensionContext | undefined {
	return lastCtx;
}

/** Live cwd for `ctx`: `sessionManager.getCwd()` reflects `/move` even on a cached `ctx`. */
export function liveCwd(ctx: ExtensionContext): string {
	return ctx.sessionManager.getCwd();
}

export function setCompacting(value: boolean): void {
	compacting = value;
}

function renderStatus(): void {
	const errors = [lastHomeError, boardError, bellError].filter((e): e is string => !!e);
	const incidents = binding && openIncidents > 0 ? `·${openIncidents}⚠` : "";
	const daemon = daemonDown ? " ⚠ wayne-botd down" : "";
	const marks = errors.map((e) => ` ⚠ ${e}`).join("");
	// A session outside any bot home shows the inbox part only when there is an error to name.
	const head = binding ? `◉inbox ${binding.bot.slug}${incidents}` : errors.length ? "◉inbox" : undefined;
	const line = head === undefined ? undefined : `${head}${daemon}${marks}`;
	if (statusFn) {
		statusFn(line);
		return;
	}
	if (!lastCtx?.hasUI) return;
	const theme = lastCtx.ui.theme;
	setStatusPart(lastCtx.ui, "inbox", line === undefined ? undefined : theme.fg(errors.length ? "error" : "dim", line));
}

function reportError(e: unknown): void {
	lastHomeError = e instanceof Error ? e.message : String(e);
	renderStatus();
}

function closeLease(lease: WatchLease | undefined): void {
	if (!lease) return;
	try {
		lease.close();
	} catch {}
}

function claimHome(bot: BotProfile, sessionId: string, cwd: string) {
	return claim({
		chatId: leaseIds(bot).home,
		label: `wayne-bot home ${bot.slug}`,
		pid: process.pid,
		sessionId,
		cwd,
		since: new Date().toISOString(),
	});
}

function releaseBinding(): void {
	if (!binding) return;
	const old = binding;
	binding = undefined;
	clearTimeout(old.debounce);
	old.debounce = undefined;
	try {
		old.watcher?.close();
	} catch {}
	old.watcher = undefined;
	old.bell?.close();
	old.bell = undefined;
	bellError = undefined;
	try {
		removePeer(old.bot.slug, process.pid);
	} catch (e) {
		reportError(e);
	}
	closeLease(old.lease);
}

function startWatcher(b: Binding): void {
	if (b.watcher || !fs.existsSync(b.bot.inbox)) return;
	try {
		b.watcher = fs.watch(b.bot.inbox, () => {
			if (binding !== b) return;
			clearTimeout(b.debounce);
			b.debounce = setTimeout(() => {
				b.debounce = undefined;
				if (binding !== b) return;
				void refresh();
			}, DIR_DEBOUNCE_MS);
			b.debounce.unref?.();
		});
		b.watcher.unref?.();
		b.watcher.on("error", (e) => {
			console.error(`[wayne-bot ${b.bot.slug}] home inbox watch error:`, e);
			try {
				b.watcher?.close();
			} catch {}
			if (binding === b) b.watcher = undefined;
		});
	} catch (e) {
		console.error(`[wayne-bot ${b.bot.slug}] home fs.watch failed:`, e);
	}
}

/**
 * The board part of `flushAll`: this bound home's pending board wakes. The idle, compacting and folder guards
 * have already passed; a board error answers busy and keeps the rows pending for the next trigger.
 */
function drainBoard(b: Binding, ctx: ExtensionContext, send: SendFn): BellReply {
	const busy: BellReply = { state: "busy", delivered: [] };
	let db: DatabaseSync | undefined;
	try {
		db = openBoard({ busyTimeoutMs: 200, create: false });
		const reply: BellReply = db
			? drainWakes(db, b.bot.slug, send, b.wakesSent, () => wakeIdsInBranch(ctx.sessionManager.getBranch()))
			: { state: "idle-empty", delivered: [] };
		if (boardError !== undefined) {
			boardError = undefined;
			renderStatus();
		}
		return reply;
	} catch (e) {
		boardError = e instanceof Error ? e.message : String(e);
		renderStatus();
		return busy;
	} finally {
		db?.close();
	}
}

function deliverInbox(b: Binding, send: SendFn): void {
	const { store } = b;
	try {
		const cursor = readCursor(store) ?? 0;
		const fresh: Row[] = readRows(store).filter((r) => Number(r.id) > cursor && PUSHED.has(r.action));
		if (fresh.length > 0) {
			send(
				{
					customType: "inbox",
					content: card(store, fresh, `${LAUNCHER} --bot ${b.bot.slug} inbox`),
					display: true,
					details: { ids: fresh.map((r) => r.id) },
				},
				{ triggerTurn: fresh.some((r) => r.action === "do") },
			);
			writeCursor(store, Math.max(...fresh.map((r) => Number(r.id))));
			lastHomeError = undefined;
		}
	} catch (e) {
		lastHomeError = e instanceof Error ? e.message : String(e);
	}
}

/**
 * Deliver everything this bound home holds: inbox rows past the cursor, waiting turn fires, then board wakes.
 * Every trigger (doorbell ring, debounced inbox dir, bind, agent end, compaction end) comes through here. A busy,
 * compacting, moved-away or non-idle session answers without delivering; the rows stay pending. Never awaits.
 * Returns the board part's reply: the doorbell's answer.
 */
export function flushAll(): BellReply {
	if (!binding || !lastCtx || !sendFn) return { state: "busy", delivered: [] };
	if (compacting) return { state: "compacting", delivered: [] };
	const b = binding;
	const ctx = lastCtx;
	const send = sendFn;
	if (slugForCwd(liveCwd(ctx)) !== b.bot.slug) {
		void syncHome(ctx);
		return { state: "busy", delivered: [] };
	}
	if (typeof ctx.isIdle === "function" && !ctx.isIdle()) return { state: "busy", delivered: [] };
	deliverInbox(b, send);
	renderStatus();
	offerTurns(ctx);
	return drainBoard(b, ctx, send);
}

async function syncTransition(ctx: ExtensionContext, slug: string, sessionId: string, gen: number): Promise<SyncHomeResult> {
	if (gen !== syncGen) return { none: true };

	// Same folder, different session id (/resume or /new): re-claim immediately with the new session id, keeping watcher.
	if (binding && binding.bot.slug === slug) {
		if (binding.sessionId === sessionId) return { bound: binding.bot };
		const b = binding;
		closeLease(b.lease);
		const res = await claimHome(b.bot, sessionId, liveCwd(ctx));
		if (gen !== syncGen) {
			if ("lease" in res) closeLease(res.lease);
			if (binding === b) releaseBinding();
			return { none: true };
		}
		if ("owner" in res) {
			if (binding === b) releaseBinding();
			heldOwner = describeOwner(res.owner);
			lastHomeError = undefined;
			renderStatus();
			return { owner: heldOwner };
		}
		b.lease = res.lease;
		b.sessionId = sessionId;
		// The old session is gone. A wake sent into it but not yet in a branch can never be acknowledged
		// there, and keeping its id would stop the new session from receiving it.
		b.wakesSent = new Set();
		heldOwner = undefined;
		lastHomeError = undefined;
		try {
			writePeer(b.bot, { pid: process.pid, cwd: liveCwd(ctx), sessionId });
		} catch (e) {
			reportError(e);
		}
		renderStatus();
		flushAll();
		void refreshDaemonMark();
		return { bound: b.bot };
	}

	let bot: BotProfile;
	try {
		bot = findBot(slug);
	} catch (e) {
		heldOwner = undefined;
		reportError(e);
		return { none: true };
	}

	const res = await claimHome(bot, sessionId, liveCwd(ctx));

	if (gen !== syncGen) {
		if ("lease" in res) closeLease(res.lease);
		return { none: true };
	}

	if ("owner" in res) {
		heldOwner = describeOwner(res.owner);
		lastHomeError = undefined;
		renderStatus();
		return { owner: heldOwner };
	}

	let bell: Server | undefined;
	try {
		bell = await listenBell(bot.slug, () => flushAll());
		bellError = undefined;
	} catch (e) {
		bellError = e instanceof Error ? e.message : String(e);
	}
	if (gen !== syncGen) {
		bell?.close();
		closeLease(res.lease);
		return { none: true };
	}

	const store = storeForBot(bot);
	heldOwner = undefined;
	lastHomeError = undefined;
	binding = { bot, store, lease: res.lease, sessionId, watcher: undefined, debounce: undefined, bell, wakesSent: new Set() };
	try {
		writePeer(bot, { pid: process.pid, cwd: liveCwd(ctx), sessionId });
	} catch (e) {
		reportError(e);
	}
	startWatcher(binding);
	renderStatus();
	flushAll();
	void refreshDaemonMark();
	startBoardAuto("drain");
	try {
		const { errors } = syncColleagues();
		if (errors.length && !lastHomeError) reportError(errors.join("; "));
	} catch (e) {
		if (!lastHomeError) reportError(e);
	}
	return { bound: bot };
}

/**
 * Align the process's HomeBinding with live cwd. Main interactive sessions only (`kind === "main"`
 * and `hasUI !== false`). Releases a moved-away binding synchronously so stale bot state is never used.
 */
export function syncHome(ctx: ExtensionContext): Promise<SyncHomeResult> {
	if (ctx.agent?.kind !== "main" || ctx.hasUI === false) return Promise.resolve({ none: true });
	lastCtx = ctx;
	const slug = slugForCwd(liveCwd(ctx));
	const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";

	if (binding && binding.bot.slug !== slug) {
		releaseBinding();
	}

	if (!slug) {
		syncGen++;
		pendingKey = undefined;
		pendingPromise = undefined;
		heldOwner = undefined;
		lastHomeError = undefined;
		renderStatus();
		return Promise.resolve({ none: true });
	}

	if (binding && !inFlight && binding.bot.slug === slug && binding.sessionId === sessionId) {
		return Promise.resolve({ bound: binding.bot });
	}

	const key = `${slug}\0${sessionId}`;
	if (pendingPromise && pendingKey === key) {
		return pendingPromise;
	}

	const gen = ++syncGen;
	const run = (inFlight ?? Promise.resolve()).then(() => syncTransition(ctx, slug, sessionId, gen));
	pendingKey = key;
	pendingPromise = run;
	const clear = () => {
		if (pendingPromise === run) {
			pendingKey = undefined;
			pendingPromise = undefined;
			inFlight = undefined;
		}
	};
	inFlight = run.then(clear, clear);
	return run;
}

export type TurnDelivery = "sent" | "waiting" | "no-home";

/** Offer one waiting fire to this process's home. Sends only after the running mark applied. */
export function deliverTurn(bot: BotProfile, job: Job, fire: string, ctx: ExtensionContext = lastCtx!): TurnDelivery {
	if (!binding || binding.bot.slug !== bot.slug || job.turn_fire?.fire !== fire) return "no-home";
	if (ctx && slugForCwd(liveCwd(ctx)) !== binding.bot.slug) {
		void syncHome(ctx);
		return "no-home";
	}
	if (compacting || (typeof ctx?.isIdle === "function" && !ctx.isIdle())) return "waiting";
	const attempts = job.turn_fire.attempts;
	const applied = markTurnRunning(binding.store, job.name, fire, attempts, {
		pid: process.pid,
		session: binding.sessionId,
	});
	if (!applied || !sendFn || job.action.kind !== "turn") return applied ? "sent" : "waiting";
	sendFn(
		{
			customType: "wayne-bot-turn",
			content: job.action.text,
			display: true,
			details: { marker: `${job.name}:${fire}:${attempts + 1}` },
		},
		{ triggerTurn: true },
	);
	return "sent";
}

function offerTurns(ctx: ExtensionContext): void {
	if (!binding || !sendFn) return;
	if (slugForCwd(liveCwd(ctx)) !== binding.bot.slug) return;
	let jobs: Job[];
	try {
		jobs = readJobs(binding.store);
	} catch (e) {
		reportError(e);
		return;
	}
	for (const job of jobs) {
		if (job.turn_fire?.state === "waiting") deliverTurn(binding.bot, job, job.turn_fire.fire, ctx);
	}
}

/** Re-align with the live cwd, then deliver whatever is due. Makes no control-socket call. */
export async function refresh(ctx: ExtensionContext | undefined = lastCtx): Promise<void> {
	const target = ctx ?? lastCtx;
	if (!target) return;
	try {
		await syncHome(target);
		flushAll();
	} catch (e) {
		reportError(e);
	}
}

/**
 * Ask wayne-botd for its status and set the down mark, and count the bound bot's open incidents. Called at bind,
 * agent end, and by `/bot`. Fire-and-forget at bind and agent end: never blocks a turn.
 */
export async function refreshDaemonMark(): Promise<void> {
	try {
		const reply = await callDaemon(botsRoot(), { cmd: "status" });
		daemonDown = "offline" in reply;
	} catch (e) {
		console.error("[wayne-bot] daemon status:", e);
	}
	if (binding) {
		try {
			openIncidents = readLive(binding.store).filter((r) => (r.key ?? "").startsWith("incident:")).length;
		} catch (e) {
			reportError(e);
		}
	} else {
		openIncidents = 0;
	}
	renderStatus();
}

interface EndedMessage {
	role?: string;
	customType?: string;
	details?: { marker?: unknown };
	stopReason?: string;
	errorMessage?: string;
}

/**
 * Settle each running fire whose own marker `<job>:<fire>:<attempts>` is in this turn, once. The event carries the
 * whole session context, so earlier markers are present too and must not be the ones matched. A continuing loop
 * (`willContinue` / `willRetry`) is not the turn's end.
 */
export function settleEndedTurn(ev?: { messages?: EndedMessage[]; willContinue?: boolean; willRetry?: boolean }): void {
	if (!binding || !ev || ev.willContinue === true || ev.willRetry === true) return;
	const messages = ev.messages ?? [];
	const markers = new Set(messages.filter((m) => m.customType === "wayne-bot-turn" && typeof m.details?.marker === "string").map((m) => String(m.details?.marker)));
	if (!markers.size) return;
	const assistants = messages.filter((m) => m.role === "assistant");
	const last = assistants[assistants.length - 1];
	const outcome = last?.stopReason === "error"
		? { status: "fail" as const, detail: last.errorMessage || "error" }
		: { status: "ok" as const };
	try {
		for (const job of readJobs(binding.store)) {
			const tf = job.turn_fire;
			if (tf?.state !== "running") continue;
			if (!markers.has(`${job.name}:${tf.fire}:${tf.attempts}`)) continue;
			settleTurnFire(binding.store, job.name, tf.fire, "running", tf.attempts, outcome);
		}
	} catch (e) {
		reportError(e);
	}
}

export function onAgentEnd(ev?: { messages?: EndedMessage[] }, ctx?: ExtensionContext): void {
	if (ctx && (ctx.agent?.kind !== "main" || ctx.hasUI === false)) return;
	settleEndedTurn(ev);
	const timer = setTimeout(() => {
		const target = ctx ?? lastCtx;
		if (!target) return;
		void syncHome(target)
			.then(() => {
				flushAll();
				void refreshDaemonMark();
			})
			.catch(reportError);
	}, 0);
	timer.unref?.();
}

export function releaseHome(): void {
	syncGen++;
	pendingKey = undefined;
	pendingPromise = undefined;
	releaseBinding();
	heldOwner = undefined;
	lastHomeError = undefined;
	boardError = undefined;
	bellError = undefined;
	compacting = false;
	renderStatus();
	lastCtx = undefined;
}
