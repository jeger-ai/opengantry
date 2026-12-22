import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { assertPlannerMissionProof } from "#missions/git/git-proof.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { isGoodGitSignatureStatus } from "#missions/planner-signature.js";
import { resolvePlannerSignatureTier } from "#core/config.js";
import { loadGxtConfigEffect } from "#missions/gxt-config.js";
import { isRefusal } from "#core/refusal.js";
import { writeMiniGantryRepo, gitInitCommit } from "./test-fixtures.js";
import { getRepoRoot } from "./test-git.js";
import { PLANNER_EMAIL, withPlannerEnv } from "./test-shared.js";

test("planner-signature: G and U are good", () => {
  assert.equal(isGoodGitSignatureStatus("G"), true);
  assert.equal(isGoodGitSignatureStatus("U"), true);
  assert.equal(isGoodGitSignatureStatus("N"), false);
});

test("gxt-config: invalid planner_signature tier defaults to off", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gxt-config-"));
  fs.mkdirSync(path.join(dest, ".gitagent"), { recursive: true });
  fs.writeFileSync(
    path.join(dest, ".gitagent/config.json"),
    JSON.stringify({ planner_signature: "bogus" }),
    "utf8",
  );
  assert.equal(resolvePlannerSignatureTier(await runTest(loadGxtConfigEffect(dest), PlatformLive)), "off");
});

test("git-proof: planner_signature off passes unsigned stamp", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-sig-off-"));
  writeMiniGantryRepo(dest, ogRoot);
  await withPlannerEnv(async () => {
    gitInitCommit(dest, "[MSN-0999] legislate", PLANNER_EMAIL);
    const missionAbs = path.join(dest, ".gitagent/missions/m.yaml");
    assert.equal(await runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive), "MSN-0999");
  });
});

test("git-proof: planner_signature require fails unsigned stamp", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-sig-req-"));
  writeMiniGantryRepo(dest, ogRoot);
  fs.mkdirSync(path.join(dest, ".gitagent"), { recursive: true });
  fs.writeFileSync(
    path.join(dest, ".gitagent/config.json"),
    JSON.stringify({ planner_signature: "require" }),
    "utf8",
  );
  await withPlannerEnv(async () => {
    gitInitCommit(dest, "[MSN-0999] legislate", PLANNER_EMAIL);
    const missionAbs = path.join(dest, ".gitagent/missions/m.yaml");
    await assert.rejects(
      async () => runTest(assertPlannerMissionProof(dest, missionAbs), PlatformLive),
      (e: unknown) => {
        assert.ok(isRefusal(e), "a git-proof refusal (MSN-0460)");
        assert.match(String(e.message), /PLANNER_STAMP_UNSIGNED/);
        assert.equal(e.gxtCode, GXT_ERROR.PLANNER_STAMP_UNSIGNED);
        return true;
      },
    );
  });
});

test("git-proof: planner_signature warn collects warning", async () => {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-gitpf-sig-warn-"));
  writeMiniGantryRepo(dest, ogRoot);
  fs.mkdirSync(path.join(dest, ".gitagent"), { recursive: true });
  fs.writeFileSync(
    path.join(dest, ".gitagent/config.json"),
    JSON.stringify({ planner_signature: "warn" }),
    "utf8",
  );
  await withPlannerEnv(async () => {
    gitInitCommit(dest, "[MSN-0999] legislate", PLANNER_EMAIL);
    const missionAbs = path.join(dest, ".gitagent/missions/m.yaml");
    const warnings: string[] = [];
    assert.equal(await runTest(assertPlannerMissionProof(dest, missionAbs, { warnings }), PlatformLive), "MSN-0999");
    assert.equal(warnings.length, 1);
    assert.match(warnings[0]!, /unsigned/);
  });
});
