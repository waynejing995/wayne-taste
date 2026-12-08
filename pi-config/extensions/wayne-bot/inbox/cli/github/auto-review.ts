/**
 * TRACE multi-source auto-review grammar and latest-review selection.
 *
 * AUTO is the phrase that marks a multi-source auto-review (a review or PR comment body). SUPERSEDES
 * marks a correction that replaces an earlier auto-review even when it omits AUTO (e.g.
 * "**Correction: this comment replaces my earlier summary (issuecomment-7483758522).** ... 1 CRITICAL",
 * "Correction: **1 CRITICAL**", "This replaces my earlier summary (issuecomment-...)"). Callers count
 * a correction only where an earlier auto-review exists, so stray phrasing on an unreviewed PR cannot
 * invent one.
 *
 * verdict: clean when the body says "no critical" (outside quoted spans, up to two words between),
 * has an explicitly empty `### CRITICAL` section (`None` / `None.`), or its only CRITICAL mentions
 * are resolved previous-round clauses (`previous|prior|earlier|last round` + `resolved|fixed|addressed`),
 * AND has no:
 * - CRITICAL heading or item (after markup, at most two words not in no/not/as/earlier/prior/previous,
 *   then CRITICAL, excluding "CRITICAL candidate(s)" and "... CRITICAL, downgraded" and resolved
 *   previous-round clauses),
 * - counted CRITICAL findings (`\b[1-9]\d*\s+(?:new\s+)?CRITICALs?\b` outside resolved previous-round clauses),
 * - persisting findings outside `### CRITICAL candidates downgraded` and `### INFORMATIONAL` sections
 *   (split at line ends, `. `, `; `, and `, but`, whose subject is not `no ...`).
 * else critical.
 *
 * commit: the reviewed sha, first of `Reviewed commit: sha`, `@ sha`, `head sha`, the end of a
 * `base..sha`, `ref...sha`, `ref…sha` (U+2026), or `merge-base(...)...sha` range, `of|at sha` anywhere
 * in the window, or `on sha` on the phrase's own line (a body-table `on sha` does not count), each
 * sha full or short, backticked or not. Searched in the leading 400 chars before the marker and 600
 * chars from the marker on, or in the whole body when there is no marker (a correction); cut to 9 chars.
 */

export const AUTO = "Multi-source auto-review";

export interface AutoReview {
	verdict: "clean" | "critical";
	commit?: string;
}

export interface ReviewItem {
	at: string;
	body: string;
	oid: string;
	author: string;
}

const SUPERSEDES =
	/\bcorrection\b[^.!?\n]{0,120}(?:issuecomment-[0-9]+|(?:replac(?:e|es|ed|ing)|supersed(?:e|es|ed|ing)|re-?rul(?:e|es|ed|ing))\b[^.!?\n]{0,80}\b(?:summary|review|verdict|ruling|finding))|(?:replaces|supersedes)\b[^.!?\n]{0,80}\b(?:summary|verdict|ruling)\b[^.!?\n]{0,80}issuecomment-[0-9]+|\bcorrection\b[^.!?\n]{0,200}\bcritical\b/i;

const QUOTED_SPAN = /"[^"\n]*"|\u201c[^\u201d\n]*\u201d/g;
const SAYS_NONE = /\bno\s+(?:\w+\s+){0,2}critical\b/i;

// Node 22 does not support inline regex modifiers like (?i:...), so (?![\s\S]) replaces \z (absolute end
// of input) and case-insensitive prefix exclusions are spelled explicitly.
const EMPTY_CRITICAL_SECTION =
	/^[ \t]{0,3}###\s+CRITICAL[ \t]*\r?\n[ \t\r\n]*None\.?[ \t\r\n]*(?=^[ \t]{0,3}#{1,3}[ \t]+|(?![\s\S]))/gim;

const NONCRITICAL_SECTION =
	/^[ \t]{0,3}###[ \t]+(?:CRITICAL[ \t]+candidates?[ \t]+downgraded|INFORMATIONAL)\b[^\n]*\n[\s\S]*?(?=^[ \t]{0,3}#{1,3}[ \t]+|(?![\s\S]))/gim;

