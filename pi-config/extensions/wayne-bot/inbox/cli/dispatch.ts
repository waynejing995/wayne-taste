/**
 * `inbox dispatch`: launch a delegated session from a brief that meets `_shared/task-prompt.md`, wait until its agent
 * is up, and register it with the retro round armed. Values are data: each argv goes to its mux as argv, and a remote
 * command quotes every element with `shq`.
 */
import { execFile } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { addAgent, type AgentEntry, MUXES, readAgents } from "./agents.ts";
import { checkBindable, type CardStatus } from "../../state/board.ts";
import { inboxErrors, withRead } from "../../state/db.ts";
import { readLive } from "../../state/rows.ts";
import { InboxError, recordDirect, STATES } from "./ledger.ts";
import { runProbe, type Probe } from "./probe.ts";
import type { InboxStore } from "./store.ts";

export const MAX_BYTES = 4000;
/** The UI flow's constant words, checked in the brief alongside the template's own steps and selector (see `templateRules`). */
export const UI_REPORT = ["comparison table", "review resolutions"];
/** Wayne's before/after screenshot rule: a UI brief asks for one. Kept as a constant; the template does not name it. */
export const UI_SCREENSHOT = "screenshot";
/** Appended to the caller's `--then`: the retro round after a done RESULT. */
export const RETRO =
	"After a `status: done` RESULT that is not itself a `## Retro` round: move RESULT.md to RESULT-round<N>.md and send the session one unattended `wayne-compress` retro round per wayne-inbox/references/delegate.md (candidates only, apply nothing).";
/** The slot in a launch argv that holds the pane id the first step printed (herdr splits, then runs in the new pane). */
export const PANE_SLOT = "<pane>";
export const DEFAULT_TEMPLATE = path.resolve(
	path.dirname(fs.realpathSync(fileURLToPath(import.meta.url))),
	"..", "..", "..", "..", "..", "_shared", "task-prompt.md",
);

const NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const HOST_RE = /^(?!-)[A-Za-z0-9._@:-]+$/;
/** Commands a pane shows when no agent runs in it (hc's `agent` field). */
const SHELLS = new Set(["", "bash", "sh", "zsh", "fish", "dash", "ksh"]);
const DEFAULT_STARTUP_S = 60;
const STARTUP_POLL_MS = 5000;
const EXEC_TIMEOUT_MS = 60_000;
export interface UiFlow {
	/** The four step names, in order: the bold lead-in of each numbered item of `### UI flow`. */
	steps: string[];
	/** The Gemini selector the template names in backticks (`Gemini 4 Neon (`…`)`). */
	selector: string;
}

/** One shell word: single quotes, with each embedded quote closed, escaped and reopened. */
export const shq = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

export interface TemplateRules {
	/** Required sections, then `Report:`, in template order. */
	headings: string[];
	/** Every section the template names, required or not: a boundary for bodies and for the order checks. */
	sections: string[];
	/** Mandatory sentences the brief must carry, compared after collapsing whitespace. */
	sentences: { name: string; text: string }[];
	/** The `### UI flow` steps and selector, read from the template. */
	ui: UiFlow;
}

export interface DispatchOpts {
	brief: string;
	name: string;
	mux: string;
	cwd: string;
	result: string;
	row: string;
	then: string;
	host?: string;
	window?: string;
	goal?: string;
	card?: number;
	ui?: boolean;
	dryRun?: boolean;
	template?: string;
	startupTimeout?: number;
}

export interface DispatchDeps {
	exec(argv: string[]): Promise<string>;
	probe(a: AgentEntry, want?: boolean, events?: boolean): Promise<Probe>;
	register(a: { name: string; mux: string; pane: string; host?: string; result?: string; goal?: string; thread?: string; row?: string; then?: string; card?: number }): Promise<string>;
	sleep(ms: number): Promise<void>;
	now(): number;
}

