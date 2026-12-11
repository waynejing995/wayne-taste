/**
 * Session reminder: injects a hidden before_agent_start message once per session, never a tool_call block.
 *
 *   node --experimental-strip-types inbox/tests/dispatch-prompt.test.mjs
 */
import { ok, strictEqual } from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { DISPATCH_PROMPT, dispatchPrompt } from "../dispatch-prompt.ts";

let failed = 0;
function check(label, fn) {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.stack ?? e.message}`);
	}
}

const inboxDir = dirname(realpathSync(fileURLToPath(new URL("../dispatch-prompt.ts", import.meta.url))));
const templatePath = resolve(inboxDir, "..", "..", "..", "..", "_shared", "task-prompt.md");
const dispatchBin = resolve(inboxDir, "..", "bin", "dispatch");

function fakePi(enabled) {
	const handlers = new Map();
	dispatchPrompt({
		on(event, fn) {
			handlers.set(event, fn);
		},
	}, enabled);
	return handlers;
}

check("DISPATCH_PROMPT names the template, Skill:, wb dispatch, and wayne-compress", () => {
	ok(existsSync(templatePath), `template missing at ${templatePath}`);
	ok(DISPATCH_PROMPT.includes(templatePath), "template path missing from prompt");
	ok(/Skill:/.test(DISPATCH_PROMPT), "Skill: missing from prompt");
	ok(DISPATCH_PROMPT.includes("`skill://<name>`") || DISPATCH_PROMPT.includes("skill://"), "skill:// missing from prompt");
	ok(DISPATCH_PROMPT.includes("wb dispatch --dry-run"), "wb dispatch --dry-run missing from prompt");
	ok(!DISPATCH_PROMPT.includes(dispatchBin), "the prompt must not carry an absolute bin path");
	ok(/wayne-compress/.test(DISPATCH_PROMPT), "wayne-compress missing from prompt");
});

check("registers before_agent_start and the three reset events; no tool_call", () => {
	const handlers = fakePi(() => true);
	ok(handlers.has("before_agent_start"), "missing before_agent_start");
	ok(handlers.has("session_start"), "missing session_start");
	ok(handlers.has("session_switch"), "missing session_switch");
	ok(handlers.has("session_compact"), "missing session_compact");
	ok(!handlers.has("tool_call"), "must not register a tool_call handler");
});

check("injects once per session, hidden, customType inbox-dispatch-prompt", () => {
	const handlers = fakePi(() => true);
	const r1 = handlers.get("before_agent_start")({}, { hasUI: true });
	ok(r1?.message, "first start should inject");
	strictEqual(r1.message.customType, "inbox-dispatch-prompt");
	strictEqual(r1.message.display, false);
	strictEqual(r1.message.content, DISPATCH_PROMPT);
	strictEqual(handlers.get("before_agent_start")({}, { hasUI: true }), undefined, "second start in the same session must not inject");
});

check("re-injects after each reset event", () => {
	const handlers = fakePi(() => true);
	handlers.get("before_agent_start")({}, { hasUI: true });
	for (const ev of ["session_start", "session_switch", "session_compact"]) {
		handlers.get(ev)();
		const r = handlers.get("before_agent_start")({}, { hasUI: true });
		ok(r?.message, `should inject again after ${ev}`);
		strictEqual(r.message.content, DISPATCH_PROMPT);
		strictEqual(handlers.get("before_agent_start")({}, { hasUI: true }), undefined, `second start after ${ev} must not inject`);
	}
});

check("nothing when enabled() is false", () => {
	const handlers = fakePi(() => false);
	strictEqual(handlers.get("before_agent_start")({}, { hasUI: true }), undefined);
});

check("nothing when ctx.hasUI is false", () => {
	const handlers = fakePi(() => true);
	strictEqual(handlers.get("before_agent_start")({}, { hasUI: false }), undefined);
});

check("a skipped start (no UI / not set up) does not consume the once-per-session slot", () => {
	let on = false;
	const handlers = fakePi(() => on);
	strictEqual(handlers.get("before_agent_start")({}, { hasUI: true }), undefined, "disabled skip");
	on = true;
	strictEqual(handlers.get("before_agent_start")({}, { hasUI: false }), undefined, "headless skip");
	const r = handlers.get("before_agent_start")({}, { hasUI: true });
	ok(r?.message, "first UI+enabled start after skips should inject");
});

check("property: inject iff UI && enabled && no injection since the last reset", () => {
	const resetEv = fc.constantFrom("session_start", "session_switch", "session_compact");
	const beforeEv = fc.record({
		type: fc.constant("before_agent_start"),
		hasUI: fc.boolean(),
		enabled: fc.boolean(),
	});
	const event = fc.oneof(
		resetEv.map((type) => ({ type })),
		beforeEv,
	);
	fc.assert(
		fc.property(fc.array(event, { minLength: 1, maxLength: 40 }), (events) => {
			let on = true;
			const handlers = fakePi(() => on);
			let injected = false;
			for (const ev of events) {
				if (ev.type !== "before_agent_start") {
					handlers.get(ev.type)();
					injected = false;
					continue;
				}
				on = ev.enabled;
				const got = handlers.get("before_agent_start")({}, { hasUI: ev.hasUI });
				const want = ev.hasUI && ev.enabled && !injected;
				if (!!got?.message !== want) {
					throw new Error(`inject=${!!got?.message} want=${want} ev=${JSON.stringify(ev)} injected=${injected}`);
				}
				if (want) injected = true;
			}
		}),
		{ numRuns: 100 },
	);
});

console.log(failed === 0 ? "all green" : `${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