const HAS_HEADING =
	/(?:^|\n)[#*>\s-]*(?:(?!(?:[nN][oO]|[nN][oO][tT]|[aA][sS]|[eE][aA][rR][lL][iI][eE][rR]|[pP][rR][iI][oO][rR]|[pP][rR][eE][vV][iI][oO][uU][sS])\b)\w+\s+){0,2}CRITICALs?\b(?! candidates?|,? downgraded)/;

// A count followed by "candidate(s)" or ", downgraded" lists non-critical items (same exclusion as
// HAS_HEADING), and "round(s)[- ]<N> CRITICAL" names a round number, not a count.
const COUNTED_CRITICAL =
	/(?<!\brounds?[\s-]*)\b[1-9]\d*\s+(?:new\s+)?CRITICALs?\b(?! candidates?|,? downgraded)/;

const CLAUSE_SPLIT = /\n|[.;]\s+|,?\s+but\s+/i;
const CLAUSE_SPLIT_CAPTURE = /(\n|[.;]\s+|,?\s+but\s+)/i;
const STARTS_WITH_NO = /^[#*>\s-]*no\b/i;
const PERSIST_PHRASE =
	/\b(?:still|remains?)\s+(?:\w+\s+)?(?:open|present|unresolved|unaddressed|unchanged)\b|\bremaining\s+critical/i;
const IS_ARE_OPEN = /\b(?:is|are)\s+(?:\w+\s+)?(?:open|present|unresolved|unaddressed|unchanged)\b/i;

const RESOLVED_PREVIOUS_CRITICAL = /\bCRITICALs?\b/;
const PREVIOUS_ROUND = /\b(?:previous|prior|earlier|last\s+round|rounds?[\s-]*[0-9]+)\b/i;
const RESOLVED_VERB = /\b(?:resolved|fixed|addressed)\b/i;
// Negated resolution: "not/never [yet|fully|completely|entirely] [been] [adverb] resolved/fixed/addressed"
// (adverb before or after the auxiliary) and a partial resolution ("partially|partly resolved")
// both mean the finding is NOT resolved, so its clause must not be stripped.
const NEGATED_RESOLVED =
	/\b(?:(?:not|never)\s+(?:(?:yet|fully|completely|entirely)\s+)?(?:been\s+)?(?:(?:yet|fully|completely|entirely)\s+)?(?:resolved|fixed|addressed)|(?:partially|partly)\s+(?:resolved|fixed|addressed))\b/i;

const COMMIT_PATTERNS: readonly RegExp[] = [
	/\breviewed\s+commit:?\s*`?([0-9a-f]{7,40})\b/i,
	/@\s*`?([0-9a-f]{7,40})\b/,
	/\bhead\s+`?([0-9a-f]{7,40})\b/i,
	/(?:[0-9a-f]{7,40}|\)|[A-Za-z][\w./-]*)(?:\.{2,3}|\u2026)`?([0-9a-f]{7,40})\b/,
	/\b(?:of|at)\s+`?([0-9a-f]{7,40})\b/,
	new RegExp(`${AUTO.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[^\\n]*\\bon\\s+\`?([0-9a-f]{7,40})\\b`),
];

function stripResolvedPreviousClauses(text: string): { stripped: string; hadResolved: boolean } {
	const parts = text.split(CLAUSE_SPLIT_CAPTURE);
	let hadResolved = false;
	for (let i = 0; i < parts.length; i += 2) {
		const clause = parts[i];
		if (
			RESOLVED_PREVIOUS_CRITICAL.test(clause) &&
			PREVIOUS_ROUND.test(clause) &&
			RESOLVED_VERB.test(clause) &&
			!NEGATED_RESOLVED.test(clause)
		) {
			parts[i] = "";
			hadResolved = true;
		}
	}
	return { stripped: parts.join(""), hadResolved };
}

function hasPersistingFindings(body: string): boolean {
	const clauses = body.replace(NONCRITICAL_SECTION, "").split(CLAUSE_SPLIT);
	return clauses.some(
		(clause) =>
			!STARTS_WITH_NO.test(clause) &&
			(PERSIST_PHRASE.test(clause) || (/critical/i.test(clause) && IS_ARE_OPEN.test(clause))),
	);
}

function extractCommit(body: string): string | undefined {
	const idx = body.indexOf(AUTO);
	const window = idx < 0 ? body : body.slice(Math.max(0, idx - 400), idx) + body.slice(idx, idx + AUTO.length + 600);
	for (const re of COMMIT_PATTERNS) {
		const m = re.exec(window);
		if (m) return m[1].slice(0, 9);
	}
	return undefined;
}

export function isAutoReview(body: string): boolean {
	return body.includes(AUTO);
}

export function isCorrection(body: string): boolean {
	return SUPERSEDES.test(body);
}

export function parseAutoReview(body: string): AutoReview {
	const bodyNoEmpty = body.replace(EMPTY_CRITICAL_SECTION, "");
	const hadEmptyCritical = body !== bodyNoEmpty;
	const saysNone = SAYS_NONE.test(body.replace(QUOTED_SPAN, " "));

	const { stripped: bodyNoResolved } = stripResolvedPreviousClauses(bodyNoEmpty);
	const noncriticalStripped = bodyNoEmpty.replace(NONCRITICAL_SECTION, "");
	const { stripped: remainingAfterResolved, hadResolved: hadResolvedNonCrit } =
		stripResolvedPreviousClauses(noncriticalStripped);

	const hasHeading = HAS_HEADING.test(bodyNoResolved);
	const hasCountedCritical = COUNTED_CRITICAL.test(bodyNoResolved);
	const persists = hasPersistingFindings(body);
	const onlyResolvedPrevious = hadResolvedNonCrit && !RESOLVED_PREVIOUS_CRITICAL.test(remainingAfterResolved);

	const verdict: "clean" | "critical" =
		(saysNone || hadEmptyCritical || onlyResolvedPrevious) && !hasHeading && !hasCountedCritical && !persists
			? "clean"
			: "critical";

	const commit = extractCommit(body);
	return commit !== undefined ? { verdict, commit } : { verdict };
}

function toReviewItem(raw: unknown, kind: "review" | "comment"): ReviewItem | null {
	if (!raw || typeof raw !== "object") return null;
	const rec = raw as Record<string, unknown>;
	const atKey = kind === "review" ? "submittedAt" : "createdAt";
	const at = typeof rec[atKey] === "string" ? rec[atKey] : "";
	const body = typeof rec.body === "string" ? rec.body : "";
	const commitObj = kind === "review" && rec.commit && typeof rec.commit === "object"
		? (rec.commit as Record<string, unknown>)
		: undefined;
	const oid = commitObj && typeof commitObj.oid === "string" ? commitObj.oid : "";
	const authorObj = rec.author && typeof rec.author === "object" ? (rec.author as Record<string, unknown>) : undefined;
	const author = authorObj && typeof authorObj.login === "string" ? authorObj.login : "";
	return { at, body, oid, author };
}

export function latestAutoReview(pr: { reviews?: unknown[]; comments?: unknown[] }): (ReviewItem & AutoReview) | null {
	const items: ReviewItem[] = [];
	if (Array.isArray(pr?.reviews)) {
		for (const r of pr.reviews) {
			const item = toReviewItem(r, "review");
			if (item) items.push(item);
		}
	}
	if (Array.isArray(pr?.comments)) {
		for (const c of pr.comments) {
			const item = toReviewItem(c, "comment");
			if (item) items.push(item);
		}
	}
	const autos = items.filter((item) => isAutoReview(item.body));
	if (autos.length === 0) return null;
	const candidates = [...autos, ...items.filter((item) => isCorrection(item.body))];
	candidates.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
	const latest = candidates[candidates.length - 1];
	return { ...latest, ...parseAutoReview(latest.body) };
}
