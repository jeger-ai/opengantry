import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { isPathUnderRoot } from "#core/law.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { classifyScopePath, skillScopeLaw } from "#missions/scope-law.js";
import {
  appendContextRequest,
  formatContextRequestLine,
  stageExecutorLogIfRequested,
} from "#missions/context-request.js";
import { gitStagedNameOnly } from "#git/git-staged.js";
import {
  evaluateStagedTmvcGuard,
  formatStagedTmvcAdvisory,
} from "#missions/staged-tmvc-guard.js";
import { runContextRequest } from "../commands/context-request.js";
import { runTmvcGuard } from "../commands/tmvc-guard.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { copyMissionSchema, writeManifest } from "./test-fixtures.js";
import { runCommand } from "./test-shared.js";

function initGitRepo(dest: string): void {
  execSync("git init", { cwd: dest, stdio: "pipe" });
  execSync('git config user.email "test@example.com"', { cwd: dest, stdio: "pipe" });
  execSync('git config user.name "Test"', { cwd: dest, stdio: "pipe" });
}

function writeWave3Repo(dest: string, ogRoot: string): { missionRel: string } {
  copyMissionSchema(path.join(ogRoot, ".gitagent", "planner"), path.join(dest, ".gitagent", "planner"));
  writeManifest(dest, {
    gantry: {
      trust_threshold: "Tier-2",
      tmvc_roots: ["src/cli/"],
      forbidden_zones: [".gitagent/foreman/"],
    },
  });
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  const missionRel = ".gitagent/missions/wave3.yaml";
  fs.writeFileSync(
    path.join(dest, missionRel),
    `msn_id: MSN-0801
skill_key: gantry
gate_command: echo OK
gate_success_substring: OK
trace_rows: []
`,
    "utf8",
  );
  fs.writeFileSync(
    path.join(dest, ".gitagent", "missions", ".active-mission"),
    `${missionRel}\n`,
    "utf8",
  );
  fs.mkdirSync(path.join(dest, "src", "cli"), { recursive: true });
  return { missionRel };
}

const scopeManifest = {
  schema_version: "0.5.0",
  skills: { s: { trust_threshold: "Tier-1" as const, tmvc_roots: ["src/cli/"], forbidden_zones: [".gitagent/foreman/"] } },
  path_risks: {},
  risk_keywords: [],
};

test("scope-law: classify transport, inside, outside, forbidden; an unknown skill may change nothing", () => {
  const law = skillScopeLaw(scopeManifest, "s");
  assert.equal(classifyScopePath(law, "EXECUTOR_LOG.md"), "governance_transport");
  assert.equal(classifyScopePath(law, ".gitagent/missions/.active-mission"), "governance_transport");
  assert.equal(classifyScopePath(law, "src/cli/lib/foo.ts"), "inside_tmvc");
  assert.equal(classifyScopePath(law, "README.md"), "outside_tmvc");
  assert.equal(classifyScopePath(law, ".gitagent/foreman/MANIFEST.json"), "forbidden_zone");
  assert.equal(classifyScopePath(law, ".gitagent/planner/RULES.md"), "outside_tmvc", "a protected path outside the roots is outside");
  assert.equal(classifyScopePath(skillScopeLaw(scopeManifest, "nope"), "src/cli/lib/foo.ts"), "outside_tmvc");
});

test("tmvc-path: isPathUnderRoot", () => {
  assert.equal(isPathUnderRoot("src/cli/lib/x.ts", "src/cli/"), true);
  assert.equal(isPathUnderRoot("src/core/x.ts", "src/cli/"), false);
});

test("context-request: format and append scaffold", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-ctx-req-"));
  const logPath = path.join(dest, "EXECUTOR_LOG.md");
  const line = formatContextRequestLine({
    status: "PENDING",
    paths: ["docs/FOO.md"],
    reason: "doc sync",
    proposed: ["docs/FOO.md"],
    msnId: "MSN-0801",
  });
  assert.match(line, /Context Request PENDING/);
  assert.match(line, /`docs\/FOO\.md`/);
  await runTest(appendContextRequest({
    executorLogPath: logPath,
    entry: { status: "PENDING", paths: ["docs/FOO.md"], reason: "doc sync" },
  }), PlatformLive);
  const body = fs.readFileSync(logPath, "utf8");
  assert.match(body, /Context Request PENDING/);
});

test("staged-tmvc-guard: governance files never violate", async () => {
  const ogRoot = process.cwd();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-guard-gov-"));
  initGitRepo(dest);
  writeWave3Repo(dest, ogRoot);
  fs.writeFileSync(path.join(dest, "EXECUTOR_LOG.md"), "# EXECUTOR_LOG\n", "utf8");
  fs.writeFileSync(path.join(dest, "README.md"), "# readme\n", "utf8");
  execSync("git add EXECUTOR_LOG.md README.md", { cwd: dest, stdio: "pipe" });

  const manifest = await runTest(loadManifestEffect(dest), PlatformLive);
  const result = await runTest(evaluateStagedTmvcGuard({
    repoRoot: dest,
    manifest,
    skillKey: "gantry",
  }), PlatformLive);
  assert.equal(result.violations.length, 1);
  assert.equal(result.violations[0]!.path, "README.md");
  assert.equal((await runTest(gitStagedNameOnly(dest), PlatformLive)).length, 2);
});

/** Names git quotes unless it is asked with -z. */
const ODD_NAMES = ["plain.ts", "prüfung.ts", 'a"b.ts', "a\tb.ts", " lead.ts"];

