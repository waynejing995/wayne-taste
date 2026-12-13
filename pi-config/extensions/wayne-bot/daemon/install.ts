import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const UNIT = "wayne-botd.service";
const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export interface InstallOptions {
	now: boolean;
	configHome?: string;
	systemctl?: string;
	nodeDir?: string;
	pluginDir?: string;
}

/** Runs `<ctl> --user <args>`; the caller decides what a nonzero status means. */
function ctl(bin: string, args: string[]): { status: number; stderr: string } {
	const r = spawnSync(bin, ["--user", ...args], { encoding: "utf8" });
	if (r.error) throw r.error;
	return { status: r.status ?? 1, stderr: r.stderr };
}

function ctlOk(bin: string, args: string[]): void {
	const r = ctl(bin, args);
	if (r.status !== 0) throw new Error(`${bin} --user ${args.join(" ")} failed (${r.status}): ${r.stderr.trim()}`);
}

/** Idempotently links the packaged unit, writes its PATH drop-in, and reloads or starts it as asked. Returns the printed lines. */
export function install(o: InstallOptions): string[] {
	const configHome = o.configHome ?? process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config");
	const unitDir = path.join(configHome, "systemd", "user");
	const unitPath = path.join(unitDir, UNIT);
	const target = path.join(o.pluginDir ?? PKG_DIR, "deploy", UNIT);
	const nodeDir = o.nodeDir ?? path.dirname(process.execPath);
	const bin = o.systemctl ?? "systemctl";
	const dropInDir = `${unitPath}.d`;
	const dropInPath = path.join(dropInDir, "path.conf");
	const dropIn = `[Service]\nEnvironment=PATH=${nodeDir}:%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin\n`;

	fs.mkdirSync(unitDir, { recursive: true });
	const lines: string[] = [];
	let changed = false;

	if (readLink(unitPath) === target) {
		lines.push(`unchanged ${unitPath}`);
	} else {
		fs.rmSync(unitPath, { force: true });
		fs.symlinkSync(target, unitPath);
		lines.push(`linked ${unitPath} -> ${target}`);
		changed = true;
	}

	fs.mkdirSync(dropInDir, { recursive: true });
	const current = fs.existsSync(dropInPath) ? fs.readFileSync(dropInPath, "utf8") : undefined;
	if (current === dropIn) {
		lines.push(`unchanged ${dropInPath}`);
	} else {
		fs.writeFileSync(dropInPath, dropIn);
		lines.push(`wrote ${dropInPath}`);
		changed = true;
	}

	if (changed) {
		ctlOk(bin, ["daemon-reload"]);
		lines.push("reloaded systemd user units");
	}

	const active = ctl(bin, ["is-active", "--quiet", "wayne-botd"]).status === 0;
	if (o.now) {
		if (changed && active) {
			ctlOk(bin, ["restart", "wayne-botd"]);
			lines.push("restarted wayne-botd");
		} else {
			ctlOk(bin, ["enable", "--now", "wayne-botd"]);
			lines.push("enabled and started wayne-botd");
		}
	} else {
		lines.push(changed && active ? "next: systemctl --user restart wayne-botd" : "next: systemctl --user enable --now wayne-botd");
	}
	return lines;
}

function readLink(p: string): string | undefined {
	try {
		return fs.readlinkSync(p);
	} catch {
		return undefined;
	}
}
