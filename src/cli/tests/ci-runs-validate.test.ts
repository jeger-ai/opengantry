/**
 * MSN-0499: a pull request is judged by what `npm run validate` checks, which the publish job runs first. The MCP dogfood
 * script was in validate only, so a pull request broke it and the publish of 5.0.0-next.2 failed weeks later.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { getRepoRoot } from "./test-git.js";

const read = (rel: string): string => fs.readFileSync(path.join(getRepoRoot(), rel), "utf8");

/** Steps of validate that no `run:` of the workflow names, and what runs them on a pull request instead. */
const ELSEWHERE: Record<string, string> = {
  "scripts/validate-mcp-dogfood.sh": "src/cli/tests/mcp-dogfood.test.ts, with the unit tests",
  "scripts/dev-validate-core.sh": "dev-validate.sh calls it; its own steps are compared here",
};

/** What a script starts, one entry per command: a file under scripts/, an npm script or a gantry command. */
function steps(rel: string): string[] {
  return read(rel).split("\n").flatMap((raw) => {
    const line = raw.trim().replace(/^\$\{?GANTRY[^ ]*\s|^"\$\{GANTRY\[@\]\}"\s/, "gantry ").replace("node dist/cli/index.js ", "gantry ");
    const script = /^(?:node |bash )?(?:\.\/)?(scripts\/[\w-]+\.(?:sh|mjs))/.exec(line);
    if (script) return [script[1]!];
    const npm = /^npm run ([\w:]+)/.exec(line);
    if (npm) return [`npm run ${npm[1]!}`];
    const gantry = /^gantry ((?:arch|ci) [\w-]+|doctor)/.exec(line);
    return gantry ? [`gantry ${gantry[1]!}`] : line.startsWith("node --import ./dist/cli/tests/") ? ["unit tests"] : [];
  });
}

interface Workflow {
  jobs: Record<string, { if?: string; steps: { if?: string; run?: string }[] }>;
}

/** The command lines a pull request runs: no comment, no job or step switched off or kept for other events. */
function pullRequestCommands(workflow: Workflow): string[] {
  const off = (condition: string | undefined): boolean => condition !== undefined && (/^\s*(\$\{\{\s*)?false\b/.test(String(condition)) || /event_name\s*==\s*'(?!pull_request')/.test(String(condition)));
  return Object.values(workflow.jobs)
    .filter((j) => !off(j.if))
    .flatMap((j) => j.steps.filter((s) => !off(s.if)).flatMap((s) => (s.run ?? "").split("\n")))
    .map((l) => l.trim().replace(/^node (?:\.gxt-base\/)?dist\/cli\/index\.js /, "gantry ").replace(/^\.\//, ""))
    .filter((l) => l !== "" && !l.startsWith("#"));
}

const missingSteps = (all: string[], workflow: Workflow): string[] => {
  const commands = pullRequestCommands(workflow);
  return all.filter((s) => !(s in ELSEWHERE) && !commands.some((c) => c.includes(s === "unit tests" ? "--test \"dist/cli/tests/**/*.test.js\"" : s)));
};

test("every step of npm run validate also runs on a pull request", () => {
  const workflow = YAML.parse(read(".github/workflows/gxt-validate.yml")) as Workflow;
  const all = [...new Set([...steps("scripts/dev-validate-core.sh"), ...steps("scripts/dev-validate.sh")])];
  assert.ok(all.length >= 14, `found only ${all.join(", ")}`);
  assert.deepEqual(missingSteps(all, workflow), [], "add the step to .github/workflows/gxt-validate.yml, or say in ELSEWHERE what runs it");
  assert.deepEqual(Object.keys(ELSEWHERE).filter((s) => !all.includes(s)), [], "an exception for a step validate no longer has");
  // A command that is commented out, or whose step or job does not run on a pull request, does not count.
  const step = Object.values(workflow.jobs).flatMap((j) => j.steps).find((s) => s.run?.includes("scripts/cli-callers-check.mjs"))!;
  const [run, condition] = [step.run!, step.if];
  step.run = run.replace("node scripts/cli-callers-check.mjs", "# node scripts/cli-callers-check.mjs");
  assert.deepEqual(missingSteps(all, workflow), ["scripts/cli-callers-check.mjs"]);
  step.run = run;
  for (const off of ["false", "${{ false }}", "github.event_name == 'push'"]) {
    step.if = off;
    assert.ok(missingSteps(all, workflow).includes("scripts/cli-callers-check.mjs"), off);
  }
  step.if = condition;
});

test("a mission branch is checked by its pull request only, so no skipped job shares a required check's name (MSN-0527)", () => {
  const { on, jobs } = YAML.parse(read(".github/workflows/gxt-validate.yml")) as { on: { push: { branches: string[] }; pull_request: unknown }; jobs: Workflow["jobs"] };
  assert.deepEqual(on.push.branches, ["main", "release/**"]);
  assert.ok("pull_request" in on);
  assert.equal(on.pull_request, null, "every pull request, whatever it changes: a required check that never starts blocks it for good");
  // The checks that the ruleset of main requires, with the Node lines of the two matrix jobs.
  assert.deepEqual(Object.keys(jobs).sort(), ["code_quality", "manifest", "mission_verify", "msn_commits", "npm_pack", "pr_governance"]);
  for (const name of ["manifest", "npm_pack"]) assert.deepEqual((jobs[name] as unknown as { strategy: { matrix: { node: string[] } } }).strategy.matrix.node, ["24.15", "24", "26"]);
});

test("npm run validate as a mission's gate ends: the run its mission step starts leaves that step out (#426, MSN-0525)", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "og-validate-"));
  const put = (rel: string, text: string): void => {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text, { mode: 0o755 });
  };
  put("scripts/dev-validate.sh", read("scripts/dev-validate.sh"));
  put("scripts/dev-validate-core.sh", "#!/usr/bin/env bash\necho core >> log\n");
  put("scripts/arch-net-sum.mjs", "");
  // `ci verify-missions` with a mission whose gate is the script itself; without the rule it stops at the fourth.
  put("dist/cli/index.js", `const fs = require("node:fs");
fs.appendFileSync("log", "missions\\n");
if (fs.readFileSync("log", "utf8").split("missions").length > 4) process.exit(9);
process.exit(require("node:child_process").spawnSync("./scripts/dev-validate.sh", ["HEAD"], { stdio: "inherit" }).status);
`);
  const git = (...args: string[]) => assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", ...args], { cwd: dir }).status, 0);
  git("init", "-q");
  git("commit", "-q", "--allow-empty", "-m", "x");
  // A marker from another commit, left over in the shell, switches nothing off.
  const env = { ...process.env, OG_DEV_VALIDATE_RUNNING: "1" };
  const r = spawnSync("./scripts/dev-validate.sh", ["HEAD"], { cwd: dir, encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(path.join(dir, "log"), "utf8").trim().split("\n"), ["core", "missions", "core"]);
  assert.deepEqual(r.stdout.match(/net lines, .*/g), ["net lines, no mission-verify", "net lines, mission-verify"]);
});
