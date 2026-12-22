import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { getRepoRoot } from "./test-git.js";
import { handleVerify } from "../mcp/mcp-runtime.js";
import { writeMiniGantryRepo, writeMiniGantryMission, gitInitCommit } from "./test-fixtures.js";
import { PLANNER_EMAIL, withPlannerEnvAsync } from "./test-shared.js";

test("handleVerify: gate failure includes fix_hints and error_code", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-mcp-verify-"));
  writeMiniGantryRepo(dest, ogRoot);
  writeMiniGantryMission(dest, "MSN-0999", "evidence A", `bash -lc "exit 1"`, "DONE", "m.yaml");
  gitInitCommit(dest, "[MSN-0999] legislate mission", PLANNER_EMAIL);
  const prevCwd = process.cwd();
  await withPlannerEnvAsync(async () => {
    process.chdir(dest);
    try {
      const result = await runTest(handleVerify({ mission_file_path: ".gitagent/missions/m.yaml" }), PlatformLive);
      assert.equal(result.status, "failed");
      assert.equal(result.phase, "gate");
      assert.equal(result.error_code, "GXT_GATE_FAILED");
      assert.ok(Array.isArray(result.fix_hints));
      assert.ok((result.fix_hints as string[]).length > 0);
    } finally {
      process.chdir(prevCwd);
    }
  });
});
