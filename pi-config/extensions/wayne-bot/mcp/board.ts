/**
 * The local task board as agent tools. Each runs the `board` launcher (bin/board) as an async child process so
 * the CLI remains the single writer and SQLite busy waits never freeze omp.
 */
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Type } from "typebox";
import type { ToolContext, ToolDef } from "../core/tool.ts";

const LAUNCHER = join(dirname(dirname(fileURLToPath(import.meta.url))), "bin", "board");
const STATUSES = ["open", "working", "waiting", "done", "dismissed"] as const;
const KINDS = ["work", "decision", "alert", "review", "routine"] as const;

function board(args: string[], verb: string, signal?: AbortSignal): Promise<string> {
	if (signal?.aborted) return Promise.reject(new Error(`board ${verb}: cancelled, nothing written`));
	const readOnly = verb === "list" || verb === "show";
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const kill = readOnly ? { timeout: 60_000, signal } : {};
	execFile(LAUNCHER, args, { maxBuffer: 16 << 20, ...kill }, (e, stdout, stderr) => {
		if (e) return reject(new Error(`board ${verb}: ${(stderr || stdout || e.message).trim()}`));
		const warnings = stderr.split("\n").filter((l) => l.trim()).map((l) => `warning: ${l}`);
		resolve([stdout.replace(/^\n+|\n+$/g, "") || "(no output)", ...warnings].join("\n"));
	});
	return promise;
}

/** `--name value` for each option given. */
function options(opts: Record<string, string | undefined>): string[] {
	return Object.entries(opts).flatMap(([k, v]) => (v === undefined ? [] : [`--${k}`, v]));
}

/** One `--link` per entry; a given empty list becomes a single empty `--link` (replace with empty list). */
function linkArgs(links: string[] | undefined): string[] {
	if (links === undefined) return [];
	return links.length ? links.flatMap((l) => ["--link", l]) : ["--link", ""];
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

const statusSchema = (description: string) =>
	Type.Union(
		STATUSES.map((s) => Type.Literal(s)),
		{ description },
	);

const kindSchema = (description: string) =>
	Type.Union(
		KINDS.map((k) => Type.Literal(k)),
		{ description },
	);

export function makeBoardTools(botFor: (ctx: ToolContext) => string | undefined | Promise<string | undefined>): ToolDef[] {
	const authorFor = async (ctx: ToolContext) => (await botFor(ctx)) ?? (process.env.WAYNE_BOT || "human");
	return [
		{
			name: "board_create",
			label: "Board Create",
			description: "Create a card on the shared local task board. Wakes the owner and any watchers (except yourself).",
			parameters: Type.Object({
				title: Type.String({ description: "Short title for the card" }),
				owner: Type.Optional(Type.String({ description: "Bot slug that owns the card" })),
				watchers: Type.Optional(Type.Array(Type.String(), { description: "Bot slugs to notify on updates" })),
				links: Type.Optional(Type.Array(Type.String(), { description: "Related URLs, PRs, or ticket refs" })),
				summary: Type.Optional(Type.String({ description: "Longer context or acceptance criteria" })),
				status: Type.Optional(statusSchema("Initial status (default: open)")),
				kind: Type.Optional(kindSchema("Item type (default: work)")),
				agentName: Type.Optional(Type.String({ description: "Watched agent session name this card tracks" })),
				prRef: Type.Optional(Type.String({ description: "PR this card tracks, owner/repo#N" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const author = await authorFor(ctx);
				const links = linkArgs(p.links as string[] | undefined);
				const watchers = p.watchers ? (p.watchers as string[]).join(",") : undefined;
				return text(
					await board(
						[
							"create",
							...options({
								owner: p.owner,
								watchers,
								summary: p.summary,
								status: p.status as string | undefined,
								kind: p.kind as string | undefined,
								agent: p.agentName as string | undefined,
								pr: p.prRef as string | undefined,
								author,
							}),
							...links,
							"--",
							p.title,
						],
						"create",
						signal,
					),
				);
			},
		},
		{
			name: "board_list",
			label: "Board List",
			description: "List cards on the shared local task board. Hides done and dismissed cards unless all is true or a status is given.",
			parameters: Type.Object({
				status: Type.Optional(statusSchema("Only cards in this status")),
				owner: Type.Optional(Type.String({ description: "Only cards owned by this bot slug" })),
				kind: Type.Optional(kindSchema("Only cards of this kind")),
				all: Type.Optional(Type.Boolean({ description: "Include done and dismissed cards" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const author = await authorFor(ctx);
				return text(
					await board(
						[
							"list",
							...options({ status: p.status as string | undefined, owner: p.owner, kind: p.kind as string | undefined, author }),
							...(p.all ? ["--all"] : []),
						],
						"list",
						signal,
					),
				);
			},
		},
		{
			name: "board_show",
			label: "Board Show",
			description: "Show a card's fields, comment history, and any pending wakes.",
			parameters: Type.Object({
				id: Type.Integer({ minimum: 1, description: "Card id" }),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const author = await authorFor(ctx);
				return text(await board(["show", ...options({ author }), "--", String(p.id)], "show", signal));
			},
		},
		{
			name: "board_update",
			label: "Board Update",
			description: "Update a card's title, status, owner (empty string clears), watchers, links, summary, kind, agent, or PR. Replaces watchers and links when given. Status dismissed rejects or ignores a card without deleting it.",
			parameters: Type.Object({
				id: Type.Integer({ minimum: 1, description: "Card id" }),
				title: Type.Optional(Type.String({ description: "New title" })),
				status: Type.Optional(statusSchema("New status")),
				owner: Type.Optional(Type.String({ description: "New owner bot slug, or empty string to clear" })),
				watchers: Type.Optional(Type.Array(Type.String(), { description: "Replacement list of watcher bot slugs" })),
				links: Type.Optional(Type.Array(Type.String(), { description: "Replacement list of links" })),
				summary: Type.Optional(Type.String({ description: "New summary" })),
				kind: Type.Optional(kindSchema("New item type")),
				agentName: Type.Optional(Type.String({ description: "Watched agent session name this card tracks; empty string clears it" })),
				prRef: Type.Optional(Type.String({ description: "PR this card tracks, owner/repo#N; empty string clears it" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const author = await authorFor(ctx);
				const links = linkArgs(p.links as string[] | undefined);
				const watchers = p.watchers ? (p.watchers as string[]).join(",") : undefined;
				return text(
					await board(
						[
							"update",
							...options({
								title: p.title,
								status: p.status as string | undefined,
								owner: p.owner,
								watchers,
								summary: p.summary,
								kind: p.kind as string | undefined,
								agent: p.agentName as string | undefined,
								pr: p.prRef as string | undefined,
								author,
							}),
							...links,
							"--",
							String(p.id),
						],
						"update",
						signal,
					),
				);
			},
		},
		{
			name: "board_comment",
			label: "Board Comment",
			description: "Append a comment to a card. Wakes the owner, watchers, and any @slug mentions of existing bots (except yourself).",
			parameters: Type.Object({
				id: Type.Integer({ minimum: 1, description: "Card id" }),
				body: Type.String({ description: "Comment text; @slug mentions wake that bot" }),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const author = await authorFor(ctx);
				return text(await board(["comment", ...options({ author }), "--", String(p.id), p.body], "comment", signal));
			},
		},
	];
}
