import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { contractSha256 } from "#missions/contract/contract-hash.js";
import { getRepoRoot } from "./test-git.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { computeGaps } from "#missions/interrogate/gaps.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import type { MissionContract } from "#core/contract-types.js";
import { copyMissionSchema, writeManifest } from "./test-fixtures.js";

const CONTRACT: MissionContract = {
  tmvc_roots: ["src/ui/"],
  banned_imports: ["prisma"],
  allowed_imports: ["react"],
};

function scaffold(): string {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-contract-schema-"));
  copyMissionSchema(path.join(ogRoot, ".gitagent", "planner"), path.join(dest, ".gitagent", "planner"));
  writeManifest(dest, {
    ui: { trust_threshold: "Tier-1", tmvc_roots: ["src/"], forbidden_zones: [] },
    substrate: { trust_threshold: "Tier-3", tmvc_roots: [], forbidden_zones: [] },
  });
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  return dest;
}

function writeMission(dest: string, extra: string): string {
  const rel = ".gitagent/missions/c.yaml";
  fs.writeFileSync(
    path.join(dest, rel),
    `msn_id: MSN-0950
skill_key: ui
gate_command: echo OK
gate_success_substring: OK
trace_rows: []
${extra}`,
    "utf8",
  );
  return rel;
}

const CONTRACT_YAML = `contract:
  tmvc_roots:
    - src/ui/
  banned_imports:
    - prisma
  allowed_imports:
    - react
`;

test("mission schema: contract block with matching contract_sha256 parses into ParsedMission.contract", () => {
  const dest = scaffold();
  const rel = writeMission(dest, `${CONTRACT_YAML}contract_sha256: "${contractSha256(CONTRACT)}"\n`);
  const mission = runBridgeSync(parseMissionFile(dest, rel), bridgePlatform());
  assert.deepEqual(mission.contract, {
    allowed_imports: ["react"],
    banned_imports: ["prisma"],
    tmvc_roots: ["src/ui/"],
  });
  assert.equal(mission.contractSha256, contractSha256(CONTRACT));
});

test("mission schema: contract without contract_sha256 fails schema validation", () => {
  const dest = scaffold();
  const rel = writeMission(dest, CONTRACT_YAML);
  assert.throws(() => runBridgeSync(parseMissionFile(dest, rel), bridgePlatform()), new RegExp(GXT_ERROR.MISSION_SCHEMA_INVALID));
});

test("mission schema: unknown contract keys are rejected (additionalProperties: false)", () => {
  const dest = scaffold();
  const rel = writeMission(dest, `contract:\n  widen_scope: true\ncontract_sha256: "${"0".repeat(64)}"\n`);
  assert.throws(() => runBridgeSync(parseMissionFile(dest, rel), bridgePlatform()), /schema validation failed/);
});

test("mission schema: contract_sha256 drift fails GXT_CONTRACT_TAMPERED at parse time", () => {
  const dest = scaffold();
  const rel = writeMission(dest, `${CONTRACT_YAML}contract_sha256: "${"a".repeat(64)}"\n`);
  assert.throws(() => runBridgeSync(parseMissionFile(dest, rel), bridgePlatform()), new RegExp(GXT_ERROR.CONTRACT_TAMPERED));
});

test("mission schema: missions without a contract keep contract null (backwards compatible)", () => {
  const dest = scaffold();
  const rel = writeMission(dest, "");
  const mission = runBridgeSync(parseMissionFile(dest, rel), bridgePlatform());
  assert.equal(mission.contract, null);
  assert.equal(mission.contractSha256, null);
});

test("interrogation gaps: contract tmvc_roots satisfy the empty-skill-roots boundary finding", async () => {
  const dest = scaffold();
  const manifest = await runTest(loadManifestEffect(dest), PlatformLive);
  const base = {
    root: dest,
    manifest,
    intent: "tidy docs",
    skillKey: "substrate",
    gateCommand: "npm test",
    gateSuccessSubstring: null,
    paths: [],
  };
  const without = runBridgeSync(computeGaps(base), bridgePlatform());
  assert.ok(without.some((f) => f.kind === "undefined_boundary" && f.subject === "tmvc_roots:empty"));
  const withContract = runBridgeSync(computeGaps({ ...base, tmvcRoots: ["src/cli/"] }), bridgePlatform());
  assert.equal(withContract.some((f) => f.subject === "tmvc_roots:empty"), false);
});
