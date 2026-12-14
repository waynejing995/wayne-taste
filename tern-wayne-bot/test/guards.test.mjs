import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import test from "node:test";
import { REPO_ROOT, SEED_SH } from "./helpers.mjs";

const SHOTS_SH = path.join(REPO_ROOT, "scripts", "shots.sh");

function makeRepoTemp() {
	return fs.mkdtempSync(path.join(REPO_ROOT, ".tmp-guards-"));
}

function makeTmpDir() {
	return fs.mkdtempSync(path.join(os.tmpdir(), "twb-guards-"));
}

function runScript(scriptPath, args, extraEnv = {}) {
	return spawnSync(scriptPath, args, {
		env: { ...process.env, ...extraEnv },
		encoding: "utf8",
	});
}

test("seed.sh refuses non-/tmp roots in every mode without mutating sentinel outside /tmp", () => {
	const repoTmp = makeRepoTemp();
	const sentinel = path.join(repoTmp, "sentinel-root");
	fs.mkdirSync(sentinel, { recursive: true });
	const keepFile = path.join(sentinel, "keep.txt");
	fs.writeFileSync(keepFile, "untouched\n");

	const varTmpExisted = fs.existsSync("/var/tmp/x");
	try {
		const modes = [
			(target) => ({ args: ["--bots", target], env: {} }),
			(target) => ({ args: ["--board", target], env: {} }),
			(target) => ({ args: ["--v1", target], env: {} }),
			(target) => ({ args: ["--v2", target], env: {} }),
			(target) => ({ args: [target], env: {} }),
			(target) => ({ args: [], env: { TWB_SEED_ROOT: target } }),
		];

		for (const build of modes) {
			for (const badPath of [sentinel, "/var/tmp/x", "/tmp", "/tmp/", "/tmp/../etc"]) {
				const { args, env } = build(badPath);
				const res = runScript(SEED_SH, args, env);
				assert.notEqual(res.status, 0, `expected non-zero exit for seed.sh ${args.join(" ")} (${badPath})`);
			}
		}

		assert.equal(fs.readFileSync(keepFile, "utf8"), "untouched\n");
		assert.equal(fs.existsSync(path.join(sentinel, "bots")), false);
		assert.equal(fs.existsSync(path.join(sentinel, "peers")), false);
		assert.equal(fs.existsSync("/var/tmp/x"), varTmpExisted);
	} finally {
		fs.rmSync(repoTmp, { recursive: true, force: true });
	}
});

test("seed.sh refuses symlinks resolving outside /tmp in every mode", () => {
	const repoTmp = makeRepoTemp();
	const outsideBots = path.join(repoTmp, "outside-bots");
	const outsidePeers = path.join(repoTmp, "outside-peers");
	const outsideDb = path.join(repoTmp, "outside-db.sqlite");
	fs.mkdirSync(outsideBots, { recursive: true });
	fs.mkdirSync(outsidePeers, { recursive: true });
	const keepFile = path.join(outsideBots, "keep.txt");
	const keepDb = path.join(outsideBots, "wayne-bot.sqlite");
	fs.writeFileSync(keepFile, "keep-bots\n");
	fs.writeFileSync(keepDb, "keep-db\n");
	fs.writeFileSync(outsideDb, "keep-direct-db\n");

	const tmpRoot = makeTmpDir();
	const tmpDirectLink = `${tmpRoot}-direct-link`;
	const tmpPeersRoot = makeTmpDir();
	const tmpDbRoot = makeTmpDir();
	try {
		fs.symlinkSync(outsideBots, path.join(tmpRoot, "bots"));
		fs.symlinkSync(outsideBots, tmpDirectLink);
		fs.symlinkSync(outsidePeers, path.join(tmpPeersRoot, "peers"));
		fs.mkdirSync(path.join(tmpDbRoot, "bots"), { recursive: true });
		fs.symlinkSync(outsideDb, path.join(tmpDbRoot, "bots", "wayne-bot.sqlite"));

		for (const args of [
			["--bots", tmpRoot],
			["--board", tmpRoot],
			["--v1", tmpRoot],
			["--v2", tmpRoot],
			[tmpRoot],
			["--bots", tmpDirectLink],
			["--bots", tmpPeersRoot],
			["--v1", tmpDbRoot],
			["--v2", tmpDbRoot],
		]) {
			const res = runScript(SEED_SH, args);
			assert.notEqual(res.status, 0, `expected non-zero exit for seed.sh ${args.join(" ")}`);
		}

		assert.equal(fs.readFileSync(keepFile, "utf8"), "keep-bots\n");
		assert.equal(fs.readFileSync(keepDb, "utf8"), "keep-db\n");
		assert.equal(fs.readFileSync(outsideDb, "utf8"), "keep-direct-db\n");
		assert.equal(fs.existsSync(path.join(outsideBots, "atlas")), false);
		assert.equal(fs.existsSync(path.join(outsidePeers, "atlas.json")), false);
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
		fs.rmSync(tmpDirectLink, { force: true });
		fs.rmSync(tmpPeersRoot, { recursive: true, force: true });
		fs.rmSync(tmpDbRoot, { recursive: true, force: true });
		fs.rmSync(repoTmp, { recursive: true, force: true });
	}
});

