/**
 * The inbox ledger as agent tools, shared by omp (inbox/index.ts registers them) and the MCP server. Each runs the
 * `inbox` launcher (bin/inbox) as an async child process, the same CLI the omp cards name, so the ledger has one
 * writer whatever harness calls it. Never in-process: the ledger lock waits with Atomics.wait, which would freeze omp.
 */
import { execFile } from "node:child_process";
import { Type } from "typebox";
import type { ToolContext, ToolDef } from "../core/tool.ts";
import { FACT_KINDS } from "../inbox/cli/facts.ts";
import { MUXES } from "../inbox/cli/agents.ts";
import { VERDICTS } from "../inbox/cli/ledger.ts";
import { LAUNCHER } from "../inbox/delivery.ts";

const STATES = ["open", "claimed"];

/**
 * Commands that only read: a cancel or the timeout may kill them. A kill while `ls` or `facts` holds the ledger lock
 * leaves that lock behind; it clears itself within 10 s (LOCK_STALE_MS), and no data is touched. The first read of an
 * inbox that was never imported performs the one-time import, and a kill during it is recovered by the next open (one
 * transaction; the fence is finished on the next open).
 */
const READ_ONLY = new Set(["ls", "facts", "search", "agent ls"]);

/**
 * Run `inbox <args>`; a non-zero exit is the tool's error, with the CLI's own message under the full command name
 * ("inbox agent add: …"). Callers put options first and positionals after `--`, so a value like "--help" is data,
 * never a flag. A call cancelled before it spawns writes nothing. Once spawned, a command that writes is never killed,
 * neither by the cancel nor by a timeout: a kill between its writes (the agent watch, then its then) would leave half a
 * commit and a stale lock. Read-only commands keep the cancel and the timeout. Only newlines are trimmed (an
 * `agent ls` row ends in empty tab-separated fields), and stderr from a successful run comes back as `warning:` lines.
 */
function inbox(args: string[], command: string, signal?: AbortSignal): Promise<string> {
	if (signal?.aborted) return Promise.reject(new Error(`inbox ${command}: cancelled, nothing written`));
	const readOnly = READ_ONLY.has(command);
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	const kill = readOnly ? { timeout: 60_000, signal } : {};
	execFile(LAUNCHER, args, { maxBuffer: 16 << 20, ...kill }, (e, stdout, stderr) => {
		if (e) return reject(new Error(`inbox ${command}: ${(stderr || stdout || e.message).trim()}`));
		const warnings = stderr.split("\n").filter((l) => l.trim()).map((l) => `warning: ${l}`);
		resolve([stdout.replace(/^\n+|\n+$/g, "") || "(no output)", ...warnings].join("\n"));
	});
	return promise;
}

/** `--name value` for each option given. */
function options(opts: Record<string, string | undefined>): string[] {
	return Object.entries(opts).flatMap(([k, v]) => (v === undefined ? [] : [`--${k}`, v]));
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: {} });

/** `inbox fact` argv: the CLI requires `--kind` and has no `--link`; `--` keeps text that starts with `-` from reading as an option. */
export function factArgv(p: { text: string; key: string; kind: string; source?: string; note?: string; expires?: string }): string[] {
	return ["fact", ...options({ key: p.key, kind: p.kind, source: p.source, note: p.note, expires: p.expires }), "--", p.text];
}

const recorded = {
	text: Type.String({ description: "What to record: the row's subject" }),
	key: Type.String({ description: "Stable id, so recording the same thing twice keeps one row" }),
	source: Type.Optional(Type.String({ description: "Who recorded it (default: the command's own)" })),
	note: Type.Optional(Type.String()),
	link: Type.Optional(Type.String()),
};

