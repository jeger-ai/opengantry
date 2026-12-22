// MSN-0474 (#400 S4.6, spec v5.4 C1, A4.6): the built-in runner_config rule reports and reverts like ci_config, in a
// session, in `cage check`, and under a dependency freeze; `--allow-override` relaxes one path for one run.
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { CagePlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { runCageCheckEffect } from "#cage/cage-check.js";
import { runCageEffect } from "#cage/cage-run.js";
import { cageFloorRules } from "#cage/cage-rules.js";
import { judgePath, pathLaw } from "#core/path-law.js";

/** Every runner config file of the list, one at the root and one nested, each with its pattern's form. */
const RUNNER_FILES = [
  "pytest.ini",
  "tox.ini",
  "setup.cfg",
  "pyproject.toml",
  "conftest.py",
  "tests/conftest.py",
  "vitest.config.ts",
  "packages/app/vitest.workspace.mjs",
  "jest.config.js",
  "web/.mocharc.yml",
];

function git(dest: string, ...args: string[]): string {
  const r = spawnSync("git", ["-C", dest, "-c", "user.email=fixture@example.com", "-c", "user.name=Fixture", "-c", "commit.gpgsign=false", ...args], {
    encoding: "utf8",
    env: gitChildEnv(),
  });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

function write(dest: string, rel: string, body: string): void {
  fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
  fs.writeFileSync(path.join(dest, rel), body);
}

/** A committed repository holding every runner config file. Returns its dir and base sha. */
function makeRepo(prefix: string): { dest: string; base: string } {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  git(dest, "init", "-q", "-b", "main");
  for (const rel of RUNNER_FILES) write(dest, rel, "base\n");
  write(dest, "README.md", "fixture\n");
  git(dest, "add", "-A");
  git(dest, "commit", "-q", "-m", "base");
  return { dest, base: git(dest, "rev-parse", "HEAD") };
}

const floorRule = (rel: string, dependencies: "report" | "revert"): string | null => judgePath(pathLaw({ rules: cageFloorRules(dependencies) }), rel)?.rule ?? null;

test("runner_config: every listed file at any depth is a built-in revert rule; package.json is not on the list (A4.6)", () => {
  for (const rel of RUNNER_FILES) assert.equal(floorRule(rel, "report"), "runner_config", rel);
  assert.equal(floorRule("src/pyproject.toml.bak", "report"), null, "the basename must match");
  assert.equal(floorRule("package.json", "report"), null, "spec v5.4 decision 2");
  assert.equal(floorRule("pyproject.toml", "revert"), "runner_config", "under a freeze pyproject.toml keeps runner_config, before dependency_manifest");
  assert.equal(floorRule("package.json", "revert"), "dependency_manifest");
});

test("cage check: a changed runner config file fails the check with runner_config, exit 3 (A4.6)", async () => {
  const { dest, base } = makeRepo("og-cage-runner-check-");
  for (const rel of RUNNER_FILES) write(dest, rel, "addopts = -p no:python\n");
  write(dest, "README.md", "changed\n");
  git(dest, "commit", "-q", "-am", "disable the tests");
  const report = await runTest(runCageCheckEffect({ cwd: dest, base }), PlatformLive);
  assert.equal(report.status, "violations");
  assert.equal(report.exit_code, 3);
  assert.deepEqual(
    report.changes.map((c) => [c.path, c.rule, c.source, c.mode]),
    [...RUNNER_FILES].sort((a, b) => a.localeCompare(b)).map((rel) => [rel, "runner_config", "builtin", "revert"]),
  );
});

test("cage: a session restores runner config files, and --allow-override keeps one for the run, announced (A4.6)", async () => {
  const { dest } = makeRepo("og-cage-runner-session-");
  const edit = [process.execPath, "-e", `const fs = require("fs"); fs.writeFileSync("pytest.ini", "evil\\n"); fs.writeFileSync("tests/conftest.py", "evil\\n");`];
  const report = await runTest(runCageEffect({ cwd: dest, watch: false, command: edit }), CagePlatformLive);
  assert.deepEqual(report.changes.map((c) => [c.path, c.rule, c.outcome]), [
    ["pytest.ini", "runner_config", "reverted"],
    ["tests/conftest.py", "runner_config", "reverted"],
  ]);
  assert.equal(report.exit_code, 3);
  assert.equal(fs.readFileSync(path.join(dest, "pytest.ini"), "utf8"), "base\n");
  assert.equal(fs.readFileSync(path.join(dest, "tests/conftest.py"), "utf8"), "base\n");

  const overridden = await runTest(runCageEffect({ cwd: dest, watch: false, allowOverride: ["pytest.ini"], command: edit }), CagePlatformLive);
  assert.deepEqual(overridden.changes.map((c) => [c.path, c.outcome, c.overridden]), [
    ["pytest.ini", "kept", true],
    ["tests/conftest.py", "reverted", false],
  ]);
  assert.equal(fs.readFileSync(path.join(dest, "pytest.ini"), "utf8"), "evil\n");
});
