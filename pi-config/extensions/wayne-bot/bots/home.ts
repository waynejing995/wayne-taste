/**
 * HomeBinding: a main interactive session working in a bot's folder (`$WAYNE_BOTS_DIR/<slug>` or below)
 * is that bot's home. Binds the `wayne-inbox:<inbox>` lease, watches that bot's inbox dir, delivers
 * `notify`/`do` ledger rows as `inbox` cards when idle and not compacting, and releases on leaving.
 *
 * Every consumer calls `await syncHome(ctx)` against live `ctx.cwd` before reading `homeBot()`, so a
 * `/move` between bot folders never uses the previous bot's store, lease, or rows.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { claim, describeOwner, type WatchLease } from "pi-ext-m365/lease";
import { setStatusPart } from "../core/status-row.ts";
import { card, type Row } from "../inbox/card.ts";
import { openStore, type InboxStore } from "../inbox/cli/store.ts";
import { LAUNCHER, PUSHED, readCursor, readRows, writeCursor } from "../inbox/delivery.ts";
import { botsRoot, findBot, leaseIds, SLUG, type BotProfile } from "./registry.ts";

const DIR_DEBOUNCE_MS = 1_000;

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
}

let binding: Binding | undefined;
let lastCtx: ExtensionContext | undefined;
let heldOwner: string | undefined;
let lastHomeError: string | undefined;
let compacting = false;
let syncGen = 0;
let inFlight: Promise<void> | undefined;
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
	return lastHomeError;
}

export function homeCtx(): ExtensionContext | undefined {
	return lastCtx;
}

export function setCompacting(value: boolean): void {
	compacting = value;
}

/**
 * Resolve `cwd` against `root` using `realpathSync`: `<root>/<slug>` or `<root>/<slug>/...`
 * with a valid `SLUG` returns `slug`; anything else returns `undefined`.
 */
export function homeSlugFor(cwd: string, root = botsRoot()): string | undefined {
	let realRoot: string;
	let realCwd: string;
	try {
		realRoot = fs.realpathSync(root);
		realCwd = fs.realpathSync(cwd);
	} catch {
		return undefined;
	}
	const rel = path.relative(realRoot, realCwd);
	if (!rel || rel === "." || rel.startsWith("..") || path.isAbsolute(rel)) return undefined;
	const slug = rel.split(path.sep)[0];
	return slug && SLUG.test(slug) ? slug : undefined;
}

function renderStatus(): void {
	const line = binding
		? `◉inbox ${binding.bot.slug}${lastHomeError ? ` ⚠ ${lastHomeError}` : ""}`
		: lastHomeError
			? `◉inbox ⚠ ${lastHomeError}`
			: undefined;
	if (statusFn) {
		statusFn(line);
		return;
	}
	if (!lastCtx?.hasUI) return;
	const theme = lastCtx.ui.theme;
	setStatusPart(lastCtx.ui, "inbox", line === undefined ? undefined : theme.fg(lastHomeError ? "error" : "dim", line));
}

