import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import fs from "node:fs";
import os from "node:os";
import { loadManifestEffect } from "#missions/manifest.js";
import { computeGaps } from "#missions/interrogate/gaps.js";
import { stableFindingId } from "#core/interrogation.js";
import { writeManifest } from "./test-fixtures.js";

test("computeGaps: non-allowlisted gate yields missing_test_criteria", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "og-interrogate-gate-"));
  writeManifest(root, {
    gantry: {
      trust_threshold: "Tier-2",
      tmvc_roots: ["src/cli/"],
      forbidden_zones: [],
      gate_commands: ["npm test"],
    },
  });
  const manifest = await runTest(loadManifestEffect(root), PlatformLive);
  const gate = "npm run custom-gate";
  const findings = runBridgeSync(computeGaps({
    root,
    manifest,
    intent: "Add CLI flag",
    skillKey: "gantry",
    gateCommand: gate,
    gateSuccessSubstring: "PASS",
    paths: [],
  }), bridgePlatform());
  const id = stableFindingId("missing_test_criteria", `gate:${gate}`);
  const match = findings.find((f) => f.finding_id === id);
  assert.ok(match);
  assert.equal(match!.kind, "missing_test_criteria");
});

test("computeGaps: unmapped paths grouped by path_risks tier (separate findings)", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "og-interrogate-tier-"));
  writeManifest(
    root,
    {
      gantry: {
        trust_threshold: "Tier-2",
        tmvc_roots: ["src/cli/"],
        forbidden_zones: [],
        gate_commands: ["npm test"],
      },
    },
    { "src/cli/": "Tier-2", ".gitagent/": "Tier-3" },
  );
  const manifest = await runTest(loadManifestEffect(root), PlatformLive);
  const findings = runBridgeSync(computeGaps({
    root,
    manifest,
    intent: "Touch paths",
    skillKey: "gantry",
    gateCommand: "npm test",
    gateSuccessSubstring: null,
    paths: ["src/cli/foo.ts", ".gitagent/planner/foo.md"],
  }), bridgePlatform());
  const boundaries = findings.filter((f) => f.kind === "undefined_boundary");
  assert.equal(boundaries.length, 2);
  assert.ok(boundaries.some((f) => f.risk_tier === "Tier-2"));
  assert.ok(boundaries.some((f) => f.risk_tier === "Tier-3"));
});
