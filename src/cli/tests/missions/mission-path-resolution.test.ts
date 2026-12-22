import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { DEFAULT_ACTIVE_MISSION } from "#core/constants.js";
import {
  buildMissionResolutionCandidates,
  readActiveMissionPin,
  resolvePinnedMission,
  pinMissionFile,
} from "#missions/mission/resolution.js";

test("buildMissionResolutionCandidates: GANTRY_MISSION is the first env candidate; a legacy prefix is not read", async () => {
  const candidates = await runTest(buildMissionResolutionCandidates("/repo", {
    profile: "full",
    env: {
      GANTRY_MISSION: "gantry.yaml",
      OTHER_MISSION: "legacy.yaml",
    },
  }), PlatformLive);
  assert.equal(candidates[0], "gantry.yaml");
  assert.ok(!candidates.includes("legacy.yaml"));
});

test("buildMissionResolutionCandidates full profile ordering", async () => {
  const repo = "/repo";
  const candidates = await runTest(buildMissionResolutionCandidates(repo, {
    explicit: "explicit.yaml",
    profile: "full",
    env: {
      GANTRY_MISSION: "gantry.yaml",
      GANTRY_MISSION_FILE: "gxt.yaml",
    },
  }), PlatformLive);
  assert.deepEqual(candidates.slice(0, 3), ["explicit.yaml", "gantry.yaml", "gxt.yaml"]);
  assert.ok(candidates.includes(DEFAULT_ACTIVE_MISSION));
  assert.ok(candidates.includes(".gitagent/missions/ACTIVE_MISSION.yaml"));
});

test("resolvePinnedMission: status profile uses GXT env and pin", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-mission-res-"));
  fs.mkdirSync(path.join(dest, ".gitagent/missions"), { recursive: true });
  const missionAbs = path.join(dest, ".gitagent/missions/MSN-0001.from-env.yaml");
  fs.writeFileSync(missionAbs, "msn_id: MSN-0001\nskill_key: ui\ngate_command: echo OK\ntrace_rows: []\n", "utf8");

  const prev = process.env.GANTRY_MISSION_FILE;
  process.env.GANTRY_MISSION_FILE = ".gitagent/missions/MSN-0001.from-env.yaml";
  try {
    const resolved = await runTest(resolvePinnedMission(dest, { profile: "status" }), PlatformLive);
    assert.equal(resolved, ".gitagent/missions/MSN-0001.from-env.yaml");
  } finally {
    if (prev === undefined) delete process.env.GANTRY_MISSION_FILE;
    else process.env.GANTRY_MISSION_FILE = prev;
  }
});

test("readActiveMissionPin and pinMissionFile", async () => {
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-mission-pin-"));
  fs.mkdirSync(path.join(dest, ".gitagent/missions"), { recursive: true });
  const missionAbs = path.join(dest, ".gitagent/missions/MSN-0002.pinned.yaml");
  fs.writeFileSync(missionAbs, "msn_id: MSN-0002\nskill_key: ui\ngate_command: echo OK\ntrace_rows: []\n", "utf8");
  await runTest(pinMissionFile(dest, missionAbs), PlatformLive);
  assert.equal(await runTest(readActiveMissionPin(dest), PlatformLive), ".gitagent/missions/MSN-0002.pinned.yaml");
});
