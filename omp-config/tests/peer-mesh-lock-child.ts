import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

const zPart = Object.freeze({
	optional: () => zPart,
	describe: () => zPart,
});

const statuses: Array<string | undefined> = [];
const ctx = {
	hasUI: true,
	mode: "tui",
	agent: { kind: "main" },
	cwd: "/tmp/work",
	ui: {
		notify() {},
		setStatus(_key: string, text: string | undefined) { statuses.push(text); },
	},
	sessionManager: { getSessionId: () => "lock-child" },
	setInterval(fn: () => unknown, ms: number) { return setInterval(fn, ms); },
	setTimeout(fn: () => unknown, ms: number) { return setTimeout(fn, ms); },
	clearTimer(timer: unknown) { clearTimeout(timer as ReturnType<typeof setTimeout>); },
};

const pi = {
	zod: {
		object: () => zPart,
		string: () => zPart,
		number: () => zPart,
		enum: () => zPart,
	},
	on(name: string, handler: (event: unknown, root: typeof ctx) => unknown) {
		if (name === "session_start") void Promise.resolve(handler({}, ctx));
	},
	registerTool() {},
	registerCommand() {},
	getActiveTools: () => ["peer_list", "peer_send", "peer_history"],
	setActiveTools() {},
	sendUserMessage() {},
};

const factory = (await import(new URL("../extensions/peer-mesh.ts", import.meta.url).href)).default as (input: ExtensionAPI) => void;
factory(pi as unknown as ExtensionAPI);

const deadline = Date.now() + 3000;
while (Date.now() < deadline && statuses.length === 0) await Bun.sleep(5);
const connected = statuses.some((text) => text?.startsWith("mesh ↻") || text?.startsWith("mesh ●"));
const last = [...statuses].reverse().find((text) => text !== undefined) ?? "";
console.log(connected ? "LOCKED" : `BUSY ${last}`);
await Bun.sleep(Number(process.env.HOLD_MS ?? "0"));
process.exit(0);