/** The `### UI flow` section: its numbered steps' bold lead-ins, and the selector in backticks after `Gemini 4 Neon (`. Missing parts fail loud. */
function uiFlow(template: string): UiFlow {
	const lines = template.split("\n");
	const start = lines.indexOf("### UI flow");
	if (start < 0) throw new InboxError("task-prompt template has no `### UI flow` section");
	const body: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (/^#{1,3} /.test(line)) break;
		body.push(line);
	}
	const steps = body.map((l) => /^\d+\. \*\*([^*]+?)\.?\*\*/.exec(l)?.[1]).filter((s): s is string => s !== undefined);
	const selector = /Gemini 4 Neon \(`([^`]+)`\)/.exec(body.join("\n"))?.[1];
	if (steps.length === 0 || !selector) throw new InboxError("task-prompt `### UI flow` lacks its numbered steps or the Gemini 4 Neon selector");
	return { steps, selector };
}

/** Read the contract from the template: the Sections table's required rows, the two sentences the skeleton and the Mid-session bullet carry, and the UI flow. */
export function templateRules(template: string): TemplateRules {
	const lines = template.split("\n");
	const start = lines.indexOf("## Sections");
	if (start < 0) throw new InboxError("task-prompt template has no `## Sections` table");
	const sections: string[] = [];
	const required: string[] = [];
	for (const line of lines.slice(start + 1)) {
		if (line.startsWith("## ")) break;
		if (!line.startsWith("| `")) continue;
		const cells = line.split("|").map((c) => c.trim());
		const name = /^`([^`]+)`$/.exec(cells[1] ?? "")?.[1];
		if (name === undefined) continue;
		sections.push(name);
		if (cells[2] === "yes") required.push(name);
	}
	const model = /^- (Coding\/testing worker model rule:.*)$/m.exec(template)?.[1];
	const mid = /\*\*Mid-session feedback\.\*\*[^"\n]*"([^"\n]+)"/.exec(template)?.[1];
	if (!model || !mid) throw new InboxError("task-prompt template lacks the model-rule line or the Mid-session feedback sentence");
	return {
		headings: [...required, "Report:"],
		sections,
		sentences: [
			{ name: "model rule", text: model },
			{ name: "mid-session feedback", text: mid },
		],
		ui: uiFlow(template),
	};
}

interface Layout {
	lines: string[];
	/** Section headings outside fences, in order of appearance. */
	hits: { name: string; line: number }[];
	/** The first line of each section that appears. */
	first: Map<string, number>;
	/** The section's text after its heading, up to the next heading; undefined when the section is absent. */
	body(name: string): string | undefined;
}

/** Where the sections of a brief are: a heading is a line that starts with a section name at column 0, outside a fence. */
function layout(brief: string, names: string[]): Layout {
	const lines = brief.split("\n");
	const hits: { name: string; line: number }[] = [];
	let fenced = false;
	lines.forEach((text, line) => {
		if (/^\s*(```|~~~)/.test(text)) {
			fenced = !fenced;
			return;
		}
		if (fenced) return;
		const name = names.find((n) => text.startsWith(n));
		if (name !== undefined) hits.push({ name, line });
	});
	const first = new Map<string, number>();
	for (const h of hits) if (!first.has(h.name)) first.set(h.name, h.line);
	return {
		lines,
		hits,
		first,
		body(name) {
			const line = first.get(name);
			if (line === undefined) return undefined;
			const next = hits.find((h) => h.line > line);
			return [lines[line]!.slice(name.length), ...lines.slice(line + 1, next?.line ?? lines.length)].join("\n").trim();
		},
	};
}

/** `--ui`: the Tasks body carries the template's four steps in order and its selector; Report names the comparison table and review resolutions; the brief asks for a screenshot. Each missing item is its own problem. */
function uiProblems(brief: string, ui: UiFlow, L: Layout): string[] {
	const problems: string[] = [];
	const norm = (s: string) => s.replace(/\s+/g, " ").toLowerCase();
	const tasks = norm(L.body("Tasks:") ?? "");
	let at = 0;
	for (const step of ui.steps) {
		const found = tasks.indexOf(norm(step), at);
		if (found < 0) {
			problems.push(tasks.includes(norm(step)) ? `--ui: \`Tasks:\` names the UI step "${step}" out of order` : `--ui: \`Tasks:\` lacks the UI step "${step}"`);
			continue;
		}
		at = found + step.length;
	}
	if (!tasks.includes(norm(ui.selector))) problems.push(`--ui: \`Tasks:\` lacks the Gemini selector \`${ui.selector}\``);
	const report = norm(L.body("Report:") ?? "");
	for (const phrase of UI_REPORT) if (!report.includes(phrase)) problems.push(`--ui: \`Report:\` lacks "${phrase}"`);
	if (!norm(brief).includes(UI_SCREENSHOT)) problems.push(`--ui: the brief lacks "${UI_SCREENSHOT}"`);
	return problems;
}