test("shots.sh guard refuses sentinel outside /tmp without touching it or Xvfb", () => {
	const repoTmp = makeRepoTemp();
	const sentinel = path.join(repoTmp, "shots-sentinel");
	const outDir = path.join(repoTmp, "out-unused");
	fs.mkdirSync(sentinel, { recursive: true });
	const keepFile = path.join(sentinel, "keep.txt");
	fs.writeFileSync(keepFile, "untouched\n");

	try {
		const res = runScript(SHOTS_SH, [outDir], { TWB_E2E_ROOT: sentinel });
		assert.notEqual(res.status, 0, "expected non-zero exit for sentinel TWB_E2E_ROOT");
		assert.equal(fs.readFileSync(keepFile, "utf8"), "untouched\n");
		assert.equal(fs.existsSync(path.join(sentinel, "config")), false);
		assert.equal(fs.existsSync(outDir), false);
	} finally {
		fs.rmSync(repoTmp, { recursive: true, force: true });
	}
});

test("shots.sh guard refuses /etc, /var/tmp/x, /tmp, /tmp/../etc without Xvfb", () => {
	const repoTmp = makeRepoTemp();
	const outDir = path.join(repoTmp, "out-unused");
	const varTmpExisted = fs.existsSync("/var/tmp/x");

	try {
		for (const badRoot of ["/etc", "/var/tmp/x", "/tmp", "/tmp/", "/tmp/../etc"]) {
			const res = runScript(SHOTS_SH, [outDir], { TWB_E2E_ROOT: badRoot });
			assert.notEqual(res.status, 0, `expected non-zero exit for TWB_E2E_ROOT=${badRoot}`);
			assert.equal(fs.existsSync(outDir), false, `OUT should not be created for ${badRoot}`);
		}
		assert.equal(fs.existsSync("/var/tmp/x"), varTmpExisted);
	} finally {
		fs.rmSync(repoTmp, { recursive: true, force: true });
	}
});

test("shots.sh guard refuses /tmp/x/bots symlink pointing outside /tmp without rm", () => {
	const repoTmp = makeRepoTemp();
	const outsideBots = path.join(repoTmp, "outside-bots");
	const outDir = path.join(repoTmp, "out-unused");
	fs.mkdirSync(outsideBots, { recursive: true });
	const keepFile = path.join(outsideBots, "keep.txt");
	const keepDb = path.join(outsideBots, "wayne-bot.sqlite");
	fs.writeFileSync(keepFile, "keep-shots-bots\n");
	fs.writeFileSync(keepDb, "keep-shots-db\n");

	const tmpRoot = makeTmpDir();
	const tmpDirectLink = `${tmpRoot}-direct-link`;
	try {
		fs.symlinkSync(outsideBots, path.join(tmpRoot, "bots"));
		fs.symlinkSync(outsideBots, tmpDirectLink);

		for (const root of [tmpRoot, tmpDirectLink]) {
			const res = runScript(SHOTS_SH, [outDir], { TWB_E2E_ROOT: root });
			assert.notEqual(res.status, 0, `expected non-zero exit for TWB_E2E_ROOT=${root}`);
		}

		assert.equal(fs.readFileSync(keepFile, "utf8"), "keep-shots-bots\n");
		assert.equal(fs.readFileSync(keepDb, "utf8"), "keep-shots-db\n");
		assert.equal(fs.existsSync(path.join(tmpRoot, "config")), false);
		assert.equal(fs.existsSync(outDir), false);
	} finally {
		fs.rmSync(tmpRoot, { recursive: true, force: true });
		fs.rmSync(tmpDirectLink, { force: true });
		fs.rmSync(repoTmp, { recursive: true, force: true });
	}
});