test("staged-tmvc-guard: a file is judged by its name as it is: umlaut, quote, tab (MSN-0525)", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-guard-names-"));
  initGitRepo(dest);
  writeWave3Repo(dest, process.cwd());
  const put = (rel: string): void => {
    fs.mkdirSync(path.dirname(path.join(dest, rel)), { recursive: true });
    fs.writeFileSync(path.join(dest, rel), "export {};\n");
  };
  const allowed = ODD_NAMES.map((n) => `src/cli/${n}`);
  const forbidden = ODD_NAMES.map((n) => `.gitagent/foreman/${n}`);
  const outside = "prüfung.md";
  [...allowed, ...forbidden, outside].forEach(put);
  execSync("git add src .gitagent/foreman/*.ts prüfung.md", { cwd: dest, stdio: "pipe" });
  const manifest = await runTest(loadManifestEffect(dest), PlatformLive);
  const { violations, stagedPaths } = await runTest(evaluateStagedTmvcGuard({ repoRoot: dest, manifest, skillKey: "gantry" }), PlatformLive);
  assert.deepEqual([...stagedPaths].sort(), [...allowed, ...forbidden, outside].sort());
  const of = (kind: string): string[] => violations.filter((v) => v.classification === kind).map((v) => v.path).sort();
  assert.deepEqual(of("forbidden_zone"), [...forbidden].sort());
  assert.deepEqual(of("outside_tmvc"), [outside]);
});

test("staged-tmvc-guard: advisory formatting", () => {
  const lines = formatStagedTmvcAdvisory({
    ok: false,
    skipped: false,
    violations: [{ path: "README.md", classification: "outside_tmvc" }],
    stagedPaths: ["README.md"],
    tmvcRoots: ["src/cli/"],
    forbiddenZones: [],
  });
  assert.match(lines.join("\n"), /OUTSIDE_TMVC/);
  assert.match(lines.join("\n"), /Effective TMVC roots: src\/cli\//);
  assert.match(lines.join("\n"), /Unstage those paths, or pin the mission/);
});

test("runTmvcGuard: advisory exits 0 with stderr warnings", async () => {
  const ogRoot = process.cwd();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-guard-cli-"));
  initGitRepo(dest);
  writeWave3Repo(dest, ogRoot);
  fs.writeFileSync(path.join(dest, "README.md"), "# x\n", "utf8");
  execSync("git add README.md", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  const chunks: string[] = [];
  const origErr = console.error;
  console.error = (...args: unknown[]) => {
    chunks.push(args.map(String).join(" "));
  };
  process.chdir(dest);
  process.exitCode = undefined;
  try {
    await runCommand(runTmvcGuard({ mission: ".gitagent/missions/wave3.yaml" }));
    assert.equal(process.exitCode, undefined);
    const errText = chunks.join("\n");
    assert.match(errText, /tmvc guard/);
  } finally {
    console.error = origErr;
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("runTmvcGuard: strict mode blocks", async () => {
  const ogRoot = process.cwd();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-guard-strict-"));
  initGitRepo(dest);
  writeWave3Repo(dest, ogRoot);
  fs.writeFileSync(path.join(dest, "README.md"), "# x\n", "utf8");
  execSync("git add README.md", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  process.exitCode = undefined;
  try {
    await runCommand(runTmvcGuard({ mission: ".gitagent/missions/wave3.yaml", strict: true }));
    assert.equal(process.exitCode, 1);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("runContextRequest: requires reason and mission", async () => {
  const ogRoot = process.cwd();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-ctx-cli-"));
  initGitRepo(dest);
  writeWave3Repo(dest, ogRoot);

  const prevCwd = process.cwd();
  process.chdir(dest);
  process.exitCode = undefined;
  try {
    await runCommand(runContextRequest({ paths: ["README.md"], reason: "" }));
    assert.equal(process.exitCode, 2);
    process.exitCode = undefined;
    fs.unlinkSync(path.join(dest, ".gitagent", "missions", ".active-mission"));
    await runCommand(runContextRequest({ paths: ["README.md"], reason: "need docs" }));
    assert.equal(process.exitCode, 2);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("runContextRequest: --stage-worker-log stages only when opted in", async () => {
  const ogRoot = process.cwd();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-ctx-stage-"));
  initGitRepo(dest);
  writeWave3Repo(dest, ogRoot);

  const prevCwd = process.cwd();
  process.chdir(dest);
  process.exitCode = undefined;
  try {
    await runCommand(runContextRequest({
      paths: ["README.md"],
      reason: "doc update",
      mission: ".gitagent/missions/wave3.yaml",
    }));
    assert.equal(process.exitCode, undefined);
    const stagedDefault = execSync("git diff --cached --name-only", {
      cwd: dest,
      encoding: "utf8",
    }).trim();
    assert.equal(stagedDefault, "");

    await runCommand(runContextRequest({
      paths: ["docs/X.md"],
      reason: "more docs",
      mission: ".gitagent/missions/wave3.yaml",
      stageExecutorLog: true,
    }));
    const stagedOptIn = execSync("git diff --cached --name-only", {
      cwd: dest,
      encoding: "utf8",
    }).trim();
    assert.equal(stagedOptIn, "EXECUTOR_LOG.md");
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("stageExecutorLogIfRequested: no stage by default", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-ctx-nostage-"));
  initGitRepo(dest);
  const logPath = path.join(dest, "EXECUTOR_LOG.md");
  fs.writeFileSync(logPath, "# log\n", "utf8");
  const r = await runTest(stageExecutorLogIfRequested(dest, logPath, false), PlatformLive);
  assert.equal(r.staged, false);
});
