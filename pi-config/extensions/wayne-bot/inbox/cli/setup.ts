/**
 * `inbox setup`: make an inbox directory usable, the one init path for the CLI.
 * Jobs run in wayne-botd (`wb daemon run`), never in an omp session; a bot's home is the main session
 * working in its folder (`omp --cwd ~/.wayne/bots/<slug>`, or `/move` into it), which receives cards and turns.
 *
 * It never overwrites: a missing rules.yaml is copied from templates/rules.yaml, missing cursors are started at
 * "now" (what is already in the ledger, and mail already received, is not news), and enabled jobs with no
 * next fire get one. Then it checks that every enabled job can run here and fails loud naming what is missing.
 */
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { BIN_DIR, nextFire, onPath, readJobs, type Job } from "./jobs.ts";
import { getCursor, putCursor } from "../../state/cursors.ts";
import { ensureBotImported } from "../../state/legacy-import.ts";
import { maxId } from "../../state/rows.ts";
import { patchRunState } from "../../state/schedule.ts";
import { InboxError, stamp, withRulesLock } from "./ledger.ts";
import type { InboxStore } from "./store.ts";

export const TEMPLATE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "templates", "rules.yaml");
/** Node the `inbox` launcher needs: stripTypeScriptTypes and module.register. */
const NODE_MIN = [22, 13];
/** What a shell job's program needs beyond itself. */
const NEEDS: Record<string, string[]> = { "watch-prs.sh": ["gh"], "pr-ready.sh": ["gh", "jq"], inbox: ["node", "bash"], wb: ["node", "bash"] };
/** The shell job argv that polls GitHub PRs (`wb inbox github poll`) needs gh. */
const GITHUB_POLL = ["wb", "inbox", "github", "poll"];

export function isSetUp(store: InboxStore): boolean {
	return fs.existsSync(store.file("rules.yaml"));
}

/** Directory, cursors and rules.yaml. Idempotent; returns what it created. */
export function initInbox(store: InboxStore): string[] {
	const made: string[] = [];
	fs.mkdirSync(store.file("cursors"), { recursive: true });
	const rules = store.file("rules.yaml");
	if (!fs.existsSync(rules)) {
		fs.copyFileSync(TEMPLATE, rules, fs.constants.COPYFILE_EXCL);
		made.push(`created ${rules} from the template`);
	}
	ensureBotImported(store);
	if (getCursor<number>(store, "session-push") === undefined) {
		const max = maxId(store, "live");
		putCursor(store, "session-push", max);
		made.push(`started session-push cursor at row ${max}`);
	}
	withRulesLock(store, () => {
		const jobs = readJobs(store);
		const fresh = jobs.filter((j) => j.enabled !== false && !j.next_fire);
		for (const j of fresh) {
			const next = stamp(nextFire(j, new Date()));
			patchRunState(store, j.name, (s) => (s.next_fire ? undefined : { ...s, next_fire: next }));
			j.next_fire = next;
		}
		if (fresh.length) made.push(`scheduled ${fresh.map((j) => `${j.name} (next ${j.next_fire})`).join(", ")}`);
	});
	return made;
}

function nodeVersion(): string | undefined {
	const r = spawnSync("node", ["--version"], { encoding: "utf8" });
	return r.status === 0 ? r.stdout.trim() : undefined;
}

/** The programs an enabled job needs that this machine lacks, as `job: what`. */
export function missingTools(store: InboxStore, jobs: Job[] = readJobs(store)): string[] {
	const found = (name: string) => (path.isAbsolute(name) ? fs.existsSync(name) : !!onPath(name) || fs.existsSync(path.join(BIN_DIR, name)));
	const missing: string[] = [];
	const version = nodeVersion();
	const [major, minor] = (version ?? "v0.0").slice(1).split(".").map(Number);
	if (!version) missing.push("inbox launcher: node is not on PATH");
	else if (major < NODE_MIN[0] || (major === NODE_MIN[0] && minor < NODE_MIN[1])) missing.push(`inbox launcher: node ${version} is older than v${NODE_MIN.join(".")}`);
	for (const job of jobs) {
		if (job.enabled === false) continue;
		const a = job.action;
		const need: string[] = [];
		if (a?.kind === "shell") {
			const prog = a.argv[0];
			need.push(prog, ...(NEEDS[path.basename(prog)] ?? []));
			if (a.argv.join(" ") === GITHUB_POLL.join(" ")) need.push("gh");
		} else if ((a?.kind === "prompt" || a?.kind === "digest") && !process.env.INBOX_AGENT) {
			if (!onPath("omp") && !onPath("pi")) missing.push(`${job.name}: a prompt job needs omp or pi on PATH`);
		} else if (a?.kind === "prompt" || a?.kind === "digest") need.push(process.env.INBOX_AGENT!);
		for (const n of new Set(need)) if (n !== "node" && !found(n)) missing.push(`${job.name}: ${n} is not on PATH`);
	}
	return missing;
}

/** `inbox setup`: init, then fail loud on a missing tool. */
export function setup(store: InboxStore): string {
	const made = initInbox(store);
	const missing = missingTools(store);
	const jobs = readJobs(store)
		.map((j) => `${j.name}${j.enabled === false ? " (disabled)" : ` next ${j.next_fire}`}`)
		.join(", ");
	const lines = [made.length ? made.join("\n") : `${store.dir} is already set up`, `jobs: ${jobs || "none"}`];
	if (missing.length) throw new InboxError(`${lines.join("\n")}\nmissing:\n${missing.map((m) => `  ${m}`).join("\n")}\nInstall them, or \`wb schedule disable <job>\`, then run setup again.`);
	lines.push("tools: ok", "Jobs run in wayne-botd (start it with `wb daemon install --now`, check with `wb daemon status`); the bot's home session only receives cards and turns: start omp in the bot folder (`omp --cwd ~/.wayne/bots/<slug>`, or `/move` into it). `/bot` shows status.");
	return lines.join("\n");
}
