/**
 * `inbox dispatch`: the brief validator against the real template, the quoting properties, the launch plans, and the
 * dry run and live paths with fake deps (no mux is touched).
 *
 *   node inbox/tests/dispatch.test.mjs
 */
import { deepStrictEqual, ok, strictEqual, throws } from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makeBot } from "../../tests/helpers/bot-fixture.mjs";
import fc from "fast-check";

const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, "..", "..");
const repo = resolve(pkg, "..", "..", "..");
const TEMPLATE = join(repo, "_shared", "task-prompt.md");

const dir = mkdtempSync(join(tmpdir(), "dispatch-test-"));
process.env.WAYNE_INBOX_DIR = join(dir, "inbox");
mkdirSync(process.env.WAYNE_INBOX_DIR, { recursive: true });
// The CLI resolves the inbox's owner from the bots root: one profile names it.
process.env.WAYNE_BOTS_DIR = join(dir, "bots");
makeBot(process.env.WAYNE_BOTS_DIR, "alfred", { inbox: process.env.WAYNE_INBOX_DIR });

const { dispatch, launchPlan, parsePane, remote, shq, templateRules, validateBrief, UI_REPORT, UI_SCREENSHOT, RETRO, MAX_BYTES } = await import("../cli/dispatch.ts");
const { inbox } = await import("../cli/main.ts");
const { InboxError } = await import("../cli/ledger.ts");
const { openStore } = await import("../cli/store.ts");
const { live } = await import("./rows.mjs");
const store = openStore(process.env.WAYNE_INBOX_DIR, "alfred", process.env.WAYNE_BOTS_DIR);

let failed = 0;
function check(label, fn) {
	try {
		fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.message}`);
	}
}
async function checkAsync(label, fn) {
	try {
		await fn();
		console.log(`PASS ${label}`);
	} catch (e) {
		failed++;
		console.log(`FAIL ${label}\n${e.message}`);
	}
}

const template = readFileSync(TEMPLATE, "utf8");
const rules = templateRules(template);
const RESULT = join(dir, "run", "RESULT.md");

/** A brief that passes every rule for a non-UI task: the sentences copied from the template, Report naming RESULT. */
const modelRule = rules.sentences[0].text;
const midSession = rules.sentences[1].text;
function validBrief(extra = "") {
	return [
		"Pain:",
		"- Delegated sessions drift from the template.",
		"- Quote: \"it keeps happening\" (Wayne, here, today)",
		"",
		"Goal: Every delegated session starts from a brief that meets the template.",
		"",
		"Skill: Follow wayne-auto-design-task — read `skill://wayne-auto-design-task` first before acting.",
		"",
		"Context:",
		"- Follow wayne-auto-design-task.",
		`- ${modelRule}`,
		`- ${midSession}`,
		"",
		"Tasks:",
		"1. Do the thing.",
		"",
		"Verification required before completion:",
		"- Unit: test one — catches the bug.",
		"",
		"Completion criteria:",
		"- The Pain is gone.",
		"",
		"Report:",
		`- Write ${RESULT}, then repeat it.`,
		extra,
	]
		.filter((l, i, all) => !(l === "" && i === all.length - 1 && extra === ""))
		.join("\n");
}
const VALID = validBrief();
const FIXTURE_DIR = join(dir, "fixture-run");
mkdirSync(FIXTURE_DIR, { recursive: true });
const FIXTURE_BRIEF = join(FIXTURE_DIR, "brief.md");
writeFileSync(FIXTURE_BRIEF, VALID);
const problems = (brief, o = {}) => validateBrief(brief, rules, { ui: false, result: RESULT, ...o });

// The real template: required rows and the two sentences come from it, not from code.
check("the template gives the required headings in order, Report last", () => {
	deepStrictEqual(rules.headings, ["Pain:", "Goal:", "Skill:", "Context:", "Tasks:", "Verification required before completion:", "Completion criteria:", "Report:"]);
});

check("the template sentences are the model rule and the mid-session feedback sentence", () => {
	ok(rules.sentences[0].text.startsWith("Coding/testing worker model rule:"), rules.sentences[0].text);
	ok(rules.sentences[1].text.startsWith("When Wayne gives you feedback during the session"), rules.sentences[1].text);
});

check("a valid fixture brief has no problem", () => {
	deepStrictEqual(problems(VALID), []);
});

check("a fixture run brief validates clean with --result set to its RESULT path", () => {
	const brief = readFileSync(FIXTURE_BRIEF, "utf8");
	deepStrictEqual(validateBrief(brief, rules, { ui: false, result: RESULT }), []);
});

for (const h of rules.headings) {
	check(`a brief without \`${h}\` is reported naming it (R1: missing section)`, () => {
		const brief = VALID.split("\n").filter((l) => !l.startsWith(h)).join("\n");
		ok(problems(brief).some((p) => p.includes(`missing section \`${h}\``)), problems(brief).join("|"));
	});
}

check("a section out of order is reported (R1: order)", () => {
	const brief = VALID.replace("Tasks:\n1. Do the thing.\n", "").replace("Context:", "Tasks:\n1. Do the thing.\n\nContext:");
	ok(problems(brief).some((p) => p.includes("out of order")), problems(brief).join("|"));
});

check("an empty section body is reported (R1: empty body)", () => {
	const brief = VALID.replace("Tasks:\n1. Do the thing.\n", "Tasks:\n\n");
	ok(problems(brief).some((p) => p.includes("section `Tasks:` is empty")), problems(brief).join("|"));
});

check("Pain not first is reported (R1: Pain first)", () => {
	const brief = "Goal: x\n\n" + VALID;
	ok(problems(brief).some((p) => p.includes("`Pain:` must be the first section")), problems(brief).join("|"));
});

