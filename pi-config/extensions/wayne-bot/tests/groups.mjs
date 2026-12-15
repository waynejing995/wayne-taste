import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));

export const groups = [
	{ label: "inbox card", script: join(root, "inbox", "tests", "card.test.mjs"), local: false },
	{ label: "inbox agents", script: join(root, "inbox", "tests", "agents.test.mjs"), local: false },
	{ label: "inbox schedule", script: join(root, "inbox", "tests", "schedule.test.mjs"), local: false },
	{ label: "inbox probe", script: join(root, "inbox", "tests", "probe.test.mjs"), local: false },
	{ label: "inbox probe channel", script: join(root, "inbox", "tests", "probe-channel.test.mjs"), local: false },
	{ label: "inbox auto-review", script: join(root, "inbox", "tests", "auto-review.test.mjs"), local: false },
	{ label: "inbox github gh", script: join(root, "inbox", "tests", "github-gh.test.mjs"), local: false },
	{ label: "pr ready", script: join(root, "tests", "pr-ready.test.mjs"), local: false },
	{ label: "inbox github poll", script: join(root, "inbox", "tests", "github-poll.test.mjs"), local: false },
	{ label: "bot registry", script: join(root, "tests", "registry.test.mjs"), local: false },
	{ label: "bot edit", script: join(root, "tests", "bot-edit.test.mjs"), local: false, isolated: true },
	{ label: "bot colleagues", script: join(root, "tests", "colleagues.test.mjs"), local: false },
	{ label: "bot cli", script: join(root, "tests", "bot-cli.test.mjs"), local: false },
	{ label: "bot db", script: join(root, "tests", "bot-db.test.mjs"), local: false, isolated: true },
	{ label: "bot clock", script: join(root, "tests", "clock.test.mjs"), local: false },
	{ label: "bot rm", script: join(root, "tests", "bot-rm.test.mjs"), local: false, isolated: true },
	{ label: "state db", script: join(root, "tests", "state-db.test.mjs"), local: false, isolated: true },
	{ label: "state migrate v2", script: join(root, "tests", "state-migrate-v2.test.mjs"), local: false, isolated: true },
	{ label: "state migrate v2 prop", script: join(root, "tests", "state-migrate-v2.prop.test.mjs"), local: false, isolated: true },
	{ label: "state migrate v3", script: join(root, "tests", "state-migrate-v3.test.mjs"), local: false, isolated: true },
	{ label: "state migrate v5", script: join(root, "tests", "state-migrate-v5.test.mjs"), local: false, isolated: true },
	{ label: "state import", script: join(root, "tests", "state-import.test.mjs"), local: false, isolated: true },
	{ label: "state search", script: join(root, "tests", "state-search.prop.test.mjs"), local: false, isolated: true },
	{ label: "state isolation", script: join(root, "tests", "state-isolation.prop.test.mjs"), local: false, isolated: true },
	{ label: "state import prop", script: join(root, "tests", "state-import.prop.test.mjs"), local: false, isolated: true },
	{ label: "state files", script: join(root, "tests", "state-files.test.mjs"), local: false, isolated: true },
	{ label: "rules static", script: join(root, "tests", "rules-static.test.mjs"), local: false, isolated: true },
	{ label: "state fence", script: join(root, "tests", "state-fence.test.mjs"), local: false, isolated: true },
	{ label: "rows import", script: join(root, "tests", "rows-import.test.mjs"), local: false, isolated: true },
	{ label: "thens cursors import", script: join(root, "tests", "thens-cursors-import.test.mjs"), local: false, isolated: true },
	{ label: "watches schedule import", script: join(root, "tests", "watches-schedule-import.test.mjs"), local: false, isolated: true },
	{ label: "state signal", script: join(root, "tests", "state-signal.test.mjs"), local: false, isolated: true },
	{ label: "pr watch", script: join(root, "tests", "pr-watch.prop.test.mjs"), local: false, isolated: true },
	{ label: "hints", script: join(root, "tests", "hints.test.mjs"), local: false, isolated: true },
	{ label: "context inject", script: join(root, "tests", "context-inject.test.mjs"), local: false, isolated: true },
	{ label: "bot heartbeat", script: join(root, "tests", "heartbeat.test.mjs"), local: false },
	{ label: "bot home", script: join(root, "tests", "home.test.mjs"), local: false, isolated: true },
	{ label: "bot peers", script: join(root, "tests", "peers.test.mjs"), local: false },
	{ label: "bot identity", script: join(root, "tests", "identity.test.mjs"), local: false },
	{ label: "bot identity live", script: join(root, "tests", "identity-live.test.mjs"), local: true },
	{ label: "bot load live", script: join(root, "tests", "load-live.test.mjs"), local: true },
	{ label: "bot lease", script: join(root, "tests", "lease.test.mjs"), local: false, isolated: true },
	{ label: "bot migrate inbox", script: join(root, "tests", "migrate-inbox.test.mjs"), local: false, isolated: true },
	{ label: "package load", script: join(root, "tests", "load.test.mjs"), local: false, isolated: true },
	{ label: "claims", script: join(root, "tests", "claims.test.mjs"), local: false, isolated: true },
	{ label: "inbox jobs", script: join(root, "inbox", "tests", "jobs.test.mjs"), local: false },
	{ label: "inbox digest wb", script: join(root, "inbox", "tests", "digest-wb.test.mjs"), local: false },
	{ label: "inbox thens", script: join(root, "inbox", "tests", "thens.test.mjs"), local: false },
	{ label: "inbox verdict", script: join(root, "inbox", "tests", "verdict.test.mjs"), local: false },
	{ label: "inbox facts", script: join(root, "inbox", "tests", "facts.test.mjs"), local: false },
	{ label: "inbox dispatch", script: join(root, "inbox", "tests", "dispatch.test.mjs"), local: false },
	{ label: "inbox dispatch prompt", script: join(root, "inbox", "tests", "dispatch-prompt.test.mjs"), local: false },
	{ label: "inbox rules migrate", script: join(root, "inbox", "tests", "migrate.test.mjs"), local: false },
	{ label: "inbox ledger log", script: join(root, "inbox", "tests", "ledger-log.test.mjs"), local: false },
	{ label: "inbox db", script: join(root, "inbox", "tests", "db.test.mjs"), local: false },
	{ label: "inbox db diff", script: join(root, "inbox", "tests", "db-diff.test.mjs"), local: false },
	{ label: "rules block cli", script: join(root, "tests", "rules-block-cli.test.mjs"), local: false },
	{ label: "board cli", script: join(root, "tests", "board-cli.test.ts"), runtime: "bun", args: ["test", join(root, "tests", "board-cli.test.ts")], cwd: root, local: false },
	{ label: "mcp server", script: join(root, "mcp", "tests", "server.test.mjs"), local: false, runtime: "bun", isolated: true },
	{ label: "teams core send", script: join(root, "inbox", "tests", "teams-send.test.mjs"), local: false, runtime: "bun", isolated: true },
	{ label: "e2e digest syntax", script: join(root, "tests", "e2e", "digest.mjs"), args: ["--check", join(root, "tests", "e2e", "digest.mjs")], local: false },
	{ label: "boundary", script: join(root, "tests", "boundary.test.mjs"), local: false },
	{ label: "docs", script: join(root, "tests", "docs.test.mjs"), local: false },
	{ label: "callers", script: join(root, "tests", "callers.test.mjs"), local: false },
	{ label: "callers wb", script: join(root, "tests", "callers-wb.test.mjs"), local: false },
	{ label: "inbox store", script: join(root, "tests", "store.test.mjs"), local: false },
	{ label: "incident", script: join(root, "tests", "incident.test.mjs"), local: false },
	{ label: "catchup", script: join(root, "tests", "catchup.test.mjs"), local: false },
	{ label: "turn", script: join(root, "tests", "turn.test.mjs"), local: false, isolated: true },
	{ label: "board bell", script: join(root, "tests", "board-bell.test.mjs"), local: false, isolated: true },
	{ label: "board store", script: join(root, "tests", "board-store.test.mjs"), local: false },
	{ label: "board import", script: join(root, "tests", "board-import.test.mjs"), local: false, isolated: true },
	{ label: "board drain", script: join(root, "tests", "board-drain.test.mjs"), local: false },
	{ label: "board cli local", script: join(root, "tests", "board-cli-local.test.mjs"), local: false, isolated: true },
	{ label: "board wake", script: join(root, "tests", "board-wake.test.mjs"), local: false, isolated: true },
	{ label: "board wake time", script: join(root, "tests", "board-wake-time.test.mjs"), local: false, isolated: true },
	{ label: "board wake schedule", script: join(root, "tests", "board-wake-schedule.test.mjs"), local: false, isolated: true },
	{ label: "board wake cli", script: join(root, "tests", "board-wake-cli.test.mjs"), local: false, isolated: true },
	{ label: "board wake prop", script: join(root, "tests", "board-wake.prop.test.mjs"), local: false, isolated: true },
	{ label: "board concurrency", script: join(root, "tests", "board-concurrency.test.mjs"), local: false },
	{ label: "board smoke", script: join(root, "tests", "board-smoke.test.mjs"), local: true, isolated: true },
	{ label: "board auto", script: join(root, "tests", "board-auto.test.mjs"), local: false, isolated: true },
	{ label: "board auto prop", script: join(root, "tests", "board-auto.prop.test.mjs"), local: false, isolated: true },
	{ label: "board needs you prop", script: join(root, "tests", "board-needs-you.prop.test.mjs"), local: false, isolated: true },
	{ label: "board auto rows", script: join(root, "tests", "board-auto-rows.test.mjs"), local: false, isolated: true },
	{ label: "board auto agents", script: join(root, "tests", "board-auto-agents.test.mjs"), local: false, isolated: true },
	{ label: "board bind", script: join(root, "tests", "board-bind.test.mjs"), local: false, isolated: true },
	{ label: "lifecycle pr", script: join(root, "tests", "lifecycle-pr.test.mjs"), local: false, isolated: true },
	{ label: "lifecycle prop", script: join(root, "tests", "lifecycle.prop.test.mjs"), local: false, isolated: true },
	{ label: "lifecycle bind", script: join(root, "tests", "lifecycle-bind.test.mjs"), local: false, isolated: true },
	{ label: "lifecycle ask", script: join(root, "tests", "lifecycle-ask.test.mjs"), local: false, isolated: true },
	{ label: "pr absorb", script: join(root, "tests", "pr-absorb.test.mjs"), local: false, isolated: true },
	{ label: "pr absorb prop", script: join(root, "tests", "pr-absorb.prop.test.mjs"), local: false, isolated: true },
	{ label: "pr merge", script: join(root, "tests", "pr-merge.test.mjs"), local: false, isolated: true },
	{ label: "state machine", script: join(root, "tests", "state-machine.test.mjs"), local: false, isolated: true },
	{ label: "wb cli", script: join(root, "tests", "wb-cli.test.mjs"), local: false, isolated: true },
	{ label: "wb legacy", script: join(root, "tests", "wb-legacy.test.mjs"), local: false, isolated: true },
	{ label: "board auto schedule", script: join(root, "tests", "board-auto-schedule.test.mjs"), local: false, isolated: true },
	{ label: "board auto pr", script: join(root, "tests", "board-auto-pr.test.mjs"), local: false, isolated: true },
	{ label: "board auto pr shown", script: join(root, "tests", "board-auto-pr-shown.test.mjs"), local: false, isolated: true },
	{ label: "board auto sync", script: join(root, "tests", "board-auto-sync.test.mjs"), local: false, isolated: true },
	{ label: "board auto channel", script: join(root, "tests", "board-auto-channel.test.mjs"), local: false, isolated: true },
	{ label: "bridge tokens", script: join(root, "tests", "bridge-tokens.test.mjs"), local: false },
	{ label: "bridge", script: join(root, "tests", "bridge.test.mjs"), local: false, isolated: true },
	{ label: "remote board", script: join(root, "tests", "remote-board.test.mjs"), local: false, isolated: true },
	{ label: "bridge cli", script: join(root, "tests", "bridge-cli.test.mjs"), local: false, isolated: true },
	{ label: "bridge smoke", script: join(root, "tests", "bridge-smoke.test.mjs"), local: false, isolated: true },
	{ label: "daemon", script: join(root, "tests", "daemon.test.mjs"), local: false, isolated: true },
	{ label: "daemon wake", script: join(root, "tests", "daemon-wake.test.mjs"), local: false, isolated: true },
	{ label: "board wake e2e", script: join(root, "tests", "board-wake-e2e.test.mjs"), local: false, isolated: true },
	{ label: "daemon control", script: join(root, "tests", "daemon-control.test.mjs"), local: false, isolated: true },
	{ label: "daemon install", script: join(root, "tests", "daemon-install.test.mjs"), local: false },
	{ label: "daemon push", script: join(root, "tests", "daemon-push.test.mjs"), local: false, isolated: true },
	{ label: "daemon delivery prop", script: join(root, "tests", "daemon-delivery.prop.test.mjs"), local: false, isolated: true },
];

