/**
 * `inbox`: the inbox command line. `wb inbox` runs it on plain node; the plugin calls `inbox(args)` in-process.
 *
 * Every command returns its stdout text. A data or usage error is an InboxError: `Error: <message>` on stderr, exit 1.
 */
import * as fs from "node:fs";
import { BotConfigError, BotNotFound } from "../../bots/registry.ts";
import { deleteScheduleState, patchRunState, type RunState } from "../../state/schedule.ts";
import { checkBindable } from "../../state/board.ts";
import { inboxErrors, withRead } from "../../state/db.ts";
import { doneHint, listHints, putHint } from "../../state/hints.ts";
import { listPrWatches, settleMergedPr, unwatchPr, watchPr } from "../../state/watches.ts";
import { addAgent, closeAgent, listAgents, MUXES, readAgents, recordAgentRow } from "./agents.ts";
import { actionLine, checkName, dueJobs, execAction, findJob, finishFire, jobDefinition, KINDS, makeDue, needsSession, nextFire, parseAction, readJobs, runDue, validateWhen, widgetLines, writeJobs, type Job } from "./jobs.ts";
import { addEvent, compact, doneRows, exportTsvLine, formatTsv, guardVerdict, InboxError, listRows, places, recordDirect, searchRows, setRows, stamp, STATES, VERDICTS, withRulesLock } from "./ledger.ts";
import { dropFact, FACT_KINDS, listFacts, pruneFacts, upsertFact } from "./facts.ts";
import { probeAgents, resultOf } from "./probe.ts";
import { migrateRules, migrateRulesText } from "./migrate-rules.ts";
import { setup } from "./setup.ts";
import { cliStore, type InboxStore } from "./store.ts";
import { addThen, checkThens, guardDone, openThenLines, thenDone } from "./thens.ts";
import { sweep } from "./sweep.ts";
import { dispatch } from "./dispatch.ts";
import { latestAutoReview } from "./github/auto-review.ts";
import { mergePr, realGh, viewPr } from "./github/gh.ts";
import { mergedEvent, pollGithub, REPO_KEY_RE } from "./github/poll.ts";
import type * as BoardModule from "pi-ext-m365/board";
import type { BoardClient, BoardStatus } from "pi-ext-m365/board";

type BoardMod = typeof BoardModule;

function cardOpt(value: string | undefined): number | undefined {
	if (value === undefined) return undefined;
	if (!/^[1-9][0-9]*$/.test(value)) throw new InboxError("--card must be a positive whole number");
	return Number(value);
}

function minutes(value: string, flag: string): number {
	const n = Number(value);
	if (!Number.isFinite(n) || n <= 0) throw new InboxError(`${flag} must be a positive number of minutes`);
	return n;
}

async function runBoard(fn: (client: BoardClient, boardMod: BoardMod) => Promise<string>): Promise<string> {
	try {
		// Loaded lazily so ledger verbs never pull in m365's Graph/MSAL dependencies.
		const boardMod = await import("pi-ext-m365/board");
		return await fn(new boardMod.BoardClient(), boardMod);
	} catch (e) {
		if (e instanceof InboxError) throw e;
		throw new InboxError(e instanceof Error ? e.message : String(e));
	}
}

type Opt = { flag?: boolean; many?: boolean; required?: boolean; choices?: string[]; default?: string; help?: string };
type Parsed = { args: string[]; opts: Record<string, string | undefined>; many: Record<string, string[]>; flags: Record<string, boolean> };
interface Command {
	help: string;
	/** Positional names; a trailing `...` takes at least one, `...?` takes zero or more. */
	args?: string[];
	opts?: Record<string, Opt>;
	/** Pure stdin/stdout verbs need no bot inbox directory. */
	noStore?: boolean;
	run: (p: Parsed, store: InboxStore) => string | Promise<string>;
}

const KEY_HELP = "stable id, so recording the same thing twice keeps one row";
const direct = (tag: string, action: string, source: string): Command => ({
	help: tag === "ask-wayne" ? "A question only the user can answer: an `ask-wayne` notify row, open until `done`." : "A decision or rule seen in Teams: a `teams-fact` log row (no card).",
	args: ["text"],
	opts: { key: { required: true, help: KEY_HELP }, source: { default: source }, note: { default: "" }, link: { default: "" } },
	run: (p, store) => recordDirect(store, tag, action, p.opts.key!, p.args[0], p.opts.source!, p.opts.note, p.opts.link),
});
const toggle = (enabled: boolean): Command => ({
	help: enabled ? "Turn a job on; it next fires at its next cron minute or one interval from now." : "Turn a job off; it keeps its place in the list.",
	args: ["name"],
	run: (p, store) =>
		withRulesLock(store, () => {
			const jobs = readJobs(store);
			const job = findJob(jobs, p.args[0]);
			job.enabled = enabled;
			writeJobs(store, jobs.map(jobDefinition));
			const next = enabled ? stamp(nextFire(job, new Date())) : undefined;
			patchRunState(store, job.name, (s) => {
				const updated = { ...s };
				if (next !== undefined) updated.next_fire = next;
				else delete updated.next_fire;
				return updated;
			});
			return `${enabled ? "enabled" : "disabled"} ${job.name}${enabled ? ` next ${next}` : ""}`;
		}),
});

/** `<owner/repo>#<number>` as the pr verbs spell it. */
function prRef(arg: string): { repo: string; number: number } {
	const at = arg.lastIndexOf("#");
	const repo = at > 0 ? arg.slice(0, at) : "";
	const n = at > 0 ? arg.slice(at + 1) : "";
	if (!REPO_KEY_RE.test(repo) || !/^\d+$/.test(n)) throw new InboxError(`PR must be <owner/repo>#<number>, got '${arg}'`);
	return { repo, number: Number(n) };
}