/** Every problem with a brief, at once; an empty list means it may launch. */
export function validateBrief(brief: string, rules: TemplateRules, o: { ui: boolean; result: string }): string[] {
	const problems: string[] = [];
	const bytes = Buffer.byteLength(brief, "utf8");
	if (bytes > MAX_BYTES) problems.push(`brief is ${bytes} bytes; the limit is ${MAX_BYTES}`);
	if (brief.includes("\0")) problems.push("brief contains a NUL byte");
	const L = layout(brief, rules.sections);
	const found = rules.headings.filter((h) => L.first.has(h));
	for (const h of rules.headings) if (!L.first.has(h)) problems.push(`missing section \`${h}\``);
	for (let i = 1; i < found.length; i++)
		if (L.first.get(found[i]!)! < L.first.get(found[i - 1]!)!) problems.push(`section \`${found[i]}\` is out of order`);
	const firstNonBlank = L.lines.findIndex((l) => l.trim() !== "");
	if (L.first.has("Pain:") && firstNonBlank !== L.first.get("Pain:")) problems.push("`Pain:` must be the first section");
	const goal = L.first.get("Goal:");
	if (goal !== undefined && L.first.has("Skill:") && L.hits.find((h) => h.line > goal)?.name !== "Skill:")
		problems.push("`Skill:` must be the section right after `Goal:`");
	const skill = L.body("Skill:");
	if (skill !== undefined && !/skill:\/\/\S/.test(skill) && !skill.includes("none (read-only)"))
		problems.push("`Skill:` names no `skill://` and is not `none (read-only)`");
	for (const h of found) if (L.body(h) === "") problems.push(`section \`${h}\` is empty`);
	const flat = brief.replace(/\s+/g, " ");
	for (const s of rules.sentences)
		if (!flat.includes(s.text.replace(/\s+/g, " "))) problems.push(`missing the mandatory ${s.name} sentence`);
	const report = L.body("Report:");
	if (report !== undefined && !report.includes(o.result)) problems.push(`\`Report:\` does not name the RESULT path ${o.result}`);
	if (o.ui) problems.push(...uiProblems(brief, rules.ui, L));
	return problems;
}

/** The ssh argv that runs `argv` on `host` with the mux's PATH. Each element is quoted; the PATH export is left to the remote shell. */
export function remote(host: string, argv: string[]): string[] {
	if (!HOST_RE.test(host)) throw new InboxError(`bad ssh host: ${host}`);
	const cmd = `export PATH=$HOME/.local/bin:$HOME/.bun/bin:$PATH; ${argv.map(shq).join(" ")}`;
	return ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", host, cmd];
}

const onHost = (host: string, argv: string[]): string[] => (host === "local" ? argv : remote(host, argv));

/**
 * The mux commands that start a session with `INNER`: the watch name, the RESULT path and the staged brief as goal.
 * The first step prints the pane id (`parsePane`); a later step may name it with `PANE_SLOT`.
 */
