/**
 * Per-host token hashes on the coordinator. The raw token is never stored; each host has one
 * sha256 file under `<botsRoot>/bridge/tokens`, scanned on every lookup so a revoke takes effect
 * on the next request.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { botsRoot } from "../bots/registry.ts";

/** SSH host name the tunnel uses. */
export const HOST_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const HEX64 = /^[0-9a-f]{64}$/;

export class TokenStoreError extends Error {}

export function tokenDir(root?: string): string {
	return path.join(root ?? botsRoot(), "bridge", "tokens");
}

/** 32 random bytes, base64url. The only function that returns a raw token. */
export function newToken(): string {
	return randomBytes(32).toString("base64url");
}

/** mkdir 0700 (tighten if looser), write 0600 via a pid temp file, rename into place. Returns the path. */
export function storeTokenHash(host: string, token: string, root?: string): string {
	if (!HOST_NAME.test(host)) throw new TokenStoreError(`host must match ${HOST_NAME}`);
	const dir = tokenDir(root);
	fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
	if ((fs.statSync(dir).mode & 0o077) !== 0) fs.chmodSync(dir, 0o700);
	const dest = path.join(dir, `${host}.sha256`);
	const tmp = path.join(dir, `${host}.sha256.tmp.${process.pid}`);
	fs.writeFileSync(tmp, `${createHash("sha256").update(token).digest("hex")}\n`, { mode: 0o600 });
	fs.renameSync(tmp, dest);
	return dest;
}

/** Remove the host's hash. False when none existed. */
export function revokeToken(host: string, root?: string): boolean {
	if (!HOST_NAME.test(host)) throw new TokenStoreError(`host must match ${HOST_NAME}`);
	const file = path.join(tokenDir(root), `${host}.sha256`);
	try {
		fs.unlinkSync(file);
		return true;
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return false;
		throw e;
	}
}

interface HashFile {
	host: string;
	mode: number;
	digest: Buffer | undefined;
}

function readHashFile(dir: string, name: string): HashFile | undefined {
	if (!name.endsWith(".sha256")) return undefined;
	const host = name.slice(0, -".sha256".length);
	if (!HOST_NAME.test(host)) return undefined;
	const st = fs.statSync(path.join(dir, name));
	if (!st.isFile()) return undefined;
	const text = fs.readFileSync(path.join(dir, name), "utf8");
	const hex = text.endsWith("\n") ? text.slice(0, -1) : text;
	return { host, mode: st.mode & 0o777, digest: HEX64.test(hex) ? Buffer.from(hex, "hex") : undefined };
}

/** Valid hosts, plus files whose mode has group or other bits. A missing dir is empty. */
export function scanTokens(root?: string): { hosts: string[]; loose: Array<{ host: string; mode: number }> } {
	const dir = tokenDir(root);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return { hosts: [], loose: [] };
		throw e;
	}
	const hosts: string[] = [];
	const loose: Array<{ host: string; mode: number }> = [];
	for (const name of names) {
		const file = readHashFile(dir, name);
		if (!file || !file.digest) continue;
		if ((file.mode & 0o077) !== 0) loose.push({ host: file.host, mode: file.mode });
		else hosts.push(file.host);
	}
	return { hosts, loose };
}

/**
 * Hash the presented token once and compare it with every valid file. Loose files are warned
 * and skipped. No early exit, so a match does not reveal which file compared equal.
 */
export function hostForToken(presented: string, root?: string, warn?: (line: string) => void): string | undefined {
	const dir = tokenDir(root);
	let names: string[];
	try {
		names = fs.readdirSync(dir);
	} catch (e) {
		if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw e;
	}
	const presentedDigest = createHash("sha256").update(presented).digest();
	let matched: string | undefined;
	for (const name of names) {
		const file = readHashFile(dir, name);
		if (!file) continue;
		if ((file.mode & 0o077) !== 0) {
			warn?.(`token file ${file.host}.sha256 has mode ${file.mode.toString(8)}; ignored`);
			continue;
		}
		if (!file.digest) continue;
		const equal = timingSafeEqual(presentedDigest, file.digest);
		if (equal) matched = file.host;
	}
	return matched;
}