function closeLease(lease: WatchLease | undefined): void {
	if (!lease) return;
	try {
		lease.close();
	} catch {}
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
				tick(new Date());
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

function flushBound(): void {
	if (!binding || !lastCtx || !sendFn || compacting) return;
	if (homeSlugFor(lastCtx.cwd) !== binding.bot.slug) {
		void syncHome(lastCtx);
		return;
	}
	if (typeof lastCtx.isIdle === "function" && !lastCtx.isIdle()) return;
	const { store } = binding;
	try {
		const cursor = readCursor(store) ?? 0;
		const fresh: Row[] = readRows(store).filter((r) => Number(r.id) > cursor && PUSHED.has(r.action));
		if (fresh.length === 0) return;
		sendFn(
			{
				customType: "inbox",
				content: card(store, fresh, LAUNCHER),
				display: true,
				details: { ids: fresh.map((r) => r.id) },
			},
			{ triggerTurn: fresh.some((r) => r.action === "do") },
		);
		writeCursor(store, Math.max(...fresh.map((r) => Number(r.id))));
		lastHomeError = undefined;
	} catch (e) {
		lastHomeError = e instanceof Error ? e.message : String(e);
	}
	renderStatus();
}

async function syncTransition(ctx: ExtensionContext, slug: string, sessionId: string, gen: number): Promise<SyncHomeResult> {
	if (gen !== syncGen) return { none: true };

	// Same folder, different session id (/resume or /new): re-claim immediately with the new session id, keeping watcher.
	if (binding && binding.bot.slug === slug) {
		if (binding.sessionId === sessionId) return { bound: binding.bot };
		const b = binding;
		closeLease(b.lease);
		const leaseId = leaseIds(b.bot).home;
		const res = await claim({
			chatId: leaseId,
			label: `wayne-bot home ${slug}`,
			pid: process.pid,
			sessionId,
			cwd: ctx.cwd,
			since: new Date().toISOString(),
		});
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
		heldOwner = undefined;
		lastHomeError = undefined;
		renderStatus();
		flushBound();
		return { bound: b.bot };
	}

	let bot: BotProfile;
	try {
		bot = findBot(slug);
	} catch (e) {
		heldOwner = undefined;
		lastHomeError = e instanceof Error ? e.message : String(e);
		renderStatus();
		return { none: true };
	}

	const leaseId = leaseIds(bot).home;
	const res = await claim({
		chatId: leaseId,
		label: `wayne-bot home ${bot.slug}`,
		pid: process.pid,
		sessionId,
		cwd: ctx.cwd,
		since: new Date().toISOString(),
	});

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

	const store = openStore(bot.inbox);
	heldOwner = undefined;
	lastHomeError = undefined;
	binding = { bot, store, lease: res.lease, sessionId, watcher: undefined, debounce: undefined };
	startWatcher(binding);
	renderStatus();
	flushBound();
	return { bound: bot };
}

/**
 * Align the process's HomeBinding with `ctx.cwd`. Main interactive sessions only (`kind === "main"`
 * and `hasUI !== false`). Releases a moved-away binding synchronously so stale bot state is never used.
 */
export function syncHome(ctx: ExtensionContext): Promise<SyncHomeResult> {
	if (ctx.agent?.kind !== "main" || ctx.hasUI === false) return Promise.resolve({ none: true });
	lastCtx = ctx;
	const slug = homeSlugFor(ctx.cwd);
	const sessionId = ctx.sessionManager?.getSessionId?.() ?? "";

	if (binding && binding.bot.slug !== slug) {
		releaseBinding();
	}

	if (!slug) {
		syncGen++;
		heldOwner = undefined;
		lastHomeError = undefined;
		renderStatus();
		return Promise.resolve({ none: true });
	}

	if (binding && !inFlight && binding.bot.slug === slug && binding.sessionId === sessionId) {
		return Promise.resolve({ bound: binding.bot });
	}

	const gen = ++syncGen;
	const run = (inFlight ?? Promise.resolve()).then(() => syncTransition(ctx, slug, sessionId, gen));
	inFlight = run.then(
		() => {},
		() => {},
	);
	return run;
}

export function tick(_at: Date = new Date()): void {
	if (!lastCtx) return;
	void syncHome(lastCtx)
		.then(() => flushBound())
		.catch((e) => {
			lastHomeError = e instanceof Error ? e.message : String(e);
			renderStatus();
		});
}

export function onAgentEnd(ctx?: ExtensionContext): void {
	if (ctx && (ctx.agent?.kind !== "main" || ctx.hasUI === false)) return;
	const timer = setTimeout(() => {
		const target = ctx ?? lastCtx;
		if (!target) return;
		void syncHome(target)
			.then(() => flushBound())
			.catch((e) => {
				lastHomeError = e instanceof Error ? e.message : String(e);
				renderStatus();
			});
	}, 0);
	timer.unref?.();
}

export function releaseHome(): void {
	syncGen++;
	releaseBinding();
	heldOwner = undefined;
	lastHomeError = undefined;
	compacting = false;
	renderStatus();
	lastCtx = undefined;
}