export function launchPlan(mux: string, o: { name: string; cwd: string; result: string; brief: string }): string[][] {
	const inner = `WAYNE_AGENT_WATCH=${shq(o.name)} WAYNE_AGENT_RESULT=${shq(o.result)} omp --goal "$(cat ${shq(o.brief)})"`;
	const wrapped = `${inner}; exec bash`;
	switch (mux) {
		case "tern":
			return [["tern", "new", "session", o.name, "--cwd", o.cwd, "--keep-open", "--json", "--", "bash", "-lc", wrapped]];
		case "tmux":
			return [["tmux", "new-session", "-d", "-s", o.name, "-c", o.cwd, "-P", "-F", "#{pane_id}", `bash -lc ${shq(wrapped)}`]];
		case "hc":
			return [["hc", "run", "--bg", "--json", "--no-parent", "--keep", "--name", o.name, "--cwd", o.cwd, "--", "bash", "-lc", wrapped]];
		case "herdr":
			return [
				["herdr", "pane", "split", "--current", "--direction", "right", "--cwd", o.cwd, "--no-focus"],
				["herdr", "pane", "run", PANE_SLOT, inner],
			];
		default:
			throw new InboxError(`--mux must be one of ${MUXES.join(", ")}`);
	}
}

/** The pane id a launch step printed. Anything else is an error: a registration needs the pane. */
export function parsePane(mux: string, stdout: string): string {
	const out = stdout.trim();
	const fail = (why: string): never => {
		throw new InboxError(`${mux} printed no pane id (${why}): ${out.slice(0, 200)}`);
	};
	if (mux === "tmux") return /^%\d+$/.test(out) ? out : fail("want %N");
	let j;
	try {
		j = JSON.parse(out);
	} catch {
		return fail("not JSON");
	}
	switch (mux) {
		case "tern":
			return Number.isInteger(j?.block) ? String(j.block) : fail("no block");
		case "hc":
			return typeof j?.address === "string" && j.address !== "" ? j.address : fail("no address");
		case "herdr": {
			const id = j?.result?.pane?.pane_id;
			return typeof id === "string" && id !== "" ? id : fail("no pane_id");
		}
		default:
			return fail("unknown mux");
	}
}

function execArgv(argv: string[]): Promise<string> {
	const { promise, resolve, reject } = Promise.withResolvers<string>();
	execFile(argv[0]!, argv.slice(1), { timeout: EXEC_TIMEOUT_MS, maxBuffer: 1 << 20 }, (err, stdout, stderr) => {
		if (err) reject(new InboxError(`${argv[0]} failed: ${(stderr || stdout || err.message).trim()}`));
		else resolve(stdout.trim());
	});
	return promise;
}

function liveDepsFor(store: InboxStore): DispatchDeps {
	return {
		exec: execArgv,
		probe: (a, want, events) => runProbe(store, a, want, events),
		register: (a) => addAgent(store, a),
		sleep: (ms) => {
			const { promise, resolve } = Promise.withResolvers<void>();
			setTimeout(resolve, ms);
			return promise;
		},
		now: () => Date.now(),
	};
}

const msg = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function readText(file: string, what: string): string {
	try {
		return fs.readFileSync(file, "utf8");
	} catch (e) {
		throw new InboxError(`cannot read ${what} ${file}: ${msg(e)}`);
	}
}

function flagProblems(o: DispatchOpts, template: string): string[] {
	const problems: string[] = [];
	if (!NAME_RE.test(o.name ?? "")) problems.push(`--name must match ${NAME_RE.source}`);
	if (!MUXES.includes(o.mux)) problems.push(`--mux must be one of ${MUXES.join(", ")}`);
	if (o.window !== undefined && o.mux !== "tern") problems.push("--window requires --mux tern");
	for (const [flag, value] of [["--brief", o.brief], ["--cwd", o.cwd], ["--result", o.result], ["--template", template]] as const)
		if (!path.isAbsolute(value ?? "")) problems.push(`${flag} must be an absolute path`);
	if (!(o.row ?? "").trim()) problems.push("--row is required: a live ledger row or auto");
	if (!(o.then ?? "").trim()) problems.push("--then is required: the plan for the session's RESULT");
	if (o.host !== undefined && o.host !== "local" && !HOST_RE.test(o.host)) problems.push(`bad ssh host: ${o.host}`);
	const startup = o.startupTimeout ?? DEFAULT_STARTUP_S;
	if (!(Number.isFinite(startup) && startup > 0)) problems.push("--startup-timeout must be a positive number of seconds");
	return problems;
}

