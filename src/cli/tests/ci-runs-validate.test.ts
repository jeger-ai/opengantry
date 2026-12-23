/**
 * MSN-0499: a pull request is judged by what `npm run validate` checks, which the publish job runs first. The MCP dogfood
 * script was in validate only, so a pull request broke it and the publish of 5.0.0-next.2 failed weeks later.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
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
