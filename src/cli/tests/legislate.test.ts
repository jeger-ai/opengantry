import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { runLegislate } from "../flows/legislate.js";
import { getRepoRoot } from "./test-git.js";
import { execSync } from "node:child_process";
import { findForbiddenZoneHits } from "#missions/legislate/legislate-forbidden-zone.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { stableFindingId } from "#core/interrogation.js";
import { echoOkInterrogation } from "./test-fixtures.js";
test("legislate: writes next YAML mission under .gitagent/missions/", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  fs.writeFileSync(
    path.join(dest, ".gitagent", "missions", "prior.yaml"),
    `msn_id: MSN-0988
skill_key: gantry
gate_command: "echo OK"
gate_success_substring: "OK"
trace_rows: []
`,
    "utf8",
  );
  execSync("git init", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    const result = await runTest(runLegislate({
      intent: "Add gantry verify helper",
      msn: "MSN-0989",
      skillKey: "gantry",
      gateCommand: "echo OK",
      gateSuccessSubstring: "OK",
      interrogation: echoOkInterrogation(),
    }), PlatformLive);
    assert.equal(result.ok, true);
    assert.equal(process.exitCode, undefined);
    const files = fs.readdirSync(path.join(dest, ".gitagent", "missions"));
    assert.ok(files.some((f) => f.startsWith("MSN-0989.") && f.endsWith(".yaml")));
    const created = fs
      .readdirSync(path.join(dest, ".gitagent", "missions"))
      .find((f) => f.startsWith("MSN-0989.") && f.endsWith(".yaml"))!;
    const body = fs.readFileSync(path.join(dest, ".gitagent", "missions", created), "utf8");
    assert.ok(body.includes("msn_id: MSN-0989") || body.includes("MSN-0989"));
    assert.ok(body.includes("skill_key: gantry"));
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});


test("legislate: triage escalation exits 2 without --skill-key", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-ex-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  execSync("git init", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    const result = await runTest(runLegislate({ intent: "refactor all security-critical paths everywhere", msn: "MSN-4444" }), PlatformLive);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.exitCode, 2);
    assert.equal(process.exitCode, undefined);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});


test("legislate: rejects missing msn", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-no-msn-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  execSync("git init", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    const result = await runTest(runLegislate({ intent: "ui adjust spacing", skillKey: "gantry" }), PlatformLive);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.exitCode, 2);
    assert.equal(process.exitCode, undefined);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});


test("legislate: rejects malformed msn", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-bad-msn-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  execSync("git init", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    const result = await runTest(runLegislate({
      intent: "ui adjust spacing",
      msn: "msn-0043",
      skillKey: "gantry",
    }), PlatformLive);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.exitCode, 2);
    assert.equal(process.exitCode, undefined);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});


test("legislate: duplicate msn fails closed by default", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-dupe-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  const missionsDir = path.join(dest, ".gitagent", "missions");
  fs.mkdirSync(missionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(missionsDir, "existing.yaml"),
    "msn_id: MSN-0999\nskill_key: gantry\ngate_command: echo OK\ngate_success_substring: OK\ntrace_rows: []\n",
    "utf8",
  );
  execSync("git init", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    const result = await runTest(runLegislate({
      intent: "ui adjust spacing",
      msn: "MSN-0999",
      skillKey: "gantry",
    }), PlatformLive);
    assert.equal(result.ok, false);
    if (!result.ok) assert.equal(result.exitCode, 2);
    assert.equal(process.exitCode, undefined);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});