/** Refuse before any side effect: a name already watched, a row that is not live, or an unbindable card. */
function preflight(store: InboxStore, name: string, row: string, card?: number): CardStatus | undefined {
	if (readAgents(store).some((a) => a.name === name)) throw new InboxError(`${name} is already watched: close it first (inbox agent close ${name})`);
	if (row !== "auto") {
		const live = readLive(store).some((r) => r.id === row && STATES.includes(r.state));
		if (!live) throw new InboxError(`row ${row} is not a live ledger row (inbox ls)`);
	}
	if (card === undefined) return undefined;
	return inboxErrors(() => {
		const status = withRead(store.root, undefined, (db) => checkBindable(db, card, store.slug, name), { busyTimeoutMs: store.busyTimeoutMs });
		if (status === undefined) throw new InboxError(`no card #${card}`);
		return status;
	});
}

/** One shell command: the directory must exist; the run directory is made and the brief written into it. */
function stageScript(cwd: string, dir: string, file: string, content: string): string {
	return `test -d ${shq(cwd)} || { echo ${shq(`no such directory: ${cwd}`)} >&2; exit 1; } && mkdir -p ${shq(dir)} && printf %s ${shq(content)} > ${shq(file)}`;
}

function manualRegister(e: { name: string; mux: string; pane: string; host: string; result: string; goal: string; row: string; then: string; card?: number }): string {
	return `inbox agent add ${e.name} --mux ${e.mux} --pane ${shq(e.pane)} --host ${e.host} --row ${e.row} --then ${shq(e.then)} --result ${shq(e.result)} --goal ${shq(e.goal)}${e.card !== undefined ? ` --card ${e.card}` : ""}`;
}

function killCommand(mux: string, name: string, pane: string, host: string): string {
	const cmd =
		mux === "tern" ? `tern kill session ${name}`
		: mux === "tmux" ? `tmux kill-session -t ${name}`
		: mux === "hc" ? `hc kill ${shq(pane)}`
		: `herdr pane close ${shq(pane)}`;
	return host === "local" ? cmd : `ssh ${host} ${shq(cmd)}`;
}

async function agentUp(entry: AgentEntry, deps: DispatchDeps): Promise<boolean> {
	if (entry.mux === "hc") {
		const term = JSON.parse(await deps.exec(onHost(entry.host, ["hc", "get", entry.pane])));
		return term.state === "live" && !SHELLS.has(path.basename(String(term.agent ?? "")));
	}
	const probe = await deps.probe(entry);
	return entry.mux === "herdr" ? probe.alive : (probe.agent_pid ?? 0) > 0;
}

/** Probe every STARTUP_POLL_MS until an agent shows or the timeout passes. A probe error is kept and reported if the timeout wins. */
async function waitForAgent(entry: AgentEntry, timeoutS: number, deps: DispatchDeps): Promise<{ ok: boolean; last?: unknown }> {
	const deadline = deps.now() + timeoutS * 1000;
	let last: unknown;
	for (;;) {
		try {
			if (await agentUp(entry, deps)) return { ok: true };
			last = undefined;
		} catch (e) {
			last = e;
		}
		if (deps.now() >= deadline) return { ok: false, last };
		await deps.sleep(STARTUP_POLL_MS);
	}
}

