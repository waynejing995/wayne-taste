import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as readline from "node:readline";
import { buildSnapshot } from "./snapshot.mjs";

const DEBOUNCE_MS = 200;
const INTERVAL_MS = 15_000;

function resolveDirs() {
	return {
		botsDir: process.env.WAYNE_BOTS_DIR ?? path.join(os.homedir(), ".wayne", "bots"),
		peersDir: process.env.WAYNE_BOT_PEERS_DIR ?? "/tmp/wayne-bot-peers",
	};
}

function statFingerprint(filePath) {
	try {
		const st = fs.statSync(filePath);
		return `1:${st.size}:${st.mtimeMs}`;
	} catch {
		return "0";
	}
}

function readDbFingerprint(botsDir) {
	return `${statFingerprint(path.join(botsDir, "wayne-bot.sqlite"))}|${statFingerprint(path.join(botsDir, "wayne-bot.sqlite-wal"))}`;
}

function canonical(snap) {
	return JSON.stringify({ ...snap, at: "" });
}

function runSnapshot() {
	const snap = buildSnapshot(resolveDirs());
	process.stdout.write(`${JSON.stringify(snap)}\n`);
}

function runWatch() {
	const dirs = resolveDirs();
	let botsWatcher = null;
	let peersWatcher = null;
	let debounceTimer = null;
	let intervalTimer = null;
	let closed = false;
	let lastCanonical = "";
	let lastDbFingerprint = "";

	function emit(force) {
		if (closed) return;
		lastDbFingerprint = readDbFingerprint(dirs.botsDir);
		const snap = buildSnapshot(dirs);
		const canon = canonical(snap);
		if (force || canon !== lastCanonical) {
			lastCanonical = canon;
			process.stdout.write(`${JSON.stringify(snap)}\n`);
		}
	}

	function scheduleRebuild() {
		if (closed) return;
		clearTimeout(debounceTimer);
		debounceTimer = setTimeout(() => {
			debounceTimer = null;
			emit(false);
		}, DEBOUNCE_MS);
	}

	function onBotsDirEvent(_eventType, filename) {
		if (filename === "wayne-bot.sqlite-shm") return;
		if (filename === "wayne-bot.sqlite" || filename === "wayne-bot.sqlite-wal") {
			if (readDbFingerprint(dirs.botsDir) === lastDbFingerprint) return;
		}
		scheduleRebuild();
	}

	function attachWatchers() {
		if (closed) return;
		if (!botsWatcher && fs.existsSync(dirs.botsDir)) {
			try {
				const w = fs.watch(dirs.botsDir, onBotsDirEvent);
				w.on("error", () => {
					try {
						w.close();
					} catch {
						// ignore
					}
					if (botsWatcher === w) botsWatcher = null;
				});
				botsWatcher = w;
			} catch {
				botsWatcher = null;
			}
		}
		if (!peersWatcher && fs.existsSync(dirs.peersDir)) {
			try {
				const w = fs.watch(dirs.peersDir, () => scheduleRebuild());
				w.on("error", () => {
					try {
						w.close();
					} catch {
						// ignore
					}
					if (peersWatcher === w) peersWatcher = null;
				});
				peersWatcher = w;
			} catch {
				peersWatcher = null;
			}
		}
	}

	function shutdown() {
		if (closed) return;
		closed = true;
		if (debounceTimer) {
			clearTimeout(debounceTimer);
			debounceTimer = null;
		}
		if (intervalTimer) {
			clearInterval(intervalTimer);
			intervalTimer = null;
		}
		if (botsWatcher) {
			try {
				botsWatcher.close();
			} catch {
				// ignore
			}
			botsWatcher = null;
		}
		if (peersWatcher) {
			try {
				peersWatcher.close();
			} catch {
				// ignore
			}
			peersWatcher = null;
		}
		rl.close();
	}

	const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
	rl.on("line", (line) => {
		if (line.trim() === "refresh") {
			emit(true);
		}
	});
	rl.on("close", shutdown);
	process.stdin.on("end", shutdown);

	emit(true);
	attachWatchers();
	intervalTimer = setInterval(() => {
		attachWatchers();
		emit(false);
	}, INTERVAL_MS);
}

const mode = process.argv[2];
if (mode === "snapshot") {
	runSnapshot();
} else if (mode === "watch") {
	runWatch();
} else {
	process.stderr.write("Usage: node lib/twb.mjs <snapshot|watch>\n");
	process.exitCode = 1;
}