test("legislate: --allow-duplicate permits duplicate msn", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-dupe-allow-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  const missionsDir = path.join(dest, ".gitagent", "missions");
  fs.mkdirSync(missionsDir, { recursive: true });
  fs.writeFileSync(
    path.join(missionsDir, "existing.yaml"),
    "msn_id: MSN-0999\nskill_key: gantry\ngate_command: echo OK\ngate_success_substring: OK\ntrace_rows: []\n",
    "utf8",
  );
  execSync("git init", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    const result = await runTest(runLegislate({
      intent: "gantry add hover state duplicate",
      msn: "MSN-0999",
      skillKey: "gantry",
      allowDuplicate: true,
      gateCommand: "echo OK",
      gateSuccessSubstring: "OK",
      interrogation: echoOkInterrogation(),
    }), PlatformLive);
    assert.equal(result.ok, true);
    assert.equal(process.exitCode, undefined);
    const files = fs.readdirSync(missionsDir);
    assert.ok(files.some((f) => f !== "existing.yaml" && f.startsWith("MSN-0999.") && f.endsWith(".yaml")));
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("legislate: writes no trace rows; the run record judges the mission (MSN-0508)", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-pending-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  execSync("git init", { cwd: dest, stdio: "pipe" });

  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    await runTest(runLegislate({
      intent: "gantry tweak padding",
      msn: "MSN-0777",
      skillKey: "gantry",
      gateCommand: "echo OK",
      gateSuccessSubstring: "OK",
      interrogation: echoOkInterrogation(),
    }), PlatformLive);
    const created = fs
      .readdirSync(path.join(dest, ".gitagent", "missions"))
      .find((f) => f.startsWith("MSN-0777.") && f.endsWith(".yaml"))!;
    const body = fs.readFileSync(path.join(dest, ".gitagent", "missions", created), "utf8");
    assert.match(body, /^trace_rows: \[\]/m);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("legislate: --gate-command preserves spaces in complex command", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-gate-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  execSync("git init", { cwd: dest, stdio: "pipe" });

  const gateCmd = "npm run test:ui -- --watchAll=false";
  const findingId = stableFindingId("missing_test_criteria", `gate:${gateCmd}`);
  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    await runTest(runLegislate({
      intent: "gantry ui timeline card padding",
      msn: "MSN-0778",
      skillKey: "gantry",
      gateCommand: gateCmd,
      gateSuccessSubstring: "Tests:",
      interrogation: {
        source: "operator_file",
        rows: [
          {
            finding_id: findingId,
            kind: "missing_test_criteria",
            question: "Gate not allowlisted",
            hypothesis: "Custom ui test gate authorized for this mission",
            operator_answer: "Authorized for legislate gate spacing test.",
          },
        ],
      },
    }), PlatformLive);
    const created = fs
      .readdirSync(path.join(dest, ".gitagent", "missions"))
      .find((f) => f.startsWith("MSN-0778.") && f.endsWith(".yaml"))!;
    const body = fs.readFileSync(path.join(dest, ".gitagent", "missions", created), "utf8");
    assert.ok(body.includes(gateCmd));
    assert.ok(body.includes("Tests:"));
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

test("findForbiddenZoneHits: flags intent paths in skill forbidden_zones", async () => {
  const manifest = await runTest(loadManifestEffect(getRepoRoot()), PlatformLive);
  const hits = findForbiddenZoneHits(
    manifest,
    "gantry",
    "update .gitagent/planner/RULES.md for legislate flow",
  );
  assert.ok(hits.some((z) => z.includes("RULES.md")));
});

async function legislateWithAdapter(tag: string, gateAdapter: "generic" | "eslint" | "tsc" | undefined): Promise<string> {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), `og-leg-adapter-${tag}-`));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  execSync("git init", { cwd: dest, stdio: "pipe" });
  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    const result = await runTest(runLegislate({
      intent: "gantry lint gate with adapter",
      msn: "MSN-0778",
      skillKey: "gantry",
      gateCommand: "echo OK",
      gateSuccessSubstring: "OK",
      gateAdapter,
      interrogation: echoOkInterrogation(),
      silent: true,
    }), PlatformLive);
    assert.equal(result.ok, true);
    const created = fs
      .readdirSync(path.join(dest, ".gitagent", "missions"))
      .find((f) => f.startsWith("MSN-0778.") && f.endsWith(".yaml"))!;
    return fs.readFileSync(path.join(dest, ".gitagent", "missions", created), "utf8");
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
}

test("legislate: --gate-adapter eslint lands in mission YAML", async () => {
  const body = await legislateWithAdapter("eslint", "eslint");
  assert.ok(body.includes("gate_adapter: eslint"), body);
});

test("legislate: generic / omitted gate adapter is not written (schema default)", async () => {
  assert.ok(!(await legislateWithAdapter("generic", "generic")).includes("gate_adapter"));
  assert.ok(!(await legislateWithAdapter("omitted", undefined)).includes("gate_adapter"));
});

test("legislate: typed adapter with compound gate_command is rejected", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-leg-compound-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  fs.mkdirSync(path.join(dest, ".gitagent", "planner"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "planner", "MISSION.schema.yaml"),
    path.join(dest, ".gitagent", "planner", "MISSION.schema.yaml"),
  );
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  execSync("git init", { cwd: dest, stdio: "pipe" });
  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    process.exitCode = undefined;
    const result = await runTest(runLegislate({
      intent: "gantry lint gate with adapter",
      msn: "MSN-0779",
      skillKey: "gantry",
      gateCommand: "npx tsc --noEmit && npm run lint:json",
      gateAdapter: "tsc",
      interrogation: echoOkInterrogation(),
      silent: true,
    }), PlatformLive);
    assert.equal(result.ok, false);
  } finally {
    process.chdir(prevCwd);
    process.exitCode = undefined;
  }
});

