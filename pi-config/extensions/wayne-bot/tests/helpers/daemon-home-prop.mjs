/**
 * Prop-test home: one bot's HomeBinding in a child process, driven over stdin lines and reporting
 * events on stdout lines (tests/daemon-delivery.prop.test.mjs). Spawned fresh per run with
 * WAYNE_BOTS_DIR, WAYNE_BOT_PEERS_DIR, and argv[2] (bot home cwd) set to that run's root.
 *
 * Commands (one JSON object per line):
 *   {cmd:"bind"}                      bind this process's home to its bot cwd
 *   {cmd:"unbind"}                    release the binding
 *   {cmd:"flags", idle?, compacting?} set the idle and compacting flags
 *   {cmd:"agentEnd"}                  run onAgentEnd for the bound home (skipped when unbound)
 * Events:
 *   {event:"binding"}   a fresh binding is starting, sent before any flush it triggers
 *   {event:"bound", res} syncHome's result (res.bound.slug when bound, res.owner when held elsewhere)
 *   {event:"unbound"} | {event:"flags"} | {event:"agentEnd", skipped?}
 *   {event:"msg", customType, content, details}   one message the binding sent
 *   {event:"error", message}
 */
import { configureHome, homeBot, onAgentEnd, releaseHome, setCompacting, syncHome } from "../../bots/home.ts";
import { settleBoardAuto } from "../../bots/board-auto-child.ts";

const cwd = process.argv[2];
if (!cwd) process.exit(2);

const state = { idle: true };

const ctx = {
	agent: { kind: "main" },
	hasUI: true,
	cwd,
	isIdle: () => state.idle,
	sessionManager: {
		getCwd: () => cwd,
		getSessionId: () => "harness",
		getBranch: () => [],
	},
	ui: {
		notify: () => {},
		setStatus: () => {},
		theme: { fg: (_color, text) => text },
	},
};

const emit = (ev) => process.stdout.write(`${JSON.stringify(ev)}\n`);

configureHome({
	send: (m) => emit({ event: "msg", customType: m.customType, content: m.content, details: m.details }),
	status: () => {},
});

const commands = {
	async bind() {
		// A fresh binding flushes inside syncHome, so its messages must land under the new generation.
		if (!homeBot()) emit({ event: "binding" });
		const res = await syncHome(ctx);
		emit({ event: "bound", res: res.bound ? { bound: { slug: res.bound.slug } } : { owner: res.owner, none: res.none === true || undefined } });
	},
	unbind() {
		releaseHome();
		state.idle = true;
		emit({ event: "unbound" });
	},
	flags(cmd) {
		if (cmd.idle !== undefined) state.idle = cmd.idle;
		if (cmd.compacting !== undefined) setCompacting(cmd.compacting);
		emit({ event: "flags" });
	},
	agentEnd() {
		if (!homeBot()) {
			emit({ event: "agentEnd", skipped: true });
			return;
		}
		onAgentEnd({}, ctx);
		emit({ event: "agentEnd" });
	},
};

let chain = Promise.resolve();
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	buf += chunk;
	for (;;) {
		const nl = buf.indexOf("\n");
		if (nl === -1) break;
		const line = buf.slice(0, nl).trim();
		buf = buf.slice(nl + 1);
		if (!line) continue;
		const cmd = JSON.parse(line);
		const run = commands[cmd.cmd] ?? (async () => emit({ event: "error", message: `unknown command ${cmd.cmd}` }));
		chain = chain.then(() => run(cmd)).catch((e) => emit({ event: "error", message: e instanceof Error ? (e.stack ?? e.message) : String(e) }));
	}
});

const keepAlive = setInterval(() => {}, 60_000);
const shutdown = async () => {
	clearInterval(keepAlive);
	try {
		releaseHome();
	} catch {}
	await settleBoardAuto();
	process.exit(0);
};
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
