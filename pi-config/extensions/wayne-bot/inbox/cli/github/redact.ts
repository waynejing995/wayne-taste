/**
 * Redact tokens, JWTs, and secret key-value pairs before untrusted gh output or titles reach the inbox.
 *
 * Ported from orca-web-connector/src/redact.ts.
 */
const MASK = "«redacted»";

// Order matters: full JWTs before bare eyJ runs, authorization before generic key/value.
const TOKEN_PATTERNS: RegExp[] = [
	/gh[pousr]_[A-Za-z0-9]{20,}/g,
	/github_pat_[A-Za-z0-9_]{20,}/g,
	/eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
	/eyJ[A-Za-z0-9_-]{17,}/g,
	/0\.A[A-Za-z0-9_.-]{40,}/g,
];

const AUTH_KV = /(?<![A-Za-z0-9_])("?)(authorization)("?)(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|(?:[A-Za-z]+\s+)?[^\s"',&;}]+)/gi;
const SECRET_KV = /(?<![A-Za-z0-9_])("?)(access_token|refresh_token|id_token|client_secret|secret|password|token)("?)(\s*[:=]\s*)("(?:[^"\\]|\\.)*"|[^\s"',&;}]+)/gi;
const BEARER = /\bBearer\s+[^\s"',&;}]+/g;

function maskKeyValue(_m: string, q1: string, key: string, q2: string, sep: string, value: string): string {
	return q1 + key + q2 + sep + (value[0] === '"' ? `"${MASK}"` : MASK);
}

/** Mask token-shaped substrings and credential pairs in `text`. */
export function redact(text: string): string {
	let out = text;
	for (const re of TOKEN_PATTERNS) out = out.replace(re, MASK);
	out = out.replace(AUTH_KV, maskKeyValue);
	out = out.replace(SECRET_KV, maskKeyValue);
	return out.replace(BEARER, `Bearer ${MASK}`);
}
