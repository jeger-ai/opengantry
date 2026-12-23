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

test("every step of npm run validate also runs on a pull request", () => {
  const jobs = Object.values((YAML.parse(read(".github/workflows/gxt-validate.yml")) as { jobs: Record<string, { steps: { run?: string }[] }> }).jobs);
  const runs = jobs.flatMap((j) => j.steps.map((s) => s.run ?? "")).join("\n").replaceAll(/node (?:\.gxt-base\/)?dist\/cli\/index\.js /g, "gantry ");
  const all = [...new Set([...steps("scripts/dev-validate-core.sh"), ...steps("scripts/dev-validate.sh")])];
  assert.ok(all.length >= 14, `found only ${all.join(", ")}`);
  const missing = all.filter((s) => !(s in ELSEWHERE) && !runs.includes(s === "unit tests" ? "--test \"dist/cli/tests/**/*.test.js\"" : s));
  assert.deepEqual(missing, [], "add the step to .github/workflows/gxt-validate.yml, or say in ELSEWHERE what runs it");
  assert.deepEqual(Object.keys(ELSEWHERE).filter((s) => !all.includes(s)), [], "an exception for a step validate no longer has");
});
