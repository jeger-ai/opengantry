import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { execSync } from "node:child_process";
import {
  assertMcpMissionWritePath,
  assertMcpSubstrateUpgradeWritePaths,
  isMcpWriteDenied,
} from "#missions/substrate-write-guard.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { handlePinMission } from "../mcp/mcp-runtime.js";
import { getRepoRoot } from "./test-git.js";
import { loadManifestEffect } from "#missions/manifest.js";

function scaffoldRepo(): string {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-mcp-write-guard-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "foreman", "MANIFEST.yaml"),
    path.join(dest, ".gitagent", "foreman", "MANIFEST.yaml"),
  );
  execSync("git init", { cwd: dest, stdio: "pipe" });
  return dest;
}

test("mcp-write-guard: mission path must stay under .gitagent/missions/", () => {
  assert.throws(
    () => assertMcpMissionWritePath("src/cli/evil.ts"),
    (err: unknown) => isMcpWriteDenied(err),
  );
  assert.doesNotThrow(() => assertMcpMissionWritePath(".gitagent/missions/MSN-0001.foo.yaml"));
});

test("mcp-write-guard: rejects path traversal", () => {
  assert.throws(
    () => assertMcpMissionWritePath(".gitagent/missions/../foreman/MANIFEST.yaml"),
    /traversal/,
  );
});

test("mcp-write-guard: substrate upgrade allows forbidden paths listed in planned_writes", async () => {
  const dest = scaffoldRepo();
  const manifest = await runTest(loadManifestEffect(dest), PlatformLive);
  assert.doesNotThrow(() =>
    assertMcpSubstrateUpgradeWritePaths(manifest, [".gitagent/planner/RULES.md"]),
  );
});

test("mcp-write-guard: the write refusal maps to GXT_MCP_WRITE_DENIED", () => {
  try {
    assertMcpMissionWritePath("outside.yaml");
  } catch (err) {
    assert.ok(isMcpWriteDenied(err));
    assert.equal(err.gxtCode, GXT_ERROR.MCP_WRITE_DENIED);
  }
});

test("mcp governance: pin rejects mission outside missions dir", async () => {
  const dest = scaffoldRepo();
  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    const missionAbs = path.join(dest, "evil-mission.yaml");
    fs.writeFileSync(missionAbs, "msn_id: MSN-0999\nskill_key: gantry\ngate_command: echo OK\n", "utf8");
    const result = await runTest(handlePinMission("evil-mission.yaml"), PlatformLive);
    assert.equal(result.status, "error");
    if (result.status === "error") {
      assert.equal(result.error.code, GXT_ERROR.MCP_WRITE_DENIED);
    }
  } finally {
    process.chdir(prevCwd);
  }
});
