import { releaseHome, configureHome, syncHome } from "../../bots/home.ts";
import { settleBoardAuto } from "../../bots/board-auto-child.ts";

const cwd = process.argv[2];
if (!cwd) process.exit(2);

const ctx = {
	agent: { kind: "main" },
	hasUI: true,
	cwd,
	isIdle: () => true,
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

configureHome({
	send: (m) => {
		process.stdout.write(`${JSON.stringify({ customType: m.customType, content: m.content, details: m.details })}\n`);
	},
	status: () => {},
});

const res = await syncHome(ctx);
process.stdout.write(`${JSON.stringify({ event: "bound", res })}\n`);

const keepAlive = setInterval(() => {}, 60_000);
const shutdown = async () => {
	clearInterval(keepAlive);
	releaseHome();
	await settleBoardAuto();
	process.exit(0);
};
process.once("SIGTERM", () => void shutdown());
process.once("SIGINT", () => void shutdown());