check("Skill not right after Goal is reported (R1: Skill after Goal)", () => {
	const brief = VALID.replace("Skill: Follow wayne-auto-design-task — read `skill://wayne-auto-design-task` first before acting.\n\n", "").replace("Tasks:", "Skill: Follow wayne-auto-design-task — read `skill://wayne-auto-design-task` first before acting.\n\nTasks:");
	ok(problems(brief).some((p) => p.includes("right after `Goal:`")), problems(brief).join("|"));
});

check("Skill naming no skill:// is reported (R1: Skill target)", () => {
	const brief = VALID.replace("Follow wayne-auto-design-task — read `skill://wayne-auto-design-task` first before acting.", "Follow wayne-auto-design-task.");
	ok(problems(brief).some((p) => p.includes("names no `skill://`")), problems(brief).join("|"));
});

check("Skill `none (read-only)` is accepted (R1: read-only exception)", () => {
	const brief = VALID.replace("Follow wayne-auto-design-task — read `skill://wayne-auto-design-task` first before acting.", "none (read-only)");
	deepStrictEqual(problems(brief), []);
});

check("a missing model-rule sentence is reported (R2: model rule)", () => {
	const brief = VALID.replace(modelRule, "use the task model");
	ok(problems(brief).some((p) => p.includes("model rule sentence")), problems(brief).join("|"));
});

check("a missing mid-session feedback sentence is reported (R2: feedback)", () => {
	const brief = VALID.replace(midSession, "Ask me before you change course.");
	ok(problems(brief).some((p) => p.includes("mid-session feedback sentence")), problems(brief).join("|"));
});

check("a 4001-byte brief is reported (R2: size, limit is 4000)", () => {
	const brief = VALID + "x".repeat(MAX_BYTES + 1 - Buffer.byteLength(VALID));
	ok(problems(brief).some((p) => p.includes("4001 bytes")), problems(brief).join("|"));
});

check("multibyte CJK over the limit in bytes but within it in chars is reported (R2: bytes not chars)", () => {
	const cjk = "汉".repeat(1400); // 1400 chars, 4200 bytes
	ok(cjk.length <= MAX_BYTES && Buffer.byteLength(cjk) > MAX_BYTES, "fixture");
	ok(problems(VALID + cjk).some((p) => p.includes("bytes; the limit is 4000")), problems(VALID + cjk).join("|"));
});

check("a result path not named in Report is reported (R2: result path)", () => {
	ok(problems(VALID, { result: join(dir, "other", "RESULT.md") }).some((p) => p.includes("does not name the RESULT path")), "");
});

// --ui: the steps, selector and Report phrases come from the template; the brief must carry them in Tasks and Report.
const UI = rules.ui;
const UI_RESULT = RESULT;
const uiTasks = (steps = UI.steps, selector = UI.selector) =>
	[...steps.map((s, i) => `${i + 1}. ${s}: do this step.`), `Gemini subagent: use ${selector}.`, "Take a screenshot before and after the change."].join("\n");
/** A UI brief whose Tasks carry the four steps in order and the selector, and whose Report names both phrases. */
function uiBrief({ tasks = uiTasks(), report = `Write ${UI_RESULT} with the comparison table and review resolutions.`, verification = "- Unit: test one — catches the bug." } = {}) {
	return VALID.replace(/Tasks:\n[\s\S]*?\n\nVerification/, `Tasks:\n${tasks}\n\nVerification`)
		.replace(/Verification required before completion:\n[\s\S]*?\n\nCompletion/, `Verification required before completion:\n${verification}\n\nCompletion`)
		.replace(/Report:\n[^\n]*/, `Report:\n- ${report}`);
}
const uiProblemsOf = (brief) => problems(brief, { ui: true });

check("the template's UI flow gives four step names in order and the Gemini selector", () => {
	deepStrictEqual(UI.steps, ["Two proposals in parallel", "Fuse", "Gemini review", "Implement"]);
	strictEqual(UI.selector, "gemini-4-neon");
});

check("a real UI brief (steps in Tasks in order, selector, Report phrases, screenshot) is valid", () => {
	deepStrictEqual(uiProblemsOf(uiBrief()), []);
});

check("--ui: the UI phrases only in Verification are reported (the old anywhere-in-brief pass is gone)", () => {
	const brief = uiBrief({ tasks: "1. Do the thing.", verification: "- Unit: comparison table, review resolutions, screenshot, Two proposals in parallel, Fuse, Gemini review, Implement, gemini-4-neon." });
	const found = uiProblemsOf(brief);
	for (const s of UI.steps) ok(found.some((p) => p.includes(`"${s}"`)), `step ${s} not reported as missing from Tasks`);
	ok(found.some((p) => p.includes(UI.selector)), "selector in Verification passed for Tasks");
});

check("--ui: steps out of order in Tasks are reported naming the step", () => {
	const swapped = [UI.steps[0], UI.steps[2], UI.steps[1], UI.steps[3]];
	ok(uiProblemsOf(uiBrief({ tasks: uiTasks(swapped) })).some((p) => p.includes('"Gemini review" out of order') || p.includes('"Fuse" out of order')), uiProblemsOf(uiBrief({ tasks: uiTasks(swapped) })).join("|"));
});

check("--ui: a missing step is reported naming it", () => {
	const found = uiProblemsOf(uiBrief({ tasks: uiTasks(UI.steps.filter((s) => s !== "Gemini review")) }));
	ok(found.some((p) => p.includes('lacks the UI step "Gemini review"')), found.join("|"));
});

check("--ui: a selector missing from Tasks is reported", () => {
	const tasks = uiTasks().replace(`Gemini subagent: use ${UI.selector}.`, "Gemini subagent: use a model.");
	const found = uiProblemsOf(uiBrief({ tasks }));
	ok(found.some((p) => p.includes(`lacks the Gemini selector \`${UI.selector}\``)), found.join("|"));
});

