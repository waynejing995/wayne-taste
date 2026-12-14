/**
 * The two sides of a watch policy, parsed with no model and no host dependency.
 *
 * teams/core.ts imports this, and wayne-bot loads core.ts under Bun, where `@earendil-works/pi-ai` is not
 * installed. This file imports nothing, so that load stays free of the turn gate and its model client.
 *
 * A structured policy names both sides (`Inject when:` / `Ignore when:`, or `注入条件` / `不注入条件`). A label
 * starts at the beginning or after whitespace or a sentence break, so a one-line policy splits the same way a
 * multi-line one does. A policy that names neither side is legacy free text: both sides come back absent.
 */

/** One message as the gate sees it. The two flags come from Teams metadata, never from the text. */
export interface GateMessage {
	from: string;
	from_user: boolean;
	mentions_user: boolean;
	text: string;
	files: string[];
}

/** The two sides of a policy, when the text names them. Absent on a legacy free-text policy. */
export interface PolicyCriteria {
	inject?: string;
	ignore?: string;
}

const INJECT_EN = /Inject when:\s*/i;
const IGNORE_EN = /Ignore when:\s*/i;
// `(?<!不)` keeps 不注入条件 from also matching the inject label: the two labels share a suffix.
const INJECT_CN = /(?<!不)注入条件\s*[:：]\s*/;
const IGNORE_CN = /不注入条件\s*[:：]\s*/;
const ACTION = /Action:\s*/i;

/** The text of one labelled side, up to the next label or the end. Absent when the label is absent or empty. */
function side(policy: string, label: RegExp, stops: RegExp[]): string | undefined {
	const at = label.exec(policy);
	if (!at || at.index === undefined) return undefined;
	const from = at.index + at[0].length;
	let end = policy.length;
	for (const stop of stops) {
		const rest = stop.exec(policy.slice(from));
		if (rest && rest.index !== undefined && from + rest.index < end) end = from + rest.index;
	}
	const text = policy.slice(from, end).trim();
	return text || undefined;
}

/**
 * The inject and ignore sides of a policy. A policy that names neither (legacy free text, or empty) returns
 * both absent, so a caller can tell "structured" from "not" without a second parse.
 */
export function parsePolicyCriteria(policy: string): PolicyCriteria {
	const stops = [INJECT_EN, IGNORE_EN, INJECT_CN, IGNORE_CN, ACTION];
	return {
		inject: side(policy, INJECT_EN, stops) ?? side(policy, INJECT_CN, stops),
		ignore: side(policy, IGNORE_EN, stops) ?? side(policy, IGNORE_CN, stops),
	};
}

/**
 * Whether a policy a user just typed is the two-sided template. Empty is valid: it drops every card that is
 * not an omp:/pi: instruction, and no model is called. Anything else must name both sides, each with text.
 * A free-text policy is rejected here. A watch resumed from rules.yaml does not pass through this.
 */
export function validateWatchPolicy(policy: string): { ok: true } | { ok: false; reason: string } {
	if (!policy.trim()) return { ok: true };
	const { inject, ignore } = parsePolicyCriteria(policy);
	if (inject && ignore) return { ok: true };
	const missing = !inject && !ignore ? "Inject when: and Ignore when:" : inject ? "Ignore when:" : "Inject when:";
	return {
		ok: false,
		reason:
			`a watch policy must say what to inject and what to ignore. Missing ${missing}. ` +
			`Write "Inject when: <when a card needs the agent>. Ignore when: <when it does not>." ` +
			`(or "注入条件：… 不注入条件：…"), or "" to drop every card that is not an omp:/pi: instruction.`,
	};
}