export function makeInboxTools(botFor: (ctx: ToolContext) => string | undefined | Promise<string | undefined>): ToolDef[] {
	const run = async (ctx: ToolContext, args: string[], signal?: AbortSignal) => {
		const bot = await botFor(ctx);
		const command = args[0] === "agent" ? `agent ${args[1]}` : args[0]!;
		return inbox(bot ? ["--bot", bot, ...args] : args, command, signal);
	};
	return [
		{
			name: "inbox_ls",
			label: "Inbox List",
			description: "The user's inbox ledger: live rows as TSV with a header, then one `# then …` line per open then-action.",
			parameters: Type.Object({
				state: Type.Optional(Type.Array(Type.Union(STATES.map((s) => Type.Literal(s))), { description: "Only rows in these states" })),
				owner: Type.Optional(Type.String({ description: "Only rows this owner holds" })),
				subject: Type.Optional(Type.String({ description: "Only rows whose subject contains this" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const states = ((p.state ?? []) as string[]).flatMap((s) => ["--state", s]);
				return text(await run(ctx, ["ls", ...states, ...options({ owner: p.owner, subject: p.subject })], signal));
			},
		},
		{
			name: "inbox_search",
			label: "Inbox Search",
			description: "Search live and archived rows in the inbox store. Every term in `query` must appear in a row; `month` filters first_seen (YYYY-MM), `state` keeps live, done, or all (default), `limit` caps rows (default 50, 0 for all).",
			parameters: Type.Object({
				query: Type.Optional(Type.String({ description: "Whitespace-separated search terms" })),
				month: Type.Optional(Type.String({ description: "Filter by stamp month (YYYY-MM)" })),
				state: Type.Optional(Type.Union([Type.Literal("live"), Type.Literal("done"), Type.Literal("all")], { description: "Which rows to search (default: all)" })),
				limit: Type.Optional(Type.Integer({ minimum: 0, description: "Max rows to print (default: 50; 0 prints every match)" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const terms = ((p.query as string | undefined) ?? "").trim().split(/\s+/).filter(Boolean);
				const opts = options({
					month: p.month as string | undefined,
					state: p.state as string | undefined,
					limit: p.limit === undefined ? undefined : String(p.limit),
				});
				return text(await run(ctx, ["search", ...opts, ...(terms.length ? ["--", ...terms] : [])], signal));
			},
		},
		{
			name: "inbox_ask",
			label: "Inbox Ask",
			description: "Record a question only the user can answer: an `ask-wayne` notify row, open until inbox_done.",
			parameters: Type.Object(recorded),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["ask", ...options({ key: p.key, source: p.source, note: p.note, link: p.link }), "--", p.text], signal));
			},
		},
		{
			name: "inbox_fact",
			label: "Inbox Fact",
			description: "Record a standing fact in facts.md: something that stays true and later work should know (an endpoint, where a credential lives, a decision, something owed). The same kind and key replaces the text. `source` defaults to `digest`: set it to say who recorded it. Never record secret values (passwords, tokens, keys); record where they live instead.",
			parameters: Type.Object({
				text: recorded.text,
				key: recorded.key,
				kind: Type.Union(FACT_KINDS.map((k) => Type.Literal(k)), { description: "What sort of fact it is" }),
				source: recorded.source,
				note: Type.Optional(Type.String({ description: "chat, who, and time" })),
				expires: Type.Optional(Type.String({ description: "YYYY-MM-DD; omit to keep an existing expiry" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, factArgv(p), signal));
			},
		},
		{
			name: "inbox_facts",
			label: "Inbox Facts",
			description: "List the standing facts, as `inbox facts` prints them.",
			parameters: Type.Object({ grep: Type.Optional(Type.String({ description: "Only facts that contain this" })) }),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["facts", ...options({ grep: p.grep })], signal));
			},
		},
		{
			name: "inbox_fact_drop",
			label: "Inbox Fact Drop",
			description: "Remove one standing fact by key, or by kind:key, as `inbox fact-drop` does.",
			parameters: Type.Object({ key: Type.String({ description: "The fact's key, or kind:key" }) }),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["fact-drop", "--", p.key], signal));
			},
		},
		{
			name: "inbox_set",
			label: "Inbox Set",
			description: "Edit live rows in place: claim a row while working on it (state 'claimed', owner), or change its note.",
			parameters: Type.Object({
				ids: Type.Array(Type.String(), { minItems: 1, description: "Row ids" }),
				state: Type.Optional(Type.Union(STATES.map((s) => Type.Literal(s)))),
				owner: Type.Optional(Type.String({ description: "Who handles it; empty clears" })),
				note: Type.Optional(Type.String()),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["set", ...options({ state: p.state as string | undefined, owner: p.owner, note: p.note }), "--", ...(p.ids as string[])], signal));
			},
		},
		{
			name: "inbox_done",
			label: "Inbox Done",
			description: "Finish rows: move them from the ledger into the archive. `force` also closes their fired, open then-actions (needs `note`). A row of an agent session that stopped without a new RESULT needs `verdict` and `note`: `advanced` (note: what you sent into the session), `waiting-user` (note: the question for the user; the row stays live as ask-wayne) or `nothing-pending` (note: why nothing is owed).",
			parameters: Type.Object({
				ids: Type.Array(Type.String(), { minItems: 1, description: "Row ids" }),
				note: Type.Optional(Type.String({ description: "How it ended" })),
				verdict: Type.Optional(Type.Union(VERDICTS.map((v) => Type.Literal(v)), { description: "For a stopped session's row" })),
				force: Type.Optional(Type.Boolean()),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["done", ...options({ note: p.note, verdict: p.verdict }), ...(p.force ? ["--force"] : []), "--", ...(p.ids as string[])], signal));
			},
		},
		{
			name: "inbox_then",
			label: "Inbox Then",
			description:
				"Attach a deferred action to a live row: when the trigger happens, a `do` card says you owe it. Triggers: pr-merged:<owner/repo>#<n>, gh-run:<owner/repo>:<run-id>, agent-result:<name>, at:<YYYY-MM-DD HH:MM>.",
			parameters: Type.Object({
				row: Type.String({ description: "The live row id" }),
				when: Type.String({ description: "The trigger" }),
				action: Type.String({ description: "What you owe when it fires" }),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["then", "--when", p.when, "--", p.row, p.action], signal));
			},
		},
		{
			name: "inbox_then_done",
			label: "Inbox Then Done",
			description: "Close one then-action (after doing it, or to cancel it): row id and its number, as inbox_ls shows `then <row>.<n>`.",
			parameters: Type.Object({
				row: Type.String({ description: "The row id" }),
				n: Type.String({ description: "The then-action's number on that row" }),
				note: Type.Optional(Type.String()),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["then-done", ...options({ note: p.note }), "--", p.row, p.n], signal));
			},
		},
		{
			name: "inbox_agent_add",
			label: "Inbox Agent Add",
			description:
				"Watch the agent session running in a pane. It probes the pane first (a missing pane, or one with no agent process, is refused) and returns what it attached to: " +
				"agent pid, session id, phase, RESULT file / status / version, how many reporter events that session has, and the armed then. " +
				"With `row` and `then` (they go together), the session's next RESULT fires that plan on the row. A second add of the same name replaces it.\n" +
				"Reuse before you open: run inbox_agent_ls first. If a registered session already owns the same topic or repo, send the new round into its pane and register it again under the same name. " +
				"Every round writes a NEW result file (RESULT-<topic>-rN.md); never rewrite one that is already registered. " +
				"Open a new session only when the topic is unrelated or the old pane is gone.",
			parameters: Type.Object({
				name: Type.String({ description: "The session's name; the same name replaces its registration" }),
				mux: Type.Union(MUXES.map((m) => Type.Literal(m))),
				pane: Type.String({ description: "tern block id, herdr id, hc terminal, or tmux target" }),
				row: Type.Optional(Type.String({ description: "The live ledger row this session works for (with then)" })),
				then: Type.Optional(Type.String({ description: "The plan for its RESULT: what you expect, whom you reply to and how, what you close (with row)" })),
				host: Type.Optional(Type.String({ description: "local (default), or the ssh host the pane lives on" })),
				result: Type.Optional(Type.String({ description: "The file the session writes its RESULT to" })),
				goal: Type.Optional(Type.String({ description: "One line: what it was asked to do" })),
				thread: Type.Optional(Type.String({ description: "The personal-channel thread (root message id) its progress goes to; default: the thread bound to agent:<name>, else a new one" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const opts = options({ mux: p.mux as string, pane: p.pane, row: p.row, then: p.then, host: p.host, result: p.result, goal: p.goal, thread: p.thread });
				return text(await run(ctx, ["agent", "add", ...opts, "--", p.name], signal));
			},
		},
		{
			name: "inbox_agent_close",
			label: "Inbox Agent Close",
			description:
				"End the watch of one agent session: the only way a watch ends. Call it with the name alone first: it probes the session and returns, as an error, " +
				"its liveness, phase, RESULT status / open / verified, the RESULT version and its open thens, and closes nothing. " +
				"Read the RESULT at its source, then call it again with `ack` (that version, `none` for no RESULT) and `note` (what you verified). " +
				"It refuses a working or asking session, a stale version, and an open fired then. A gone session is removed; a live idle one is marked closing: kill its pane, and the probe removes the watch.",
			parameters: Type.Object({
				name: Type.String({ description: "The session's name" }),
				ack: Type.Optional(Type.String({ description: "The RESULT version the report printed, or `none`" })),
				note: Type.Optional(Type.String({ description: "What you verified; required with ack" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["agent", "close", ...options({ ack: p.ack, note: p.note }), "--", p.name], signal));
			},
		},
		{
			name: "inbox_agent_ls",
			label: "Inbox Agent Ls",
			description: "Watched agent sessions, one per line: name, mux, host, pane, result, since, goal, phase (working, asking, idle or gone as last observed, plus ` closing`).",
			parameters: Type.Object({}),
			async execute(_id, _p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["agent", "ls"], signal));
			},
		},
		{
			name: "inbox_pr_watch",
			label: "Inbox Pr Watch",
			description:
				"Watch one PR: its auto-reviews and failed checks become ledger rows owned by `owner`, and its merge becomes a log row that closes the watch. " +
				"The repo must already be a `github:` place in rules.yaml, or the poller would never see the PR.",
			parameters: Type.Object({
				repo: Type.String({ description: "owner/name, a github place in rules.yaml" }),
				number: Type.Integer({ description: "The PR number" }),
				owner: Type.String({ description: "The session that handles the PR's rows" }),
				note: Type.Optional(Type.String({ description: "Why the PR is watched" })),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["pr", "watch", ...options({ owner: p.owner, note: p.note }), "--", `${p.repo}#${p.number}`], signal));
			},
		},
		{
			name: "inbox_pr_unwatch",
			label: "Inbox Pr Unwatch",
			description: "Close a PR watch (also before a merge); a later inbox_pr_watch reopens it. An unknown PR is an error.",
			parameters: Type.Object({
				repo: Type.String({ description: "owner/name" }),
				number: Type.Integer({ description: "The PR number" }),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["pr", "unwatch", "--", `${p.repo}#${p.number}`], signal));
			},
		},
		{
			name: "inbox_hint_add",
			label: "Inbox Hint Add",
			description: "Schedule a hint injected into the home session on prompts once due. Upserts by key.",
			parameters: Type.Object({
				key: Type.String({ description: "Stable hint id; adding the same key updates it" }),
				at: Type.String({ description: 'When it is due, local time "YYYY-MM-DD HH:MM"' }),
				every: Type.Optional(Type.Integer({ minimum: 1, description: "Optional repeat interval in minutes" })),
				text: Type.String({ description: "Hint text to inject when due" }),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				const opts = options({ at: p.at, every: p.every === undefined ? undefined : String(p.every) });
				return text(await run(ctx, ["hint", "add", ...opts, "--", p.key, p.text], signal));
			},
		},
		{
			name: "inbox_hint_done",
			label: "Inbox Hint Done",
			description: "Mark a scheduled hint done so it stops firing.",
			parameters: Type.Object({
				key: Type.String({ description: "The hint's key" }),
			}),
			async execute(_id, p, signal, _onUpdate, ctx) {
				return text(await run(ctx, ["hint", "done", "--", p.key], signal));
			},
		},
	];
}
