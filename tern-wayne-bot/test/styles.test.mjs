import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import test from "node:test";
import { REPO_ROOT } from "./helpers.mjs";

test("plugin.toml lists board.css as a style sheet", () => {
	const toml = fs.readFileSync(path.join(REPO_ROOT, "plugin.toml"), "utf8");
	assert.match(toml, /^styles = \["board\.css"\]$/m);
});

test("board.css has no url() and scopes block and widget rules", () => {
	const css = fs.readFileSync(path.join(REPO_ROOT, "board.css"), "utf8");
	assert.equal(css.includes("url("), false);
	assert.ok(css.includes("[data-surface='plugin.tern-wayne-bot.board']"));
	assert.ok(css.includes("#widgetbar .wg[data-widget='tern-wayne-bot/board']"));
});

test("list and monitor value columns size to the status word", () => {
	const css = fs.readFileSync(path.join(REPO_ROOT, "board.css"), "utf8");
	const item = css.match(
		/\.sf-layer\[data-surface='plugin\.tern-wayne-bot\.board'\] \[data-role='twb\.mon'\] \.sf-item\s*\{([^}]*)\}/,
	);
	assert.ok(item, "list and monitor items share one grid rule");
	assert.match(item[1], /grid-template-columns:\s*auto\s+minmax\(0,\s*1fr\)\s+max-content/);
	const value = css.match(
		/\.sf-layer\[data-surface='plugin\.tern-wayne-bot\.board'\] \[data-role='twb\.mon'\] \.sf-item-value\s*\{([^}]*)\}/,
	);
	assert.ok(value, "list and monitor values share one rule");
	assert.match(value[1], /max-width:\s*none/);
	assert.match(value[1], /overflow:\s*visible/);
});

test("board.css is flat: no rule is nested inside another", () => {
	const css = fs.readFileSync(path.join(REPO_ROOT, "board.css"), "utf8");
	let depth = 0;
	for (const line of css.split("\n")) {
		const code = line.replace(/\/\*.*?\*\//g, "");
		if (code.includes("{")) {
			assert.equal(depth, 0, `nested rule: ${line.trim()}`);
			depth += 1;
		}
		if (code.includes("}")) depth -= 1;
	}
	assert.equal(depth, 0, "unbalanced braces");
});

test("widget pill is pushed to the right end of the bar", () => {
	const css = fs.readFileSync(path.join(REPO_ROOT, "board.css"), "utf8");
	const pill = css.match(
		/#widgetbar \.wg\[data-widget='tern-wayne-bot\/board'\]\s*\{([^}]*)\}/,
	);
	assert.ok(pill, "widget pill rule is present");
	assert.match(pill[1], /margin-left:\s*auto/);
	assert.match(pill[1], /margin-inline-start:\s*auto/);
	assert.match(pill[1], /border-radius:\s*999px/);
});

test("needs-you rows have a 3px warn left edge preserved on hover and selection", () => {
	const css = fs.readFileSync(path.join(REPO_ROOT, "board.css"), "utf8");
	assert.match(css, /\[data-mark='needs-you'\]/);
	assert.match(css, /\.sf-item\.sel\[data-mark='needs-you'\]/);
	assert.match(css, /border-left:\s*3px solid var\(--warn\)/);
});