/** Validate, then stage, launch, wait for the agent and register it. `--dry-run` prints the same commands and runs none. */
export async function dispatch(store: InboxStore, o: DispatchOpts, deps: DispatchDeps = liveDepsFor(store)): Promise<string> {
	const template = o.template ?? DEFAULT_TEMPLATE;
	const flagErrors = flagProblems(o, template);
	const briefText = readText(o.brief, "brief");
	const rules = templateRules(readText(template, "template"));
	const errors = [...flagErrors, ...validateBrief(briefText, rules, { ui: !!o.ui, result: o.result })];
	if (errors.length) throw new InboxError(`${o.brief} does not meet ${template}:\n${errors.map((e) => `- ${e}`).join("\n")}`);

	const host = o.host && o.host !== "local" ? o.host : "local";
	const name = o.name;
	let row = o.row.trim();
	const then = `${o.then.trim()} ${RETRO}`;
	const goalText = o.goal || layout(briefText, rules.sections).body("Goal:") || "";
	const goal = goalText.replace(/\s+/g, " ").trim();
	const dir = path.dirname(o.result);
	const staged = path.join(dir, "brief.md");
	const staging = ["bash", "-c", stageScript(o.cwd, dir, staged, briefText)];
	const plan = launchPlan(o.mux, { name, cwd: o.cwd, result: o.result, brief: staged });
	const windowPlan = o.window === undefined ? [] : [["tern", "move", PANE_SLOT, "window", o.window, "--json"], ["tern", "kill", "session", name]];
	const startupS = o.startupTimeout ?? DEFAULT_STARTUP_S;
	const registerLine = (pane: string) => manualRegister({ name, mux: o.mux, pane, host, result: o.result, goal, row, then, card: o.card });
	const cardStatus = preflight(store, name, row, o.card);

	if (o.dryRun)
		return [
			`stage: ${onHost(host, staging).map(shq).join(" ")}`,
			...(row === "auto" ? [`would create row: dispatch do ${name} — ${goal} (${o.brief})`] : []),
			...(cardStatus !== undefined ? [`would bind card #${o.card} (${cardStatus} -> working)`] : []),
			...plan.map((step) => `launch: ${onHost(host, step).map(shq).join(" ")}`),
			`register: ${row === "auto" ? registerLine(PANE_SLOT).replace("--row auto", "--row <new-row-id>") : registerLine(PANE_SLOT)}`,
			...windowPlan.map((step) => `window: ${onHost(host, step).map(shq).join(" ")}`),
		].join("\n");

	await deps.exec(onHost(host, staging));
	const autoRow = row === "auto";
	if (autoRow) row = recordDirect(store, "dispatch", "do", `${name}:${Date.now()}`, goal, "dispatch", o.brief).split(" ")[1]!;
	let pane = "";
	const recovery = (p: string) => [`kill the pane if it is stuck: ${killCommand(o.mux, name, p, host)}`, `register it once an agent runs there: ${registerLine(p)}`];
	let report: string;
	try {
		for (const [i, step] of plan.entries()) {
			const out = await deps.exec(onHost(host, step.map((a) => (a === PANE_SLOT ? pane : a))));
			if (i === 0) pane = parsePane(o.mux, out);
		}
		const entry: AgentEntry = { name, mux: o.mux, host, pane, result: o.result };
		const up = await waitForAgent(entry, startupS, deps);
		if (!up.ok)
			throw new InboxError(
				[`${name} shows no agent on ${o.mux} pane ${pane} (${host}) after ${startupS}s; nothing registered.`, ...(up.last !== undefined ? [`last probe error: ${msg(up.last)}`] : [])].join("\n"),
			);
		try {
			report = await deps.register({ name, mux: o.mux, pane, host, result: o.result, goal, row, then, ...(o.card !== undefined ? { card: o.card } : {}) });
		} catch (e) {
			throw new InboxError(`registering ${name} failed: ${msg(e)}`);
		}
	} catch (e) {
		// After a launch step ran, dispatch never kills the pane: it prints the commands that do.
		if (!pane) throw new InboxError(`${msg(e)}\n${name} may have started on ${o.mux} without a pane id: find its session there and kill it. Nothing registered.`);
		throw new InboxError([msg(e), `${name} runs on ${o.mux} pane ${pane} (${host}).`, ...recovery(pane)].join("\n"));
	}
	// Window operations run after registration so a failed move never loses the watch.
	for (const [i, step] of windowPlan.entries()) {
		const command = onHost(host, step.map((a) => a === PANE_SLOT ? pane : a));
		try {
			await deps.exec(command);
		} catch (e) {
			const pending = windowPlan.slice(i).map((s) => onHost(host, s.map((a) => a === PANE_SLOT ? pane : a)).map(shq).join(" "));
			throw new InboxError(`window ${i === 0 ? "move" : "kill"} failed: ${msg(e)}\nagent is registered as ${name} on pane ${pane} (${host})\nrun by hand: ${pending.join(" then ")}`);
		}
	}
	return `launched ${name} on ${o.mux} pane ${pane} (${host})${autoRow ? ` for row ${row}` : ""}\n${report}`;
}
