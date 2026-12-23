/** `gantry admission capabilities` (MSN-0384): hidden, read-only, prints the full capability matrix. */
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { getRepoRoot } from "./test-git.js";
import { gitChildEnv } from "#git/git-env.js";
import { admissionCapabilityReport } from "#core/admission-capabilities.js";

const CLI = path.join(getRepoRoot(), "dist", "cli", "index.js");

function gantry(args: string[]): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(process.execPath, [CLI, ...args], { cwd: getRepoRoot(), encoding: "utf8", env: gitChildEnv() });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test("admission capabilities --json prints the core report: 105 cells, none prevention", () => {
  const r = gantry(["admission", "capabilities", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const report = JSON.parse(r.stdout) as { schema: string; rows: { level: string }[] };
  assert.deepEqual(report, admissionCapabilityReport());
  assert.equal(report.schema, "opengantry.admission-capabilities.v1");
  assert.equal(report.rows.length, 105);
  assert.ok(report.rows.every((row) => row.level !== "prevention"));
});

test("admission capabilities prints a summary line and one line per cell; the group is hidden from help", () => {
  const r = gantry(["admission", "capabilities"]);
  assert.equal(r.status, 0, r.stderr);
  const out = r.stdout + r.stderr;
  assert.match(out, /gantry admission capabilities: 105 cells \(prevention 0, /);
  assert.match(out, /ubuntu-26\.04-x64\/claude-code\/network\.connect: unsupported/);
  assert.doesNotMatch(gantry(["--help"]).stdout, /admission/);
});

test("admission probe is a hidden subcommand with --runtime, --diagnostic and --json (MSN-0391)", () => {
  const r = gantry(["admission", "probe", "--help"]);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /--runtime\b/);
  assert.match(r.stdout, /--diagnostic/);
  assert.match(r.stdout, /never proves a cell/);
  assert.match(r.stdout, /--strict-network/, "probes the --strict-network policy (MSN-0395)");
  assert.match(gantry(["admission", "--help"]).stdout, /probe/);
  assert.match(gantry(["admission", "capabilities", "--help"]).stdout, /--probe/);
  assert.match(gantry(["admission", "capabilities", "--help"]).stdout, /--strict-network/);
});

test("admission probe and capabilities take --via-launch: the canaries start through gantry admission launch (MSN-0396)", () => {
  const probe = gantry(["admission", "probe", "--help"]);
  assert.equal(probe.status, 0, probe.stderr);
  assert.match(probe.stdout, /--via-launch/);
  assert.match(probe.stdout, /gantry\s+admission\s+launch/);
  assert.match(gantry(["admission", "capabilities", "--help"]).stdout, /--via-launch/);
});