check("--ui: Report lacking the comparison table or the review resolutions is reported, one per phrase", () => {
	const noTable = uiProblemsOf(uiBrief({ report: `Write ${UI_RESULT} with review resolutions.` }));
	ok(noTable.some((p) => p.includes('"comparison table"')), noTable.join("|"));
	const noReview = uiProblemsOf(uiBrief({ report: `Write ${UI_RESULT} with the comparison table.` }));
	ok(noReview.some((p) => p.includes('"review resolutions"')), noReview.join("|"));
});

check("--ui: no screenshot in the brief is reported", () => {
	const found = uiProblemsOf(uiBrief({ tasks: uiTasks().replace("Take a screenshot before and after the change.", "Check the change.") }));
	ok(found.some((p) => p.includes('"screenshot"')), found.join("|"));
});

check("the UI constants still occur in the template (D3 guard: a template edit that drops one fails here)", () => {
	for (const phrase of UI_REPORT) ok(template.includes(phrase), `template no longer names ${phrase}`);
	ok(template.includes(UI.selector), `template no longer names ${UI.selector}`);
});

check("P5 removing any one UI step name from a valid UI brief's Tasks is reported naming that step", () => {
	fc.assert(
		fc.property(fc.constantFrom(...UI.steps), (step) => {
			const tasks = uiTasks(UI.steps.filter((s) => s !== step));
			ok(uiProblemsOf(uiBrief({ tasks })).some((p) => p.includes(`"${step}"`)), `no report naming ${step}`);
		}),
		{ numRuns: 150 },
	);
});

check("headings inside a fence are ignored (R1: fence-aware)", () => {
	// A fenced copy of a Tasks heading must not count as the real one: the real Tasks: is missing.
	const brief = VALID.replace("Tasks:\n1. Do the thing.\n", "```\nTasks:\n1. Do the thing.\n```\n");
	ok(problems(brief).some((p) => p.includes("missing section `Tasks:`")), problems(brief).join("|"));
});

check("every problem comes back at once, not only the first", () => {
	const brief = VALID.replace(modelRule, "x").replace(midSession, "y");
	ok(problems(brief).length >= 2, problems(brief).join("|"));
});

// Properties. The arbitraries stay small so the file runs in seconds.
const RUNS = { numRuns: 150 };

check("P1 shq round-trips: bash printf prints any NUL-free string unchanged", () => {
	fc.assert(
		fc.property(fc.fullUnicodeString().filter((s) => !s.includes("\0")), (s) => {
			const out = execFileSync("bash", ["-c", `printf %s ${shq(s)}`], { encoding: "utf8" });
			strictEqual(out, s);
		}),
		RUNS,
	);
});

check("P2 remote argv round-trips: a stub mux receives exactly the argv, through the remote shell", () => {
	const hostArb = fc.constantFrom("example-host", "a.b", "user@host", "h:1", "x-y_z");
	fc.assert(
		fc.property(hostArb, fc.array(fc.fullUnicodeString().filter((s) => !s.includes("\0")), { minLength: 1, maxLength: 5 }), (host, args) => {
			const cmd = remote(host, ["tern", ...args])[7];
			// The remote shell runs `cmd`; the stub `tern` prints each argument NUL-terminated.
			const stub = "tern() { for a in \"$@\"; do printf '%s\\0' \"$a\"; done; }; ";
			const out = execFileSync("bash", ["-c", stub + cmd.replace("export PATH=$HOME/.local/bin:$HOME/.bun/bin:$PATH; ", "")], { encoding: "utf8" });
			deepStrictEqual(out.split("\0").slice(0, -1), args);
		}),
		RUNS,
	);
});

check("P3 removing any one required heading from the valid brief reports that heading", () => {
	fc.assert(
		fc.property(fc.constantFrom(...rules.headings), (h) => {
			const brief = VALID.split("\n").filter((l) => !l.startsWith(h)).join("\n");
			ok(problems(brief).some((p) => p.includes(`\`${h}\``)), `no report for ${h}`);
		}),
		RUNS,
	);
});

check("P4 reflowing whitespace inside the mandatory sentences keeps the brief valid", () => {
	fc.assert(
		fc.property(fc.integer({ min: 0, max: 1000 }), (seed) => {
			const sp = (s) => s.split(" ").map((w, i) => (i === 0 ? w : ["  ", "\n", " \n  ", "\t"][(seed + i) % 4] + w)).join("");
			const brief = VALID.replace(modelRule, sp(modelRule)).replace(midSession, sp(midSession));
			deepStrictEqual(problems(brief), []);
		}),
		RUNS,
	);
});

// Launch plans and pane parsing.
const PLAN = { name: "w-1", cwd: "/srv/app", result: RESULT, brief: "/run/brief.md" };
check("tern plan is one tern new session with --keep-open and bash -lc around the watch env", () => {
	const [argv] = launchPlan("tern", PLAN);
	deepStrictEqual(argv.slice(0, 8), ["tern", "new", "session", "w-1", "--cwd", "/srv/app", "--keep-open", "--json"]);
	ok(argv[argv.length - 1].includes("WAYNE_AGENT_WATCH='w-1'"), argv.at(-1));
	ok(argv[argv.length - 1].includes(`WAYNE_AGENT_RESULT='${RESULT}'`), argv.at(-1));
});

check("tmux plan is detached, named and prints the pane id", () => {
	const [argv] = launchPlan("tmux", PLAN);
	deepStrictEqual(argv.slice(0, 9), ["tmux", "new-session", "-d", "-s", "w-1", "-c", "/srv/app", "-P", "-F"]);
	strictEqual(argv[9], "#{pane_id}");
});

check("hc plan runs in the background, keeps the terminal and names it", () => {
	const [argv] = launchPlan("hc", PLAN);
	deepStrictEqual(argv.slice(0, 9), ["hc", "run", "--bg", "--json", "--no-parent", "--keep", "--name", "w-1", "--cwd"]);
});

check("herdr plan splits, then runs the env-wrapped command in the new pane", () => {
	const [split, run] = launchPlan("herdr", PLAN);
	deepStrictEqual(split.slice(0, 3), ["herdr", "pane", "split"]);
	deepStrictEqual(run.slice(0, 3), ["herdr", "pane", "run"]);
	strictEqual(run[3], "<pane>");
	ok(run[4].startsWith("WAYNE_AGENT_WATCH='w-1'"), run[4]);
});