const COMMANDS: Record<string, Command> = {
	add: {
		help: "Classify one event by rules.yaml. Prints `<action> <id> <tag>` when recorded, `skip <reason>` when not.",
		opts: {
			source: { required: true, help: "teams | github | outlook | agents | …" },
			place: { required: true, help: "the chat / repo / folder / session under that source" },
			key: { required: true, help: "source + place + native event id" },
			subject: { required: true },
			field: { many: true, help: "k=v the rules match on (repeatable)" },
			note: { default: "" },
			link: { default: "" },
		},
		run: (p, store) => p.opts.source === "agents"
			? recordAgentRow(store, { source: p.opts.source, place: p.opts.place!, key: p.opts.key!, subject: p.opts.subject!, fields: p.many.field, note: p.opts.note, link: p.opts.link })
			: addEvent(store, { source: p.opts.source!, place: p.opts.place!, key: p.opts.key!, subject: p.opts.subject!, fields: p.many.field, note: p.opts.note, link: p.opts.link }),
	},
	set: {
		help: "Edit live rows in place (state, owner, note).",
		args: ["ids..."],
		opts: { state: { choices: STATES }, owner: { help: "who handles it; empty clears" }, note: {} },
		run: (p, store) => setRows(store, p.args, { state: p.opts.state, owner: p.opts.owner, note: p.opts.note }),
	},
	then: {
		help: "Attach a deferred action to a live row: when the trigger happens, a `do` card says you owe it. Triggers: pr-merged:<owner/repo>#<n>, gh-run:<owner/repo>:<run-id>, agent-result:<name>, at:<YYYY-MM-DD HH:MM>.",
		args: ["row-id", "action..."],
		opts: { when: { required: true, help: "the trigger" } },
		run: async (p, store) => {
			const when = p.opts.when!;
			let baseline: { version: string } | undefined;
			if (when.startsWith("agent-result:")) {
				const watched = readAgents(store).find((a) => a.name === when.slice("agent-result:".length));
				if (watched) {
					const version = (await resultOf(store, watched)).version;
					if (version) baseline = { version };
				}
			}
			return addThen(store, p.args[0], when, p.args.slice(1).join(" "), { baseline });
		},
	},
	"then check": {
		help: "Fire the then-actions whose trigger happened, and remind a fired one once per check: 10 minutes, 1 hour, 4 hours, then every 24 hours after its last card (the scheduler runs this every minute).",
		run: async (_p, store) => (await checkThens(store, { gh: true })).join("\n"),
	},
	"then-done": {
		help: "Close one then-action (after doing it, or to cancel it).",
		args: ["row-id", "n"],
		opts: { note: { default: "" } },
		run: (p, store) => thenDone(store, p.args[0], p.args[1], p.opts.note),
	},
	sweep: {
		help: "Print findings about fired thens left open for more than a day. `--apply` records each once; the default changes nothing and never closes a row.",
		opts: { apply: { flag: true, help: "record the findings" } },
		run: (p, store) => sweep(store, p.flags.apply),
	},
	compact: {
		help: "Print live log row counts by tag. `--apply` archives them; the default changes nothing.",
		opts: { apply: { flag: true, help: "archive live log rows" } },
		run: (p, store) => compact(store, p.flags.apply),
	},
	ask: direct("ask-wayne", "notify", "coordinator"),
	fact: {
		help: "Record one standing fact in facts.md. The same kind and key replaces the text and keeps the old text as superseded. `--expires YYYY-MM-DD` is optional; omitting it keeps an existing expiry. Never record secret values (passwords, tokens, keys); record where they live instead.",
		args: ["text"],
		opts: {
			kind: { required: true, choices: FACT_KINDS, help: "endpoint, cred, decision, owed, or info" },
			key: { required: true, help: KEY_HELP },
			source: { default: "digest" },
			note: { default: "", help: "chat, who, and time" },
			expires: { help: "YYYY-MM-DD; omit to keep an existing expiry" },
		},
		run: (p, store) => upsertFact(store, p.opts.kind!, p.opts.key!, p.args[0], [p.opts.source, p.opts.note].filter(Boolean).join(" "), stamp(), p.opts.expires),
	},
	facts: {
		help: "Print facts.md, or the entries matching --grep.",
		opts: { grep: { default: "" } },
		run: (p, store) => listFacts(store, p.opts.grep),
	},
	"facts prune": {
		help: "Move expired facts.md entries and superseded lines into facts-archive.md. `--dry-run` prints the same summary and writes nothing.",
		opts: {
			"dry-run": { flag: true, help: "print the summary; write nothing" },
			today: { help: "YYYY-MM-DD compared against expires; default: local date" },
		},
		run: (p, store) => pruneFacts(store, { dryRun: !!p.flags["dry-run"], today: p.opts.today }),
	},
	"fact-drop": {
		help: "Remove one fact by key, or by kind:key.",
		args: ["key"],
		run: (p, store) => dropFact(store, p.args[0]),
	},
	search: {
		help: "Search live and archived rows. Every term must occur in a row; --month filters the stamp, --state keeps live, done, or both.",
		args: ["terms...?"],
		opts: {
			month: { help: "YYYY-MM" },
			state: { choices: ["live", "done", "all"], default: "all" },
			limit: { default: "50", help: "rows to print; 0 prints every match" },
		},
		run: (p, store) => searchRows(store, { terms: p.args, month: p.opts.month, state: p.opts.state as "live" | "done" | "all", limit: Number(p.opts.limit) }),
	},
	"export-tsv": {
		help: "Write the live rows and the archive as the previous build's TSV files.",
		args: ["dir"],
		run: (p, store) => exportTsvLine(store, p.args[0]),
	},
	done: {
		help: "Finish rows: move them from the live ledger into the archive. A row of a session that stopped without a new RESULT needs --verdict and --note; waiting-user keeps it live as an ask-wayne row.",
		args: ["ids..."],
		opts: {
			note: { help: "how it ended" },
			verdict: { choices: VERDICTS, help: "for a stopped session's row: what was done about it (needs --note)" },
			force: { flag: true, help: "also close the rows' fired, open then-actions (needs --note)" },
		},
		run: (p, store) => {
			// Before guardDone: --force closes thens, and a refusal must change nothing.
			const kept = guardVerdict(store, p.args, p.opts.verdict, p.opts.note);
			// A row waiting-user keeps live keeps its thens too.
			guardDone(store, p.args.filter((id) => !kept.includes(id)), !!p.flags.force, p.opts.note);
			return doneRows(store, p.args, p.opts.note, p.opts.verdict);
		},
	},
	ls: {
		help: "Matching live rows as TSV with a header, then one `# then …` line per open then-action.",
		opts: { state: { many: true, choices: STATES }, owner: {}, subject: {} },
		run: (p, store) => [listRows(store, { states: p.many.state, owner: p.opts.owner, subject: p.opts.subject }).replace(/\n$/, ""), ...openThenLines(store).map((l) => `# ${l}`)].join("\n") + "\n",
	},
	places: { help: "The places rules.yaml lists under SOURCE, one per line.", args: ["source"], run: (p, store) => places(store, p.args[0]) },
	"agent add": {
		help: "Watch the agent session running in a pane. It probes the pane first (a missing pane, or one with no agent process, is refused) and prints what it attached to: agent pid, session, phase, RESULT, and how many reporter events that session has. With --row and --then, the session's next RESULT fires that plan on the row. A second add of the same name replaces it.",
		args: ["name"],
		opts: {
			mux: { required: true, choices: MUXES },
			pane: { required: true, help: "tern block id, herdr id, hc terminal, or tmux target" },
			row: { help: "the live ledger row this session works for (with --then)" },
			then: { help: "the plan for its RESULT: what you expect, whom you reply to and how, what you close (with --row)" },
			host: { default: "local", help: "local, or the ssh host the pane lives on" },
			result: { default: "", help: "the file the session writes its RESULT to" },
			goal: { default: "", help: "one line: what it was asked to do" },
			thread: { default: "", help: "the personal-channel thread its progress goes to (a root message id); default: the thread bound to agent:<name>, else a new one" },
			card: { help: "existing board card id to bind to this watch" },
		},
		run: (p, store) => {
			const card = cardOpt(p.opts.card);
			if (card !== undefined) {
				inboxErrors(() => {
					const status = withRead(store.root, undefined, (db) => checkBindable(db, card, store.slug, p.args[0]), { busyTimeoutMs: store.busyTimeoutMs });
					if (status === undefined) throw new InboxError(`no card #${card}`);
				});
			}
			return addAgent(store, { name: p.args[0], mux: p.opts.mux!, pane: p.opts.pane!, row: p.opts.row, then: p.opts.then, host: p.opts.host, result: p.opts.result, goal: p.opts.goal, thread: p.opts.thread || undefined, card });
		},
	},
	"agent close": {
		help: "End a watch. Without --ack it probes the session, prints its state, RESULT and open thens, and closes nothing; with --ack it closes a gone session and marks a live idle one for removal once its pane is gone.",
		args: ["name"],
		opts: {
			ack: { help: "the RESULT version the report printed (`none` for no RESULT): what you read" },
			note: { help: "what you verified; required with --ack" },
		},
		run: (p, store) => closeAgent(store, p.args[0], { ack: p.opts.ack, note: p.opts.note }),
	},
	"agent ls": { help: "Watched sessions: name, mux, host, pane, result, since, goal, phase (as last observed, plus ` closing`).", run: (_p, store) => listAgents(store) },
	dispatch: {
		help: "Launch a delegated session from a brief that meets _shared/task-prompt.md on tern, herdr, hc or tmux, locally or with --host; wait until its agent is up; register it with the post-done wayne-compress retro round armed on --row. --dry-run prints the commands and runs none.",
		opts: {
			brief: { required: true, help: "absolute path of the brief" },
			name: { required: true, help: "watch name: lowercase letters, digits, _ and -, at most 32" },
			mux: { required: true, choices: MUXES },
			cwd: { required: true, help: "absolute working directory on the mux's host" },
			result: { required: true, help: "absolute path the session writes RESULT.md to; the brief's Report: must name it" },
			row: { required: true, help: "the live ledger row the session works for, or auto to create one" },
			then: { required: true, help: "the plan for the session's RESULT; the retro round is appended" },
			host: { default: "local", help: "local, or the ssh host the mux runs on" },
			window: { help: "tern window key to move the launched pane into" },
			goal: { default: "", help: "one line; default: the brief's Goal:" },
			card: { help: "existing board card id to bind to this session" },
			ui: { flag: true, help: "the brief must carry the UI flow" },
			"dry-run": { flag: true, help: "print row creation and staging, launch, window and register commands; run nothing" },
			template: { default: "", help: "the task-prompt template (default: the repository's _shared/task-prompt.md)" },
			"startup-timeout": { default: "60", help: "seconds to wait for the agent to show" },
		},
		run: (p, store) =>
			dispatch(store, {
				brief: p.opts.brief!,
				name: p.opts.name!,
				mux: p.opts.mux!,
				cwd: p.opts.cwd!,
				result: p.opts.result!,
				row: p.opts.row!,
				then: p.opts.then!,
				host: p.opts.host,
				window: p.opts.window,
				goal: p.opts.goal,
				card: cardOpt(p.opts.card),
				ui: !!p.flags.ui,
				dryRun: !!p.flags["dry-run"],
				template: p.opts.template || undefined,
				startupTimeout: Number(p.opts["startup-timeout"]),
			}),
	},
	"agent probe": {
		help: "Probe every watched session once: record result / ended / stalled / ask / idle events, send the progress digest when due.",
		opts: {
			"stall-min": { default: "30", help: "minutes with no output before a session counts as stalled" },
			"digest-min": { default: "30", help: "minutes between progress digests" },
			"no-digest": { flag: true, help: "skip the progress digest this run" },
		},
		run: (p, store) => probeAgents(store, { stallMin: minutes(p.opts["stall-min"]!, "--stall-min"), digestMin: minutes(p.opts["digest-min"]!, "--digest-min"), noDigest: p.flags["no-digest"] }),
	},
	"schedule add": {
		help: "Register a job. It first fires at its next cron minute or one interval from now.",
		args: ["name"],
		opts: {
			cron: { help: "5 fields: minute hour day month weekday (0 or 7 = Sunday)" },
			every: { help: "interval in minutes" },
			kind: { required: true, choices: KINDS },
			action: { required: true, help: "shell: JSON argv; prompt or turn: text" },
			owner: { default: "", help: "label copied onto the ledger row" },
			judge: { default: "off", choices: ["off", "on"] },
			"judge-prompt": { default: "", help: "what the small model should treat as worth a card" },
			timeout: { help: "seconds a shell or prompt run may take (default 60 / 600)" },
			tools: { help: "prompt jobs: comma-separated tools the headless agent may use" },
			"catch-up": { choices: ["one", "skip"], help: "cron only: run the latest missed slot once (default) or skip" },
			"catch-up-window": { help: "cron only: max minutes late to still run a missed slot (default 120)" },
			quiet: { flag: true, help: "a successful fire records no ledger row (only a failure does)" },
			disabled: { flag: true, help: "register it turned off" },
			"deliver-within": { help: "turn only: max minutes a waiting turn waits for an idle home" },
		},
		run: (p, store) => {
			const name = checkName(p.args[0]);
			const judgePrompt = p.opts["judge-prompt"]!.trim();
			if (p.opts.judge === "on" && !judgePrompt) throw new InboxError("--judge on needs --judge-prompt");
			const every = p.opts.every === undefined ? undefined : Number(p.opts.every);
			validateWhen(p.opts.cron, every);
			const job: Job = { name, action: parseAction(p.opts.kind!, p.opts.action!), enabled: !p.flags.disabled, owner: p.opts.owner, judge: p.opts.judge };
			if (p.opts.cron !== undefined) job.cron = p.opts.cron;
			else job.every = every;
			if (p.opts["catch-up"] !== undefined) {
				if (p.opts.cron === undefined) throw new InboxError("--catch-up applies to cron jobs only");
				job.catch_up = p.opts["catch-up"] as "one" | "skip";
			}
			if (p.opts["catch-up-window"] !== undefined) {
				if (p.opts.cron === undefined) throw new InboxError("--catch-up-window applies to cron jobs only");
				const w = Number(p.opts["catch-up-window"]);
				if (!Number.isInteger(w) || w < 1) throw new InboxError("--catch-up-window must be a whole number of minutes");
				job.catch_up_window = w;
			}
			if (p.opts.judge === "on") job.judge_prompt = judgePrompt;
			if (p.flags.quiet) job.quiet = true;
			if (p.opts.tools !== undefined) {
				if (p.opts.kind !== "prompt") throw new InboxError("--tools applies to prompt jobs only");
				job.tools = p.opts.tools.split(",").map((t) => t.trim()).filter(Boolean);
			}
			if (p.opts.timeout !== undefined) {
				job.timeout = Number(p.opts.timeout);
				if (!Number.isInteger(job.timeout) || job.timeout < 1) throw new InboxError("--timeout must be a whole number of seconds");
			}
			if (p.opts["deliver-within"] !== undefined) {
				if (p.opts.kind !== "turn") throw new InboxError("--deliver-within applies to turn jobs only");
				const d = Number(p.opts["deliver-within"]);
				if (!Number.isInteger(d) || d < 1) throw new InboxError("--deliver-within must be a whole number of minutes");
				job.deliver_within = d;
			}
			const next = job.enabled ? stamp(nextFire(job, new Date())) : undefined;
			withRulesLock(store, () => {
				const jobs = readJobs(store);
				if (jobs.some((j) => j.name === name)) throw new InboxError(`${name} is already registered; remove it first`);
				writeJobs(store, [...jobs.map(jobDefinition), job]);
				const fresh: RunState = { fires: 0, ...(next !== undefined ? { next_fire: next } : {}) };
				patchRunState(store, name, () => fresh);
			});
			return job.enabled ? `added ${name} next ${next}` : `added ${name} (disabled)`;
		},
	},
	"schedule set": {
		help: "Update catch-up or delivery policy on one job, keeping its runtime state.",
		args: ["name"],
		opts: {
			"catch-up": { choices: ["one", "skip"], help: "cron only: run the latest missed slot once or skip" },
			"catch-up-window": { help: "cron only: max minutes late to still run a missed slot" },
			"deliver-within": { help: "turn only: max minutes a waiting turn waits for an idle home" },
		},
		run: (p, store) => {
			if (p.opts["catch-up"] === undefined && p.opts["catch-up-window"] === undefined && p.opts["deliver-within"] === undefined)
				throw new InboxError("nothing to set: give --catch-up, --catch-up-window or --deliver-within");
			const windowMin = p.opts["catch-up-window"] === undefined ? undefined : Number(p.opts["catch-up-window"]);
			if (windowMin !== undefined && (!Number.isInteger(windowMin) || windowMin < 1))
				throw new InboxError("--catch-up-window must be a whole number of minutes");
			const deliverMin = p.opts["deliver-within"] === undefined ? undefined : Number(p.opts["deliver-within"]);
			if (deliverMin !== undefined && (!Number.isInteger(deliverMin) || deliverMin < 1))
				throw new InboxError("--deliver-within must be a whole number of minutes");
			return withRulesLock(store, () => {
				const jobs = readJobs(store);
				const job = findJob(jobs, p.args[0]);
				if (p.opts["catch-up"] !== undefined) {
					if (job.cron === undefined) throw new InboxError("--catch-up applies to cron jobs only");
					job.catch_up = p.opts["catch-up"] as "one" | "skip";
				}
				if (windowMin !== undefined) {
					if (job.cron === undefined) throw new InboxError("--catch-up-window applies to cron jobs only");
					job.catch_up_window = windowMin;
				}
				if (deliverMin !== undefined) job.deliver_within = deliverMin;
				writeJobs(store, jobs.map(jobDefinition));
				return `updated ${job.name}`;
			});
		},
	},
	"schedule ls": {
		help: "Jobs: name, when, next fire, last result, action.",
		run: (_p, store) => {
			const jobs = readJobs(store);
			if (!jobs.length) return "(no scheduled jobs)";
			return jobs
				.map((j) => {
					const when = j.cron || `every ${j.every}m`;
					const off = j.enabled === false ? "  (disabled)" : "";
					const inc = j.streak ? `  streak ${j.streak}${j.backoff_until ? ` backoff ${j.backoff_until}` : ""}` : j.backoff_until ? `  backoff ${j.backoff_until}` : "";
					return `${j.name}  ${when}  next ${j.next_fire || "-"}  last ${j.last?.status || "never"}  ${actionLine(j.action ?? ({} as Job["action"]))}${inc}${off}`;
				})
				.join("\n");
		},
	},
	"schedule rm": {
		help: "Remove a job.",
		args: ["name"],
		run: (p, store) =>
			withRulesLock(store, () => {
				const jobs = readJobs(store);
				findJob(jobs, p.args[0]);
				writeJobs(store, jobs.filter((j) => j.name !== p.args[0]).map(jobDefinition));
				deleteScheduleState(store, p.args[0]);
				return `removed ${p.args[0]}`;
			}),
	},
	"schedule enable": toggle(true),
	"schedule disable": toggle(false),
	"schedule run": {
		help: "Run due shell, prompt and digest jobs (a turn job waits for the home session; a judged job needs the live session). --job NAME runs one now.",
		opts: { due: { flag: true }, job: {} },
		run: async (p, store) => {
			if (p.flags.due === (p.opts.job !== undefined)) throw new InboxError("give exactly one of --due and --job");
			if (p.opts.job !== undefined) makeDue(store, p.opts.job);
			return (await runDue(store, { session: false })).join("\n");
		},
	},
	"schedule pending": {
		help: "Due jobs: name, `session` or `timer`, widget line.",
		run: (_p, store) => dueJobs(readJobs(store), new Date()).filter((d) => d.fire === "run").map(({ job: j }) => `${j.name}\t${needsSession(j) ? "session" : "timer"}\t${widgetLines(store, [j])[0]}`).join("\n"),
	},
	"schedule show": { help: "One job as JSON.", args: ["name"], run: (p, store) => JSON.stringify(findJob(readJobs(store), p.args[0])) },
	"schedule exec": { help: "Run a shell or prompt action and print its output. Records nothing.", args: ["name"], run: (p, store) => execAction(store, p.args[0]) },
	"schedule finish": {
		help: "Record one fire a session already ran, then advance the job.",
		args: ["name"],
		opts: { output: { required: true }, verdict: { choices: ["DISPATCHED", "FAIL", "INJECT", "SKIP"] }, summary: { default: "" }, error: { default: "" } },
		run: (p, store) => finishFire(store, p.args[0], { output: p.opts.output!, verdict: p.opts.verdict, summary: p.opts.summary, error: p.opts.error }),
	},
	"schedule widget": { help: "One line per job: name, next fire, last result.", run: (_p, store) => widgetLines(store).join("\n") },
	setup: {
		help: "Make the inbox directory usable: rules.yaml from the template if missing, cursors, first fires; fail if an enabled job's tools are missing.",
		run: (_p, store) => setup(store),
	},
	"rules-migrate": {
		help: "Rewrite the known old teams-digest prompt and add backfill_since. --dry-run prints the result without writing.",
		opts: { "dry-run": { flag: true } },
		run: (p, store) => {
			if (!p.flags["dry-run"]) return migrateRules(store);
			return migrateRulesText(fs.readFileSync(store.file("rules.yaml"), "utf8")).text;
		},
	},
	"board list": {
		help: "List cards on the personal channel's SharePoint task board.",
		opts: { "team-id": {}, "channel-id": {} },
		run: (p) =>
			runBoard(async (client, { formatBoardList, requirePersonalBoard }) => {
				const { board } = requirePersonalBoard({ teamId: p.opts["team-id"], channelId: p.opts["channel-id"] });
				return formatBoardList(await client.listCards(board));
			}),
	},
	"board upsert": {
		help: "Create or update a task card by thread id on the SharePoint task board.",
		args: ["thread-id"],
		opts: {
			status: { required: true, choices: ["waiting", "working", "done"] },
			title: {},
			summary: {},
			"thread-url": {},
			"team-id": {},
			"channel-id": {},
		},
		run: (p) =>
			runBoard(async (client, { buildThreadUrl, requirePersonalBoard }) => {
				const threadId = p.args[0].trim();
				if (!threadId) throw new InboxError("thread-id must not be empty");
				const { channel, board } = requirePersonalBoard({ teamId: p.opts["team-id"], channelId: p.opts["channel-id"] });
				let defaultThreadUrl: string | undefined;
				if (p.opts["thread-url"] === undefined) {
					const tenantId = await client.resolveTenantId(board);
					defaultThreadUrl = buildThreadUrl({
						teamId: channel.team_id,
						channelId: channel.channel_id,
						tenantId,
						threadId,
					});
				}
				const res = await client.upsertCard(board, {
					threadId,
					status: p.opts.status as BoardStatus,
					title: p.opts.title,
					summary: p.opts.summary,
					threadUrl: p.opts["thread-url"],
					defaultThreadUrl,
				});
				return `${res.action === "created" ? "Created" : "Updated"} card #${res.id} for thread ${res.threadId} in "${res.column}".`;
			}),
	},
	"board done": {
		help: "Move a task card to the done column by thread id (no-op if missing).",
		args: ["thread-id"],
		opts: { "team-id": {}, "channel-id": {} },
		run: (p) =>
			runBoard(async (client, { requirePersonalBoard }) => {
				const threadId = p.args[0].trim();
				if (!threadId) throw new InboxError("thread-id must not be empty");
				const { board } = requirePersonalBoard({ teamId: p.opts["team-id"], channelId: p.opts["channel-id"] });
				const res = await client.moveCard(board, threadId, "done");
				return res.updated
					? `Moved card #${res.id} for thread ${res.threadId} to "${res.column}".`
					: `No card found on board for thread ${res.threadId} (no-op).`;
			}),
	},
	"board setup": {
		help: "Ensure task board columns and KANBAN Board view CustomFormatter.",
		opts: { "team-id": {}, "channel-id": {} },
		run: (p) =>
			runBoard(async (client, { requirePersonalBoard }) => {
				const { board } = requirePersonalBoard({ teamId: p.opts["team-id"], channelId: p.opts["channel-id"] });
				const res = await client.ensureSchema(board);
				const parts: string[] = [];
				parts.push(res.createdFields.length > 0 ? `created fields: ${res.createdFields.join(", ")}` : "all fields present");
				if (res.updatedFields.length > 0) parts.push(`updated fields: ${res.updatedFields.join(", ")}`);
				if (res.addedViewFields.length > 0) parts.push(`added view fields: ${res.addedViewFields.join(", ")}`);
				parts.push(res.viewPatched ? `patched KANBAN view "${res.viewTitle ?? "Board"}"` : "no KANBAN Board view found to patch");
				return `Board setup complete (${parts.join("; ")}).`;
			}),
	},
	"pr watch": {
		help: "Watch one PR: its auto-reviews and failed checks become do rows owned by --owner, its merge a log row that closes the watch. The repo must be a github place in rules.yaml.",
		args: ["pr"],
		opts: { owner: { required: true, help: "the session that handles the PR's rows" }, note: { default: "", help: "why it is watched" } },
		run: (p, store) => {
			const { repo, number } = prRef(p.args[0]);
			watchPr(store, repo, number, p.opts.owner!, p.opts.note);
			return `watching ${repo}#${number} for ${p.opts.owner}`;
		},
	},
	"pr unwatch": {
		help: "Close a PR watch (also before a merge); a later `pr watch` reopens it.",
		args: ["pr"],
		run: (p, store) => {
			const { repo, number } = prRef(p.args[0]);
			unwatchPr(store, repo, number);
			return `unwatched ${repo}#${number}`;
		},
	},
	"pr merge": {
		help: "Merge a PR with a merge commit, only while its head is --match-head, then close its watch.",
		args: ["pr"],
		opts: { "match-head": { required: true, help: "the head commit the merge is pinned to; gh refuses if it moved" } },
		run: async (p, store) => {
			const { repo, number } = prRef(p.args[0]);
			const head = p.opts["match-head"]!;
			// gh refuses a moved head or a non-mergeable PR: the throw leaves the watch and cards untouched.
			await mergePr(realGh, repo, number, head);
			// The merge is done on GitHub from here: a failed state check keeps the watch open for the poll, and exits nonzero.
			let view;
			try {
				view = await viewPr(realGh, repo, number);
			} catch (e) {
				throw new InboxError(`merged by gh, but the state check failed: ${e instanceof Error ? e.message : String(e)}; the github-prs poll settles the watch`);
			}
			// A merge queue can exit 0 without merging: only a MERGED view settles, a queued one waits for the poll.
			if (view.state !== "MERGED") return `queued ${repo}#${number}: watch stays open; the github-prs poll settles the merge`;
			const settled = settleMergedPr(store, repo, number, mergedEvent(repo, number, view.title, view.url));
			const lines = [`merged ${repo}#${number} @${head.slice(0, 7)}`, settled.closed ? "watch closed" : "no open watch"];
			if (settled.owner !== undefined && settled.status !== undefined) lines.push(`agent ${settled.owner} card: ${settled.status}`);
			return lines.join("\n");
		},
	},
	"pr ls": {
		help: "PR watches as TSV: repo, number, owner, added_at, closed_at, note. --all lists closed watches too.",
		opts: { all: { flag: true, help: "also list closed watches" } },
		run: (p, store) =>
			formatTsv(
				listPrWatches(store, p.flags.all).map((w) => ({
					repo: w.repo,
					number: String(w.number),
					owner: w.owner,
					added_at: w.added_at,
					closed_at: w.closed_at ?? "",
					note: w.note,
				})),
				["repo", "number", "owner", "added_at", "closed_at", "note"],
			),
	},
	"hint add": {
		help: "Schedule a hint injected into the home session once due; repeating hints advance by whole --every periods. Upserts by key.",
		args: ["key", "text..."],
		opts: {
			at: { required: true, help: 'due time, local "YYYY-MM-DD HH:MM"' },
			every: { help: "repeat interval in minutes" },
		},
		run: (p, store) => {
			const h = putHint(store, {
				key: p.args[0],
				text: p.args.slice(1).join(" "),
				dueAt: p.opts.at!,
				...(p.opts.every !== undefined ? { everyMinutes: Number(p.opts.every) } : {}),
			});
			return `hint ${h.key} due ${h.dueAt}${h.everyMinutes !== undefined ? ` every ${h.everyMinutes}m` : ""}`;
		},
	},
	"hint ls": {
		help: "Hints as TSV: key, due_at, every_minutes, injected_at, done_at, text. --all lists done hints too.",
		opts: { all: { flag: true, help: "also list done hints" } },
		run: (p, store) =>
			formatTsv(
				listHints(store, { all: p.flags.all }).map((h) => ({
					key: h.key,
					due_at: h.dueAt,
					every_minutes: h.everyMinutes === undefined ? "" : String(h.everyMinutes),
					injected_at: h.injectedAt ?? "",
					done_at: h.doneAt ?? "",
					text: h.text,
				})),
				["key", "due_at", "every_minutes", "injected_at", "done_at", "text"],
			),
	},
	"hint done": {
		help: "Mark an open hint done so it stops firing.",
		args: ["key"],
		run: (p, store) => {
			if (!doneHint(store, p.args[0])) throw new InboxError(`no open hint '${p.args[0]}'`);
			return `done ${p.args[0]}`;
		},
	},
	"github auto-review": {
		help: "Parse PR JSON on stdin and print the latest TRACE auto-review fields (at, author, oid, verdict, and commit when named), or nothing if none.",
		noStore: true,
		run: () => {
			let pr: unknown;
			try {
				pr = JSON.parse(fs.readFileSync(0, "utf8"));
			} catch (e) {
				throw new InboxError(`invalid PR JSON on stdin: ${e instanceof Error ? e.message : String(e)}`);
			}
			if (!pr || typeof pr !== "object" || Array.isArray(pr)) {
				throw new InboxError("PR JSON on stdin must be a JSON object");
			}
			const latest = latestAutoReview(pr as { reviews?: unknown[]; comments?: unknown[] });
			if (!latest) return "";
			const lines = [`at=${latest.at}`, `author=${latest.author}`, `oid=${latest.oid}`, `verdict=${latest.verdict}`];
			if (latest.commit !== undefined) lines.push(`commit=${latest.commit}`);
			return lines.join("\n");
		},
	},
	"github poll": {
		help: "Poll GitHub PRs, notifications, and configured repository events into the inbox ledger. Positional repos replace the PR list; --dry-run previews without writing.",
		args: ["repo...?"],
		opts: { "dry-run": { flag: true, help: "preview rule matches without writing rows or advancing cursors" } },
		run: (p, store) => pollGithub(store, { repos: p.args.length ? p.args : undefined, dryRun: p.flags["dry-run"] }),
	},
};

