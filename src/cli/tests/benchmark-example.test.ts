/**
 * MSN-0493 (#400 S6.6): examples/benchmark-agent calls gantry through every step of a mission (init, interrogate,
 * legislate, verify --record). docs/start/first-mission.md sends readers there, and it had not run since 4.0.
 */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { gitChildEnv } from "#git/git-env.js";
import { getRepoRoot } from "./test-git.js";

test("the benchmark example runs a mission from init to a run record", () => {
  // The mission's gate is itself `node --test`; with this run's context it would report to this run instead of printing.
  const { NODE_TEST_CONTEXT: _context, ...env } = gitChildEnv();
  const r = spawnSync(process.execPath, [path.join(getRepoRoot(), "examples", "benchmark-agent", "run-benchmark.mjs"), "--json"], { cwd: getRepoRoot(), encoding: "utf8", env });
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout) as { schema_version: number; phases: { raw_script: { exit_code: number }; gantry: { verify_ms: number; loc: number } }; mission_file: string };
  assert.equal(report.schema_version, 3);
  assert.equal(report.phases.raw_script.exit_code, 0);
  assert.ok(report.phases.gantry.verify_ms > 0 && report.phases.gantry.loc > 0);
  assert.match(report.mission_file, /^\.gitagent\/missions\/MSN-0999\..+\.yaml$/);
});