export function runGroup({ script, isolated, runtime = process.versions.bun ? "node" : process.execPath, args, cwd }) {
	const argv = args ?? [script];
	const [cmd, cmdArgs] = isolated ? ["unshare", ["-rn", runtime, ...argv]] : [runtime, argv];
	// Tests isolate the bot inbox through WAYNE_INBOX_DIR; an inherited WAYNE_BOT_INBOX (a job child) would win over it.
	const { WAYNE_BOT_INBOX: _, ...env } = process.env;
	// Without an explicit bots root a test would open the live ~/.wayne/bots, and without a peers dir a bound home
	// session would overwrite the live /tmp/wayne-bot-peers/<slug>.json: each group gets its own unless the test sets one.
	const ownRoot = env.WAYNE_BOTS_DIR ? undefined : mkdtempSync(join(tmpdir(), "wayne-bot-group-"));
	if (ownRoot) env.WAYNE_BOTS_DIR = ownRoot;
	const ownPeers = env.WAYNE_BOT_PEERS_DIR ? undefined : mkdtempSync(join(tmpdir(), "wayne-bot-group-peers-"));
	if (ownPeers) env.WAYNE_BOT_PEERS_DIR = ownPeers;
	try {
		const r = spawnSync(cmd, cmdArgs, { encoding: "utf8", cwd: cwd ?? dirname(dirname(script)), env });
		if (r.error) throw r.error;
		return r;
	} finally {
		if (ownRoot) rmSync(ownRoot, { recursive: true, force: true });
		if (ownPeers) rmSync(ownPeers, { recursive: true, force: true });
	}
}
