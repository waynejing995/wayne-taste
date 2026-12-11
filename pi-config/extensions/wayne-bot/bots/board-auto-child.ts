/**
 * Starts `bin/board auto drain|sync` and logs a non-zero exit. No state import: the MCP server loads home, and
 * home must not pull `node:sqlite` into bun.
 */
import { execFile } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const LAUNCHER = join(dirname(dirname(fileURLToPath(import.meta.url))), "bin", "wb");

export type BoardRun = (file: string, args: string[]) => Promise<{ stderr?: string } | void> | void;

export function defaultBoardRun(file: string, args: string[]): Promise<{ stderr: string }> {
	const { promise, resolve, reject } = Promise.withResolvers<{ stderr: string }>();
	execFile(file, args, { maxBuffer: 16 << 20 }, (e, _stdout, stderr) => {
		if (e) {
			const err = e instanceof Error ? e : new Error(String(e));
			reject(Object.assign(err, { stderr: String(stderr ?? "") }));
			return;
		}
		resolve({ stderr: String(stderr ?? "") });
	});
	return promise;
}

function childError(e: unknown): string {
	const stderr = e && typeof e === "object" && "stderr" in e ? String(e.stderr) : e instanceof Error ? e.message : String(e);
	return stderr.trim();
}

const running = new Set<Promise<void>>();

/** Start `bin/wb board auto drain|sync` and log `wayne-bot: board auto <verb> failed: <stderr>` on a non-zero exit. */
export function startBoardAuto(verb: "drain" | "sync", run: BoardRun = defaultBoardRun): void {
	const child = Promise.resolve(run(LAUNCHER, ["board", "auto", verb]))
		.then(
			() => {},
			(e: unknown) => console.error(`wayne-bot: board auto ${verb} failed: ${childError(e)}`),
		)
		.finally(() => {
			running.delete(child);
		});
	running.add(child);
}

/** Resolves once every child started so far has exited (success or failure). */
export async function settleBoardAuto(): Promise<void> {
	while (running.size > 0) await Promise.all([...running]);
}