check("an unknown mux is refused", () => {
	throws(() => launchPlan("screen", PLAN), InboxError);
});

check("remote wraps each mux argv with ssh, BatchMode, and the PATH export", () => {
	const argv = remote("example-host", ["tern", "kill", "x y"]);
	deepStrictEqual(argv.slice(0, 7), ["ssh", "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "--", "example-host"]);
	ok(argv[7].startsWith("export PATH=$HOME/.local/bin:$HOME/.bun/bin:$PATH; "), argv[7]);
	ok(argv[7].endsWith("'tern' 'kill' 'x y'"), argv[7]);
});

check("remote refuses a host that starts with a dash", () => {
	throws(() => remote("-oProxyCommand=x", ["tern"]), InboxError);
});

check("parsePane reads each mux's own output", () => {
	strictEqual(parsePane("tern", '{"session":3,"tab":2,"block":7}\n'), "7");
	strictEqual(parsePane("hc", '{"address":"t7","agent":"sleep","state":"live"}'), "t7");
	strictEqual(parsePane("herdr", '{"result":{"pane":{"pane_id":"w1-2"}}}'), "w1-2");
	strictEqual(parsePane("tmux", "%0\n"), "%0");
});

check("parsePane refuses malformed output rather than registering a guess", () => {
	throws(() => parsePane("tern", "not json"), InboxError);
	throws(() => parsePane("tern", '{"session":3}'), InboxError);
	throws(() => parsePane("hc", '{"address":""}'), InboxError);
	throws(() => parsePane("herdr", '{"result":{}}'), InboxError);
	throws(() => parsePane("tmux", "oops"), InboxError);
});

// Dry run and live path. Fake deps: no mux is touched.
function row(id, state = "open") {
	return `${id}\tk${id}\tsubj\t2026-11-30 10:00\tcoordinator\tnotify\tnotify\t${state}\t\tnote\t\n`;
}
const ledgerHeader = "id\tkey\tsubject\tfirst_seen\tsource\ttag\taction\tstate\towner\tnote\tlink\n";
writeFileSync(join(process.env.WAYNE_INBOX_DIR, "ledger.tsv"), ledgerHeader + row("5") + row("6", "done"));
mkdirSync(dirname(RESULT), { recursive: true });
const BRIEF = join(dir, "brief.md");
writeFileSync(BRIEF, VALID);
const BAD = join(dir, "bad.md");
writeFileSync(BAD, VALID.replace(modelRule, "nope"));

const baseOpts = { brief: BRIEF, name: "w-1", mux: "tern", cwd: join(dir, "work"), result: RESULT, row: "5", then: "reply to Wayne", template: TEMPLATE, startupTimeout: 0.01 };

function fakeDeps({ exec = async () => "", probe = async () => ({}), sleepMs = [] } = {}) {
	const calls = { exec: [], register: [] };
	const deps = {
		calls,
		exec: async (argv) => {
			calls.exec.push(argv);
			return exec(argv);
		},
		probe: async (a) => probe(a),
		register: async (a) => {
			calls.register.push(a);
			return "watching ok";
		},
		sleep: async (ms) => sleepMs.push(ms),
		now: (() => {
			let t = 0;
			return () => (t += 1000);
		})(),
	};
	return deps;
}

// Every mux and ssh is a stub that leaves a marker. A dry run must leave none: that is the proof it executes nothing.
const STUB_BIN = join(dir, "stub-bin");
const MARKERS = join(dir, "markers");
mkdirSync(STUB_BIN, { recursive: true });
mkdirSync(MARKERS, { recursive: true });
for (const cmd of ["tern", "hc", "tmux", "herdr", "ssh"])
	writeFileSync(join(STUB_BIN, cmd), `#!/usr/bin/env bash\ntouch ${shq(join(MARKERS, cmd))}-$$\n`, { mode: 0o755 });
const dryRunPath = `${STUB_BIN}:${process.env.PATH}`;

await checkAsync("dry run through inbox(, store) runs no exec: no mux or ssh stub is touched, and no inbox file is written", async () => {
	const savedPath = process.env.PATH;
	process.env.PATH = dryRunPath;
	const before = live(process.env.WAYNE_INBOX_DIR);
	try {
		for (const mux of ["tern", "hc", "tmux"]) {
			const out = await inbox(["dispatch", "--brief", BRIEF, "--name", "w-1", "--mux", mux, "--cwd", join(dir, "work"), "--result", RESULT, "--row", "5", "--then", "reply to Wayne", "--template", TEMPLATE, "--dry-run"], store);
			ok(out.includes("stage:") && out.includes("launch:") && out.includes("register:"), out);
			ok(out.includes("wayne-compress"), "the register line shows the armed plan with the retro round");
		}
	} finally {
		process.env.PATH = savedPath;
	}
	strictEqual(readdirSync(MARKERS).length, 0, "a dry run touched a mux or ssh stub");
	deepStrictEqual(live(process.env.WAYNE_INBOX_DIR), before);
	ok(!existsSync(join(process.env.WAYNE_INBOX_DIR, "rules.yaml")), "no rules.yaml written");
});

// The default deps (no injection): the real execFile runs the stub mux, leaves its marker, and its failure surfaces as InboxError.
// This is the only path that reaches execArgv, so a constant it reads must exist (a missing one throws ReferenceError here).
await checkAsync("default deps: a non-dry-run staging and launch run the real exec, and the stub failure surfaces as InboxError", async () => {
	const savedPath = process.env.PATH;
	const LIVE = join(dir, "live");
	const LIVE_BIN = join(LIVE, "bin");
	mkdirSync(LIVE_BIN, { recursive: true });
	mkdirSync(join(LIVE, "work"), { recursive: true });
	const liveMarkers = join(LIVE, "markers");
	mkdirSync(liveMarkers, { recursive: true });
	writeFileSync(join(LIVE_BIN, "tern"), `#!/usr/bin/env bash\ntouch ${shq(join(liveMarkers, "tern"))}-$$\necho "stub tern: refused" >&2\nexit 3\n`, { mode: 0o755 });
	process.env.PATH = `${LIVE_BIN}:${process.env.PATH}`;
	const resultDir = join(LIVE, "run");
	mkdirSync(resultDir, { recursive: true });
	const brief = join(LIVE, "brief.md");
	writeFileSync(brief, VALID);
	let err;
	try {
		await dispatch(store, { brief, name: "live-1", mux: "tern", cwd: join(LIVE, "work"), result: RESULT, row: "5", then: "reply", template: TEMPLATE, startupTimeout: 1 });
	} catch (e) {
		err = e;
	} finally {
		process.env.PATH = savedPath;
	}
	ok(err instanceof InboxError, `expected InboxError, got ${err?.constructor?.name}: ${err?.message}`);
	ok(err.message.includes("tern failed: stub tern: refused"), err.message);
	ok(readdirSync(liveMarkers).some((m) => m.startsWith("tern-")), "the real exec did not run the stub");
	ok(readFileSync(join(dirname(RESULT), "brief.md"), "utf8") === VALID, "staging did not write the brief before exec");
});

// Positive control: the same stub PATH, a command that does run, leaves a marker. Without it the empty-marker check above proves nothing.
await checkAsync("positive control: a command run with the stub PATH leaves a marker", async () => {
	const savedPath = process.env.PATH;
	process.env.PATH = dryRunPath;
	try {
		execFileSync("tmux", ["list-sessions"]);
	} finally {
		process.env.PATH = savedPath;
	}
	ok(readdirSync(MARKERS).some((m) => m.startsWith("tmux-")), readdirSync(MARKERS).join(","));
});

await checkAsync("tmux live path: startup polls agent_pid 0 then >0, sleeps once, and registers the %N pane", async () => {
	const probes = [{ agent_pid: 0, alive: true }, { agent_pid: 77, alive: true }];
	const sleeps = [];
	const deps = fakeDeps({
		exec: async (argv) => (argv[0] === "tmux" && argv.includes("new-session") ? "%12" : ""),
		probe: async () => probes.shift(),
		sleepMs: sleeps,
	});
	const out = await dispatch(store, { ...baseOpts, mux: "tmux", startupTimeout: 60 }, deps);
	deepStrictEqual(sleeps, [5000]);
	strictEqual(deps.calls.register.length, 1);
	strictEqual(deps.calls.register[0].pane, "%12");
	strictEqual(deps.calls.register[0].mux, "tmux");
	ok(deps.calls.register[0].then.endsWith(RETRO), deps.calls.register[0].then);
	ok(out.includes("launched w-1 on tmux pane %12"), out);
});

await checkAsync("dry run on hc and tmux prints each mux's launch", async () => {
	for (const mux of ["hc", "tmux"]) {
		const out = await inbox(["dispatch", "--brief", BRIEF, "--name", "w-1", "--mux", mux, "--cwd", join(dir, "work"), "--result", RESULT, "--row", "5", "--then", "t", "--template", TEMPLATE, "--dry-run"], store);
		ok(out.split("\n").some((l) => l.startsWith("launch: ") && l.includes(mux)), out);
	}
});

await checkAsync("dry run with an invalid brief raises InboxError naming the template and the problem", async () => {
	const out = await inbox(["dispatch", "--brief", BAD, "--name", "w-1", "--mux", "tern", "--cwd", join(dir, "work"), "--result", RESULT, "--row", "5", "--then", "t", "--template", TEMPLATE, "--dry-run"], store).then(
		() => "resolved",
		(e) => e,
	);
	ok(out instanceof InboxError, `not an InboxError: ${out}`);
	ok(out.message.includes(TEMPLATE) && out.message.includes("model rule"), out.message);
});

await checkAsync("tern window registers the live pane before moving it and killing its empty launch session", async () => {
	const events = [];
	const deps = fakeDeps({
		exec: async (argv) => {
			events.push(argv);
			return argv.includes("new") ? '{"block":7}' : "";
		},
		probe: async () => { events.push("up"); return { agent_pid: 42, alive: true }; },
	});
	const register = deps.register;
	deps.register = async (entry) => { events.push("register"); return register(entry); };
	await dispatch(store, { ...baseOpts, window: "k" }, deps);
	deepStrictEqual(events.slice(-4), ["up", "register", ["tern", "move", "7", "window", "k", "--json"], ["tern", "kill", "session", "w-1"]]);
	strictEqual(deps.calls.register[0].pane, "7");
});

await checkAsync("window refuses non-tern mux and dry-run prints commands without exec", async () => {
	const deps = fakeDeps();
	const err = await dispatch(store, { ...baseOpts, mux: "tmux", window: "k" }, deps).then(() => null, (e) => e);
	ok(err instanceof InboxError && err.message.includes("--window") && err.message.includes("tern"), err?.message);
	const out = await inbox(["dispatch", "--brief", BRIEF, "--name", "w-1", "--mux", "tern", "--cwd", baseOpts.cwd, "--result", RESULT, "--row", "5", "--then", "reply", "--window", "k", "--dry-run"], store);
	ok(out.includes("'tern' 'move' '<pane>' 'window' 'k' '--json'"), out);
	ok(out.includes("'tern' 'kill' 'session' 'w-1'"), out);
	ok(out.indexOf("register:") < out.indexOf("window:"), out);
	await dispatch(store, { ...baseOpts, window: "k", dryRun: true }, deps);
	strictEqual(deps.calls.exec.length, 0);
});

await checkAsync("remote window commands use ssh, and move or kill failures give manual recovery", async () => {
	const remote = fakeDeps({
		exec: async (argv) => argv.at(-1).includes("'tern' 'new'") ? '{"block":8}' : "",
		probe: async () => ({ agent_pid: 42, alive: true }),
	});
	await dispatch(store, { ...baseOpts, host: "example-host", window: "k" }, remote);
	deepStrictEqual(remote.calls.exec.slice(-2).map((argv) => argv.at(-1)), [
		"export PATH=$HOME/.local/bin:$HOME/.bun/bin:$PATH; 'tern' 'move' '8' 'window' 'k' '--json'",
		"export PATH=$HOME/.local/bin:$HOME/.bun/bin:$PATH; 'tern' 'kill' 'session' 'w-1'",
	]);
	for (const argv of remote.calls.exec) strictEqual(argv[0], "ssh");
	for (const failing of ["move", "kill"]) {
		const deps = fakeDeps({
			exec: async (argv) => {
				const cmd = argv.at(-1);
				if (cmd.includes(`'tern' '${failing}'`)) throw new Error(`${failing} failed`);
				return cmd.includes("'tern' 'new'") ? '{"block":8}' : "";
			},
			probe: async () => ({ agent_pid: 42, alive: true }),
		});
		const err = await dispatch(store, { ...baseOpts, host: "example-host", window: "k" }, deps).then(() => null, (e) => e);
		ok(err instanceof InboxError && err.message.includes(`${failing} failed`) && err.message.includes("pane 8"), err?.message);
		ok(err.message.includes("registered as w-1 on pane 8") && err.message.includes("run by hand:"), err.message);
		ok(err.message.includes("'tern'"), err.message);
		ok(!err.message.includes("kill the pane") && !err.message.includes("inbox agent add"), err.message);
		if (failing === "move") ok(err.message.includes("'move'") && err.message.includes("'kill'"), err.message);
		else ok(err.message.includes("'kill'") && !err.message.includes("'move'"), err.message);
		for (const argv of deps.calls.exec) strictEqual(argv[0], "ssh");
		strictEqual(deps.calls.register.length, 1);
		strictEqual(deps.calls.register[0].pane, "8");
	}
});

await checkAsync("row auto creates a live dispatch row and registers its id", async () => {
	const deps = fakeDeps({
		exec: async (argv) => {
			if (argv.includes("new")) {
				ok(live(process.env.WAYNE_INBOX_DIR).some((r) => r.source === "dispatch" && r.tag === "dispatch" && r.action === "do" && r.state === "open"), "row not created before launch");
				return '{"block":7}';
			}
			return "";
		},
		probe: async () => ({ agent_pid: 42, alive: true }),
	});
	const out = await dispatch(store, { ...baseOpts, row: "auto" }, deps);
	const created = live(process.env.WAYNE_INBOX_DIR).find((r) => r.id === deps.calls.register[0].row);
	ok(created, "registered row missing");
	strictEqual(created.tag, "dispatch");
	strictEqual(created.action, "do");
	strictEqual(created.state, "open");
	strictEqual(created.source, "dispatch");
	strictEqual(created.subject, "Every delegated session starts from a brief that meets the template.");
	strictEqual(created.note, BRIEF);
	ok(created.key.startsWith("dispatch:w-1:"), created.key);
	ok(out.includes(`row ${created.id}`), out);
	await dispatch(store, { ...baseOpts, row: "auto", goal: "Another goal" }, deps);
	ok(deps.calls.register[0].row !== deps.calls.register[1].row, "dispatch reused a row");
	strictEqual(live(process.env.WAYNE_INBOX_DIR).find((r) => r.id === deps.calls.register[1].row).subject, "Another goal");
});

await checkAsync("row auto dry-run creates nothing and prints its intention", async () => {
	const before = live(process.env.WAYNE_INBOX_DIR);
	const deps = fakeDeps();
	const out = await dispatch(store, { ...baseOpts, row: "auto", dryRun: true }, deps);
	ok(out.includes("would create row:"), out);
	deepStrictEqual(live(process.env.WAYNE_INBOX_DIR), before);
	strictEqual(deps.calls.exec.length, 0);
	strictEqual(deps.calls.register.length, 0);
});
await checkAsync("row auto does not create a row for an already-watched name", async () => {
	const { writeList, AGENT_LIST } = await import("../cli/lists.ts");
	writeList(store, AGENT_LIST, [{ name: "w-1", mux: "tern", host: "local", pane: "1" }]);
	const before = live(process.env.WAYNE_INBOX_DIR);
	try {
		const deps = fakeDeps();
		const err = await dispatch(store, { ...baseOpts, row: "auto" }, deps).then(() => null, (e) => e);
		ok(err instanceof InboxError && err.message.includes("already watched"), err?.message);
		deepStrictEqual(live(process.env.WAYNE_INBOX_DIR), before);
		strictEqual(deps.calls.exec.length, 0);
	} finally {
		writeList(store, AGENT_LIST, []);
	}
});

await checkAsync("row auto includes the created id in manual registration after startup failure", async () => {
	const deps = fakeDeps({
		exec: async (argv) => argv.includes("new") ? '{"block":9}' : "",
		probe: async () => ({ agent_pid: 0, alive: true }),
	});
	const err = await dispatch(store, { ...baseOpts, row: "auto" }, deps).then(() => null, (e) => e);
	const created = live(process.env.WAYNE_INBOX_DIR).at(-1);
	ok(err instanceof InboxError && err.message.includes(`--row ${created.id}`), err?.message);
});


await checkAsync("preflight refuses a row that is not live, before any exec", async () => {
	const deps = fakeDeps();
	await dispatch(store, { ...baseOpts, row: "6" }, deps).then(
		() => {
			throw new Error("no refusal");
		},
		(e) => ok(e.message.includes("not a live ledger row"), e.message),
	);
	strictEqual(deps.calls.exec.length, 0);
});

await checkAsync("preflight refuses a watched name, before any exec", async () => {
	const { writeList } = await import("../cli/lists.ts");
	const { AGENT_LIST } = await import("../cli/lists.ts");
	writeList(store, AGENT_LIST, [{ name: "w-1", mux: "tern", host: "local", pane: "1" }]);
	const deps = fakeDeps();
	await dispatch(store, baseOpts, deps).then(
		() => {
			throw new Error("no refusal");
		},
		(e) => ok(e.message.includes("already watched"), e.message),
	);
	strictEqual(deps.calls.exec.length, 0);
	writeList(store, AGENT_LIST, []);
});

await checkAsync("tern live path: startup polls agent_pid 0 then >0, then registers with the retro round armed", async () => {
	const probes = [{ agent_pid: 0, alive: true }, { agent_pid: 42, alive: true }];
	const sleeps = [];
	const deps = fakeDeps({
		exec: async (argv) => (argv.includes("new") ? '{"session":3,"tab":2,"block":7}' : ""),
		probe: async () => probes.shift(),
		sleepMs: sleeps,
	});
	const out = await dispatch(store, { ...baseOpts, startupTimeout: 60 }, deps);
	strictEqual(sleeps.length, 1);
	strictEqual(sleeps[0], 5000);
	strictEqual(deps.calls.register.length, 1);
	const reg = deps.calls.register[0];
	strictEqual(reg.pane, "7");
	strictEqual(reg.name, "w-1");
	ok(reg.then.startsWith("reply to Wayne "), reg.then);
	ok(reg.then.includes("wayne-compress"), reg.then);
	ok(reg.then.endsWith(RETRO), reg.then);
	ok(out.includes("launched w-1 on tern pane 7"), out);
});

await checkAsync("tern stages the brief in the same shell command that checks cwd and mkdirs the run dir", async () => {
	const deps = fakeDeps({
		exec: async (argv) => (argv.includes("new") ? '{"block":1}' : ""),
		probe: async () => ({ agent_pid: 9, alive: true }),
	});
	await dispatch(store, baseOpts, deps);
	const stage = deps.calls.exec[0];
	strictEqual(stage[0], "bash");
	ok(stage[2].includes(`test -d ${shq(join(dir, "work"))}`) && stage[2].includes(`mkdir -p ${shq(dirname(RESULT))}`), stage[2]);
	ok(stage[2].includes(shq(join(dirname(RESULT), "brief.md"))), stage[2]);
});

await checkAsync("hc live path: startup needs hc get state live and a non-shell agent", async () => {
	const terms = [
		{ state: "live", agent: "bash" },
		{ state: "live", agent: "omp" },
	];
	const deps = fakeDeps({
		exec: async (argv) => {
			if (argv[0] === "hc" && argv[1] === "run") return '{"address":"t7"}';
			if (argv[0] === "hc" && argv[1] === "get") return JSON.stringify(terms.shift());
			return "";
		},
	});
	await dispatch(store, { ...baseOpts, mux: "hc", startupTimeout: 60 }, deps);
	strictEqual(deps.calls.register[0].pane, "t7");
});

await checkAsync("herdr live path: splits, runs in the new pane id, and waits for the probe to see the agent", async () => {
	const deps = fakeDeps({
		exec: async (argv) => {
			if (argv[1] === "pane" && argv[2] === "split") return '{"result":{"pane":{"pane_id":"w1-4"}}}';
			return "";
		},
		probe: async () => ({ alive: true, agent_pid: 0 }),
	});
	await dispatch(store, { ...baseOpts, mux: "herdr" }, deps);
	const runCall = deps.calls.exec.find((a) => a.includes("run"));
	ok(runCall.includes("w1-4"), runCall.join(" "));
	strictEqual(deps.calls.register[0].pane, "w1-4");
});

await checkAsync("startup timeout raises with the pane, the kill command and the manual register line; register is not called", async () => {
	const deps = fakeDeps({
		exec: async (argv) => (argv.includes("new") ? '{"block":9}' : ""),
		probe: async () => ({ agent_pid: 0, alive: true }),
	});
	const err = await dispatch(store, { ...baseOpts, startupTimeout: 12 }, deps).then(
		() => null,
		(e) => e,
	);
	ok(err instanceof InboxError, `not InboxError: ${err}`);
	ok(err.message.includes("tern pane 9"), err.message);
	ok(err.message.includes("tern kill session w-1"), err.message);
	ok(err.message.includes("inbox agent add w-1 --mux tern --pane '9'"), err.message);
	strictEqual(deps.calls.register.length, 0);
});
await checkAsync("herdr live success: split and pane run succeed, the probe reports alive, and the pane is registered", async () => {
	const runs = [];
	const deps = fakeDeps({
		exec: async (argv) => {
			if (argv[1] === "pane" && argv[2] === "split") return '{"result":{"pane":{"pane_id":"w1-8"}}}';
			if (argv[1] === "pane" && argv[2] === "run") {
				runs.push(argv);
				return "";
			}
			return "";
		},
		probe: async () => ({ alive: true, agent_pid: 0 }),
	});
	const out = await dispatch(store, { ...baseOpts, mux: "herdr" }, deps);
	strictEqual(runs.length, 1);
	strictEqual(runs[0][3], "w1-8");
	strictEqual(deps.calls.register.length, 1);
	strictEqual(deps.calls.register[0].pane, "w1-8");
	strictEqual(deps.calls.register[0].mux, "herdr");
	ok(out.includes("launched w-1 on herdr pane w1-8"), out);
});

await checkAsync("a probe that throws on every poll: the timeout error carries its cause and register is not called", async () => {
	const deps = fakeDeps({
		exec: async (argv) => (argv.includes("new") ? '{"block":4}' : ""),
		probe: async () => {
			throw new InboxError("ssh: connect to host example-host timed out");
		},
	});
	const err = await dispatch(store, { ...baseOpts, startupTimeout: 12 }, deps).then(
		() => null,
		(e) => e,
	);
	ok(err instanceof InboxError, `not InboxError: ${err}`);
	ok(err.message.includes("last probe error: ssh: connect to host example-host timed out"), err.message);
	strictEqual(deps.calls.register.length, 0);
});

await checkAsync("startup-timeout recovery prints the mux's own kill command: tmux, hc, and a remote tern", async () => {
	const cases = [
		{ mux: "tmux", host: undefined, launch: (argv) => argv[0] === "tmux" && argv.includes("new-session"), reply: "%31", kill: "tmux kill-session -t w-1" },
		{ mux: "hc", host: undefined, launch: (argv) => argv[0] === "hc" && argv[1] === "run", reply: '{"address":"t9"}', kill: "hc kill 't9'" },
		{ mux: "tern", host: "example-host", launch: (argv) => argv[0] === "ssh" && argv.at(-1).includes("'tern' 'new'"), reply: '{"block":5}', kill: "ssh example-host 'tern kill session w-1'" },
	];
	for (const c of cases) {
		const deps = fakeDeps({
			exec: async (argv) => (c.launch(argv) ? c.reply : ""),
			probe: async () => ({ agent_pid: 0, alive: true }),
		});
		const err = await dispatch(store, { ...baseOpts, mux: c.mux, host: c.host, startupTimeout: 12 }, deps).then(
			() => null,
			(e) => e,
		);
		ok(err instanceof InboxError && err.message.includes(c.kill), `${c.mux}: ${err?.message}`);
		strictEqual(deps.calls.register.length, 0);
	}
});

await checkAsync("a failed register after the agent is up names the pane and prints the kill and manual register lines", async () => {
	const deps = fakeDeps({
		exec: async (argv) => (argv.includes("new") ? '{"block":3}' : ""),
		probe: async () => ({ agent_pid: 5, alive: true }),
	});
	deps.register = async () => {
		throw new InboxError("no tern pane 3");
	};
	const err = await dispatch(store, baseOpts, deps).then(
		() => null,
		(e) => e,
	);
	ok(err instanceof InboxError && err.message.includes("registering w-1 failed: no tern pane 3"), String(err?.message));
	ok(err.message.includes("runs on tern pane 3") && err.message.includes("tern kill session w-1"), err.message);
	ok(err.message.includes("inbox agent add w-1 --mux tern --pane '3'"), err.message);
});

await checkAsync("a herdr second-step failure after the split names the pane and prints recovery; nothing registered", async () => {
	const deps = fakeDeps({
		exec: async (argv) => {
			if (argv.includes("split")) return '{"result":{"pane":{"pane_id":"w1-4"}}}';
			if (argv.includes("run")) throw new InboxError("herdr pane run failed: no such pane");
			return "";
		},
	});
	const err = await dispatch(store, { ...baseOpts, mux: "herdr" }, deps).then(
		() => null,
		(e) => e,
	);
	ok(err instanceof InboxError && err.message.includes("herdr pane run failed"), String(err?.message));
	ok(err.message.includes("runs on herdr pane w1-4") && err.message.includes("herdr pane close 'w1-4'"), err.message);
	ok(err.message.includes("inbox agent add w-1 --mux herdr --pane 'w1-4'"), err.message);
	strictEqual(deps.calls.register.length, 0);
});

await checkAsync("a launch that prints no pane id names the session to find and kill; nothing registered", async () => {
	const deps = fakeDeps({ exec: async (argv) => (argv.includes("new") ? "not json" : "") });
	const err = await dispatch(store, baseOpts, deps).then(
		() => null,
		(e) => e,
	);
	ok(err instanceof InboxError && err.message.includes("printed no pane id") && err.message.includes("without a pane id"), String(err?.message));
	strictEqual(deps.calls.register.length, 0);
});

await checkAsync("a remote host is wrapped in ssh on every exec", async () => {
	const deps = fakeDeps({
		exec: async (argv) => (argv[0] === "ssh" && argv.at(-1).includes("'tern' 'new'") ? '{"block":1}' : ""),
		probe: async () => ({ agent_pid: 1, alive: true }),
	});
	await dispatch(store, { ...baseOpts, host: "example-host" }, deps);
	for (const a of deps.calls.exec) strictEqual(a[0], "ssh");
	strictEqual(deps.calls.register[0].host, "example-host");
});

// Smoke: the real entrypoint, a fixture brief, dry run on three muxes; and an invalid brief.
const fixtureArgs = (mux) => ["--brief", FIXTURE_BRIEF, "--name", "smoke-" + mux, "--mux", mux, "--cwd", "/tmp/smoke-work", "--result", RESULT, "--row", "5", "--then", "smoke", "--dry-run"];
for (const mux of ["tern", "hc", "tmux"]) {
	check(`smoke: bin/dispatch --dry-run --mux ${mux} with the fixture brief exits 0`, () => {
		const r = spawnSync(join(pkg, "bin", "dispatch"), fixtureArgs(mux), { encoding: "utf8", env: { ...process.env, WAYNE_INBOX_DIR: process.env.WAYNE_INBOX_DIR, WAYNE_BOTS_DIR: process.env.WAYNE_BOTS_DIR } });
		strictEqual(r.status, 0, r.stderr);
		ok(r.stdout.includes("launch:"), r.stdout);
	});
}

check("smoke: bin/dispatch with an invalid brief exits 1 with Error: on stderr", () => {
	const r = spawnSync(join(pkg, "bin", "dispatch"), ["--brief", BAD, "--name", "w-1", "--mux", "tern", "--cwd", "/tmp/x", "--result", RESULT, "--row", "5", "--then", "t", "--template", TEMPLATE, "--dry-run"], { encoding: "utf8", env: { ...process.env, WAYNE_INBOX_DIR: process.env.WAYNE_INBOX_DIR, WAYNE_BOTS_DIR: process.env.WAYNE_BOTS_DIR } });
	strictEqual(r.status, 1);
	ok(r.stderr.startsWith("Error:"), r.stderr);
});

process.exit(failed === 0 ? 0 : 1);