const LIFTED_GROUPS: Record<string, true> = { pr: true, agent: true, schedule: true };

function wbCmdName(name: string): string {
	if (name === "dispatch" || name.startsWith("pr ") || name.startsWith("agent ") || name.startsWith("schedule ")) return name;
	if (name === "board list") return "inbox teams-board ls";
	if (name.startsWith("board ")) return `inbox teams-board ${name.slice(6)}`;
	return `inbox ${name}`;
}

function usage(name: string, cmd: Command): string {
	const args = (cmd.args ?? [])
		.map((a) => (a.endsWith("...?") ? `[${a.slice(0, -1)}]` : a.toUpperCase()))
		.join(" ");
	const opts = Object.entries(cmd.opts ?? {}).map(([k, o]) => {
		const value = o.flag ? "" : o.choices ? ` ${o.choices.join("|")}` : " TEXT";
		const notes = [o.help, o.required && "required", o.many && "repeatable", o.default && `default ${o.default}`].filter(Boolean).join("; ");
		return `  --${k}${value}${notes ? `  ${notes}` : ""}`;
	});
	return [`Usage: wb ${wbCmdName(name)}${args ? ` ${args}` : ""}${opts.length ? " [OPTIONS]" : ""}`, "", cmd.help, ...(opts.length ? ["", ...opts] : [])].join("\n");
}

