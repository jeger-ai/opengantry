import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execFileSync, execSync } from "node:child_process";
import { handleDraftLegislation } from "../mcp/mcp-draft-legislation.js";
import { handleExecuteLegislation } from "../mcp/mcp-execute-legislation.js";
import { handleCheckSignature } from "../mcp/mcp-check-signature.js";
import { getRepoRoot } from "./test-git.js";
import { interrogationSha256, stableFindingId } from "#core/interrogation.js";

function mcpLegislationDraftInput(
  overrides: Partial<import("../mcp/mcp-governance-shared.js").DraftLegislationInput> = {},
): import("../mcp/mcp-governance-shared.js").DraftLegislationInput {
  return {
    title: "Add gantry verify helper",
    msn_id: "MSN-0201",
    skill_key: "gantry",
    gate_command: "npm test",
    interrogation: [],
    ...overrides,
  };
}

function echoOkInterrogation(gateCommand = "echo OK") {
  const finding_id = stableFindingId("missing_test_criteria", `gate:${gateCommand}`);
  const rows = [
    {
      finding_id,
      kind: "missing_test_criteria" as const,
      question: "Gate not allowlisted",
      hypothesis: "echo OK acceptable for test",
      operator_answer: "Approved for MCP legislation test fixture.",
    },
  ];
  return {
    interrogation: rows,
    interrogation_sha256: interrogationSha256(rows),
  };
}

function scaffoldRepo(): string {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-mcp-leg-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  for (const law of ["foreman/MANIFEST.yaml", "planner/MISSION.schema.yaml"]) fs.cpSync(path.join(ogRoot, ".gitagent", law), path.join(dest, ".gitagent", law));
  execSync("git init", { cwd: dest, stdio: "pipe" });
  execSync('git config user.email "teacher@example.com"', { cwd: dest, stdio: "pipe" });
  execSync('git config user.name "Fixture"', { cwd: dest, stdio: "pipe" });
  execSync("git add .", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "init"', { cwd: dest, stdio: "pipe" });
  return dest;
}

test("mcp legislation: draft does not write mission file", async () => {
  const dest = scaffoldRepo();
  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    const draft = await runTest(handleDraftLegislation(mcpLegislationDraftInput({ msn_id: "MSN-0201" })), PlatformLive);
    assert.equal(draft.status, "awaiting_human_approval");
    if (draft.status !== "awaiting_human_approval") return;
    assert.ok(draft.draft_token.includes("."));
    const missions = fs.readdirSync(path.join(dest, ".gitagent", "missions"));
    assert.equal(missions.length, 0);
  } finally {
    process.chdir(prevCwd);
  }
});

test("mcp legislation: execute writes mission and returns pending_signature", async () => {
  const dest = scaffoldRepo();
  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    const draft = await runTest(handleDraftLegislation(mcpLegislationDraftInput({ msn_id: "MSN-0202" })), PlatformLive);
    if (draft.status !== "awaiting_human_approval") {
      assert.fail("expected draft");
      return;
    }

    const executed = await runTest(handleExecuteLegislation(draft.draft_token), PlatformLive);
    assert.equal(executed.status, "pending_signature");
    if (executed.status !== "pending_signature") return;
    assert.equal(executed.msn_id, "MSN-0202");
    assert.ok(executed.suggested_human_action.includes("git commit"));
    assert.ok(fs.existsSync(path.join(dest, executed.mission_file_path)));

    const check = await runTest(handleCheckSignature(executed.mission_file_path), PlatformLive);
    assert.equal(check.status, "signature_missing");
  } finally {
    process.chdir(prevCwd);
  }
});

test("mcp legislation: check_signature valid after planner commit", async () => {
  const dest = scaffoldRepo();
  const prevCwd = process.cwd();
  process.env.GANTRY_PLANNER_EMAILS = "teacher@example.com";
  process.chdir(dest);
  try {
    const draft = await runTest(handleDraftLegislation(
      mcpLegislationDraftInput({
        title: "Signed mission",
        msn_id: "MSN-0203",
      }),
    ), PlatformLive);
    if (draft.status !== "awaiting_human_approval") return;
    const executed = await runTest(handleExecuteLegislation(draft.draft_token), PlatformLive);
    if (executed.status !== "pending_signature") return;

    execFileSync("git", ["add", executed.mission_file_path], { cwd: dest, stdio: "pipe" });
    execFileSync("git", ["commit", "-m", executed.commit_message], { cwd: dest, stdio: "pipe" });

    const check = await runTest(handleCheckSignature(executed.mission_file_path), PlatformLive);
    assert.equal(check.status, "signature_valid");
    if (check.status === "signature_valid") {
      assert.equal(check.msn_id, "MSN-0203");
    }
  } finally {
    process.chdir(prevCwd);
  }
});

test("mcp legislation: execute does not mutate process.exitCode on failure", async () => {
  const dest = scaffoldRepo();
  const prevCwd = process.cwd();
  const prevExitCode = process.exitCode;
  process.chdir(dest);
  try {
    const draft = await runTest(handleDraftLegislation(
      mcpLegislationDraftInput({
        title: "Exit code leak guard gantry",
        msn_id: "MSN-0204",
        gate_command: "echo OK",
        gate_success_substring: "OK",
        ...echoOkInterrogation(),
      }),
    ), PlatformLive);
    if (draft.status !== "awaiting_human_approval") {
      assert.fail("expected draft");
      return;
    }

    const collidingMission = path.join(dest, ".gitagent", "missions", "MSN-0204.exit-code-leak-guard.yaml");
    fs.writeFileSync(collidingMission, "msn_id: MSN-0204\nskill_key: gantry\ngate_command: echo OK\ntrace_rows: []\n", "utf8");

    process.exitCode = 0;
    const executed = await runTest(handleExecuteLegislation(draft.draft_token), PlatformLive);
    assert.equal(executed.status, "error");
    assert.equal(process.exitCode, 0);
  } finally {
    process.exitCode = prevExitCode;
    process.chdir(prevCwd);
  }
});
