/**
 * Bounded, redacted `gh` CLI runner.
 */
import { spawn } from "node:child_process";
import { InboxError } from "../ledger.ts";
import { redact } from "./redact.ts";

export type GhResult = { code: number; stdout: string; stderr: string };
export type GhExec = (args: string[], opts: { timeoutMs: number }) => Promise<GhResult>;

export const GH_TIMEOUT_MS = 30_000;

/** Run `gh` with `args` (no shell), killing with SIGKILL after `opts.timeoutMs`. */
export const realGh: GhExec = (args, opts) => {
	const { promise, resolve, reject } = Promise.withResolvers<GhResult>();
	const child = spawn("gh", args, { stdio: ["ignore", "pipe", "pipe"] });
	const out: Buffer[] = [];
	const err: Buffer[] = [];
	let timedOut = false;
	let settled = false;

	child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
	child.stderr.on("data", (chunk: Buffer) => err.push(chunk));

	const timer = setTimeout(() => {
		timedOut = true;
		child.kill("SIGKILL");
	}, opts.timeoutMs);

	child.on("exit", () => {
		if (timedOut) {
			child.stdout.destroy();
			child.stderr.destroy();
		}
	});

	child.on("error", (e) => {
		clearTimeout(timer);
		if (settled) return;
		settled = true;
		if ((e as NodeJS.ErrnoException).code === "ENOENT") {
			reject(new InboxError("gh not found on PATH"));
		} else {
			reject(new InboxError(`gh failed to start: ${e.message}`));
		}
	});

	child.on("close", (code) => {
		clearTimeout(timer);
		if (settled) return;
		settled = true;
		const stdout = Buffer.concat(out).toString("utf8");
		if (timedOut) {
			resolve({ code: 124, stdout, stderr: `timed out after ${opts.timeoutMs} ms` });
		} else {
			resolve({ code: code ?? 1, stdout, stderr: Buffer.concat(err).toString("utf8") });
		}
	});

	return promise;
};

/**
 * Merge PR `number` of `repo` with a merge commit, only if its head is still `headSha`: gh refuses when the head moved.
 * The method is `--merge` only; squash and rebase are never passed. A nonzero exit is an InboxError carrying gh's stderr.
 */
export async function mergePr(exec: GhExec, repo: string, number: number, headSha: string): Promise<void> {
	const r = await exec(["pr", "merge", String(number), "-R", repo, "--merge", "--match-head-commit", headSha], { timeoutMs: GH_TIMEOUT_MS });
	if (r.code !== 0) throw new InboxError(redact(`gh pr merge failed (exit ${r.code}): ${r.stderr.trim()}`));
}

/** The state, title and URL of a PR after a merge attempt: a merge queue can exit `gh pr merge` 0 without merging, and the merged row names the title and URL. */
export interface PrView {
	state: string;
	title: string;
	url: string;
}

/** Read PR `number` of `repo`'s state, title and URL: `gh pr view --json state,title,url`. Only a MERGED view settles. */
export async function viewPr(exec: GhExec, repo: string, number: number): Promise<PrView> {
	return ghJson<PrView>(exec, ["pr", "view", String(number), "-R", repo, "--json", "state,title,url"]);
}

/** Execute `gh` via `exec` and parse JSON stdout; redact any nonzero exit or non-JSON error. */
export async function ghJson<T>(exec: GhExec, args: string[], timeoutMs: number = GH_TIMEOUT_MS): Promise<T> {
	const r = await exec(args, { timeoutMs });
	const sub = args[0] ?? "";
	if (r.code !== 0) {
		throw new InboxError(redact(`gh ${sub} failed (exit ${r.code}): ${r.stderr.trim()}`));
	}
	try {
		return JSON.parse(r.stdout) as T;
	} catch {
		throw new InboxError(redact(`gh ${sub} returned non-JSON output: ${r.stdout.slice(0, 200)}`));
	}
}