function groupOverview(group: string): string {
	const display = group === "board" ? "inbox teams-board" : group;
	const entries = Object.entries(COMMANDS)
		.filter(([n]) => n.startsWith(`${group} `))
		.map(([n, c]) => {
			const sub = group === "board" && n === "board list" ? "ls" : n.slice(group.length + 1);
			return `  ${sub.padEnd(18)} ${c.help.split(". ")[0]}`;
		});
	return [`Usage: wb ${display} COMMAND [ARGS]... [OPTIONS]`, "", "Commands:", ...entries].join("\n");
}

function overview(): string {
	const entries = Object.entries(COMMANDS)
		.filter(([n]) => n !== "dispatch" && !Object.hasOwn(LIFTED_GROUPS, n.split(" ")[0]!))
		.map(([n, c]) => {
			const display = n === "board list" ? "teams-board ls" : n.startsWith("board ") ? `teams-board ${n.slice(6)}` : n;
			return `  ${display.padEnd(20)} ${c.help.split(". ")[0]}`;
		});
	return ["Usage: wb inbox COMMAND [ARGS]... [OPTIONS]", "", "Commands:", ...entries].join("\n");
}

function parse(name: string, cmd: Command, argv: string[]): Parsed {
	const specs = cmd.opts ?? {};
	const p: Parsed = { args: [], opts: {}, many: {}, flags: {} };
	let rest = false;
	for (let i = 0; i < argv.length; i++) {
		const word = argv[i];
		if (rest || !word.startsWith("--") || word === "-") {
			p.args.push(word);
			continue;
		}
		if (word === "--") {
			rest = true;
			continue;
		}
		const eq = word.indexOf("=");
		const key = word.slice(2, eq < 0 ? undefined : eq);
		const spec = specs[key];
		if (!spec) throw new InboxError(`No such option: --${key} (wb ${wbCmdName(name)} --help)`);
		if (spec.flag) {
			p.flags[key] = true;
			continue;
		}
		const value = eq < 0 ? argv[++i] : word.slice(eq + 1);
		if (value === undefined) throw new InboxError(`Option '--${key}' requires an argument.`);
		if (spec.choices && !spec.choices.includes(value)) throw new InboxError(`Invalid value for '--${key}': '${value}' is not one of ${spec.choices.map((c) => `'${c}'`).join(", ")}.`);
		if (spec.many) (p.many[key] ??= []).push(value);
		else p.opts[key] = value;
	}
	for (const [key, spec] of Object.entries(specs)) {
		if (spec.flag || spec.many) continue;
		if (p.opts[key] === undefined && spec.default !== undefined) p.opts[key] = spec.default;
		if (p.opts[key] === undefined && spec.required) throw new InboxError(`Missing option '--${key}'.`);
	}
	const names = cmd.args ?? [];
	const last = names.at(-1);
	const optionalVariadic = last?.endsWith("...?") ?? false;
	const variadic = optionalVariadic || (last?.endsWith("...") ?? false);
	const min = optionalVariadic ? names.length - 1 : names.length;
	if (p.args.length < min || (!variadic && p.args.length > names.length))
		throw new InboxError(`${name} takes ${variadic ? `at least ${min}` : names.length} argument(s): ${names.join(" ") || "none"}, got ${p.args.length}`);
	return p;
}

