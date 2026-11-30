/**
 * Once-per-session reminder to write a dispatch brief from the template and run a retro round.
 *
 * Injected on `before_agent_start` when the inbox is set up and the session has a UI. Never
 * registers a `tool_call` handler.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

// omp loads the plugin through a symlink (~/.omp/plugins/node_modules/pi-ext-m365); realpath
// reaches the checkout. inbox/ is four dirs below the skills repo root.
const here = path.dirname(fs.realpathSync(fileURLToPath(import.meta.url)));
const TEMPLATE = path.resolve(here, "..", "..", "..", "..", "_shared", "task-prompt.md");
const DISPATCH_BIN = path.resolve(here, "..", "bin", "dispatch");

export const DISPATCH_PROMPT =
	`When you launch a delegated session, write its brief from ${TEMPLATE}. ` +
	"Start with Pain:, Goal:, and a Skill: Follow <skill> line that tells the executor to read `skill://<name>` first. " +
	`Run ${DISPATCH_BIN} --dry-run first, then without. ` +
	"After a `status: done` RESULT that is not itself a `## Retro` round, send one unattended `wayne-compress` retro round per wayne-inbox/references/delegate.md (candidates only, apply nothing).";

export function dispatchPrompt(pi: Pick<ExtensionAPI, "on">, enabled: () => boolean): void {
	let injected = false;
	const reset = () => {
		injected = false;
	};

	for (const ev of ["session_start", "session_switch", "session_compact"] as const) {
		pi.on(ev, reset);
	}

	pi.on("before_agent_start", (_event, ctx) => {
		if (injected || !enabled() || !ctx.hasUI) return undefined;
		injected = true;
		return {
			message: {
				customType: "inbox-dispatch-prompt",
				content: DISPATCH_PROMPT,
				display: false,
			},
		};
	});
}
