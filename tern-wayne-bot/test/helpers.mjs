import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export const REPO_ROOT = path.resolve(import.meta.dirname, "..");
export const NODE_BIN = process.execPath;
const SIBLING_BOARD_BIN = path.resolve(REPO_ROOT, "..", "pi-config/extensions/wayne-bot/bin/board");
export const BOARD_BIN =
	process.env.WAYNE_BOARD_BIN ??
	(process.env.WAYNE_SKILLS_DIR
		? path.join(process.env.WAYNE_SKILLS_DIR, "pi-config/extensions/wayne-bot/bin/board")
		: fs.existsSync(SIBLING_BOARD_BIN)
			? SIBLING_BOARD_BIN
			: path.join(os.homedir(), "wayne-skills/pi-config/extensions/wayne-bot/bin/board"));
export const TWB_MJS = path.join(REPO_ROOT, "lib", "twb.mjs");
export const SEED_SH = path.join(REPO_ROOT, "scripts", "seed.sh");

export function makeSandbox(prefix = "twb-test-") {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	const botsDir = path.join(root, "bots");
	const peersDir = path.join(root, "peers");
	const nodeDir = path.dirname(NODE_BIN);
	const env = {
		...process.env,
		WAYNE_BOTS_DIR: botsDir,
		WAYNE_BOT_PEERS_DIR: peersDir,
		PATH: `${nodeDir}:${process.env.PATH ?? ""}`,
	};

	function cleanup() {
		const pidFile = path.join(root, "sleep.pid");
		if (fs.existsSync(pidFile)) {
			const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
			if (Number.isInteger(pid) && pid > 0) {
				try {
					process.kill(pid, "SIGTERM");
				} catch {
					// already exited
				}
			}
		}
		fs.rmSync(root, { recursive: true, force: true });
	}

	return { root, botsDir, peersDir, env, cleanup };
}

export function runBoard(env, args) {
	return execFileSync(BOARD_BIN, args, { env, encoding: "utf8" });
}

export function runSeed(args, env) {
	return execFileSync(SEED_SH, args, { env, encoding: "utf8" });
}

export function runTwbSnapshot(env) {
	const stdout = execFileSync(NODE_BIN, ["--no-warnings", TWB_MJS, "snapshot"], {
		env,
		encoding: "utf8",
	});
	return JSON.parse(stdout.trim());
}

function dashOrSplit(raw) {
	return raw === undefined || raw === "-" ? [] : raw.split(", ");
}

export function parseBoardShow(output) {
	const lines = output.replace(/\n$/, "").split("\n");
	const headMatch = /^#(\d+) (.*)$/.exec(lines[0] ?? "");
	if (!headMatch) throw new Error(`Invalid board show header: ${lines[0]}`);
	const id = Number(headMatch[1]);
	const title = headMatch[2];

	const fields = {};
	let i = 1;
	while (i < lines.length && !lines[i].startsWith("created ")) {
		const kv = /^([A-Za-z][\w-]*): (.*)$/.exec(lines[i]);
		if (!kv) throw new Error(`Invalid field line: ${lines[i]}`);
		fields[kv[1]] = kv[2];
		i++;
	}

	const status = fields.status ?? "";
	const owner = fields.owner === undefined || fields.owner === "-" ? null : fields.owner;
	const watchers = dashOrSplit(fields.watchers);
	const links = dashOrSplit(fields.links);
	const summary = fields.summary === undefined || fields.summary === "-" ? "" : fields.summary;
	const extra = {};
	for (const [key, value] of Object.entries(fields)) {
		if (key === "status" || key === "owner" || key === "watchers" || key === "links" || key === "summary") continue;
		extra[key] = value;
	}

	const createdMatch = /^created (\S+) by (.+)$/.exec(lines[i] ?? "");
	if (!createdMatch) throw new Error(`Invalid created line: ${lines[i]}`);
	const createdAt = createdMatch[1];
	const createdBy = createdMatch[2];
	i++;

	const updatedMatch = /^updated (\S+)$/.exec(lines[i] ?? "");
	if (!updatedMatch) throw new Error(`Invalid updated line: ${lines[i]}`);
	const updatedAt = updatedMatch[1];
	i++;

	const comments = [];
	const pending = [];
	if (lines[i] === "comments:") {
		i++;
		while (i < lines.length && lines[i] !== "pending wakes:" && lines[i] !== "pending wakes: none") {
			const cMatch = /^#(\d+) (\S+) (\S+): (.*)$/.exec(lines[i]);
			if (cMatch) {
				comments.push({
					id: Number(cMatch[1]),
					author: cMatch[2],
					createdAt: cMatch[3],
					body: cMatch[4],
				});
			} else if (comments.length > 0) {
				comments[comments.length - 1].body += `\n${lines[i]}`;
			}
			i++;
		}
	} else if (lines[i] === "comments: none") {
		i++;
	}

	if (lines[i] === "pending wakes:") {
		i++;
		while (i < lines.length) {
			const wMatch = /^(\S+) \(event (\d+)\)$/.exec(lines[i]);
			if (wMatch) {
				pending.push({ bot: wMatch[1], eventId: Number(wMatch[2]) });
			}
			i++;
		}
	}

	return {
		id,
		title,
		status,
		owner,
		watchers,
		links,
		summary,
		...extra,
		createdAt,
		createdBy,
		updatedAt,
		comments,
		pending,
	};
}