function parseGlobalBot(argv: string[]): { bot?: string; rest: string[] } {
	if (argv[0] === "--bot") {
		if (argv.length < 2 || !argv[1]) throw new InboxError("Option '--bot' requires an argument.");
		return { bot: argv[1], rest: argv.slice(2) };
	}
	if (argv[0]?.startsWith("--bot=")) {
		const bot = argv[0].slice("--bot=".length);
		if (!bot) throw new InboxError("Option '--bot' requires an argument.");
		return { bot, rest: argv.slice(1) };
	}
	return { rest: argv };
}

/**
 * Run one command line against a store; the stdout text, or an InboxError. In-process callers (the plugin, the MCP
 * server, tests) pass the store they mean; nothing here reads `--bot` or the environment. `main` owns that.
 */
export async function inbox(argv: string[], store: InboxStore): Promise<string> {
	if (argv[0] === "--bot" || argv[0]?.startsWith("--bot=")) throw new InboxError("--bot is a command-line flag; pass the store to inbox() instead");
	const resolved = resolveCommand(argv);
	if (resolved.kind === "text") return resolved.text;
	return resolved.cmd.run(parse(resolved.name, resolved.cmd, resolved.rest), store);
}

/** The command the line names, or the text to print when it names none (overview, usage, unknown command). */
function resolveCommand(stripped: string[]): { kind: "text"; text: string } | { kind: "command"; name: string; cmd: Command; rest: string[] } {
	const two = stripped.slice(0, 2).join(" ");
	const name = COMMANDS[two] ? two : stripped[0];
	const cmd = name ? COMMANDS[name] : undefined;
	if (!cmd) {
		const first = stripped[0];
		if (first && (Object.hasOwn(LIFTED_GROUPS, first) || first === "board")) {
			if (stripped.length === 1 || stripped[1] === "--help" || stripped[1] === "-h") return { kind: "text", text: groupOverview(first) };
			throw new InboxError(`No such command '${two}'.\n\n${groupOverview(first)}`);
		}
		if (!name || name === "--help" || name === "-h") return { kind: "text", text: overview() };
		throw new InboxError(`No such command '${stripped.slice(0, 2).join(" ")}'.\n\n${overview()}`);
	}
	const rest = stripped.slice(name.split(" ").length);
	const specs = cmd.opts ?? {};
	if (rest.some((word, i) => (word === "--help" || word === "-h") && !rest.slice(0, i).includes("--") && !(i > 0 && specs[rest[i - 1].slice(2)] && !specs[rest[i - 1].slice(2)].flag))) return { kind: "text", text: usage(name, cmd) };
	return { kind: "command", name, cmd, rest };
}

/** The CLI entry: `--bot` picks the store (cliStore), then the command runs against it. */
export async function main(argv: string[]): Promise<number> {
	try {
		const { bot, rest } = parseGlobalBot(argv);
		const resolved = resolveCommand(rest);
		const out =
			resolved.kind === "text"
				? resolved.text
				: await resolved.cmd.run(
						parse(resolved.name, resolved.cmd, resolved.rest),
						bot === undefined && resolved.cmd.noStore ? (undefined as unknown as InboxStore) : cliStore({ bot }),
					);
		if (out) process.stdout.write(out.endsWith("\n") ? out : `${out}\n`);
		return 0;
	} catch (e) {
		if (!(e instanceof InboxError || e instanceof BotConfigError || e instanceof BotNotFound)) throw e;
		process.stderr.write(`Error: ${e.message}\n`);
		return 1;
	}
}
