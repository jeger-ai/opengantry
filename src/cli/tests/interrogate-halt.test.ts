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
import { runInterrogate } from "#missions/interrogate/run.js";
import { stableFindingId } from "#core/interrogation.js";
import { writeManifest } from "./test-fixtures.js";

test("runInterrogate: halt until operator answers trivial gate finding", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "og-interrogate-halt-"));
  writeManifest(root, {
    gantry: {
      trust_threshold: "Tier-2",
      tmvc_roots: ["src/cli/"],
      forbidden_zones: [],
      gate_commands: ["npm test"],
    },
  });
  const manifest = await runTest(loadManifestEffect(root), PlatformLive);
  const gate = "echo OK";
  const halt = runBridgeSync(runInterrogate({
    root,
    manifest,
    intent: "Small gantry cli fix",
    skillKey: "gantry",
    gateCommand: gate,
    gateSuccessSubstring: "OK",
    paths: [],
    interrogation: [],
  }), bridgePlatform());
  assert.equal(halt.status, "halt");
  if (halt.status !== "halt") return;
  const finding_id = stableFindingId("missing_test_criteria", `gate:${gate}`);
  assert.equal(halt.next_question.finding_id, finding_id);

  const clear = runBridgeSync(runInterrogate({
    root,
    manifest,
    intent: "Small gantry cli fix",
    skillKey: "gantry",
    gateCommand: gate,
    gateSuccessSubstring: "OK",
    paths: [],
    interrogation: [
      {
        finding_id,
        kind: "missing_test_criteria",
        question: halt.next_question.question,
        hypothesis: halt.next_question.hypothesis,
        operator_answer: "Operator approved echo OK for this trivial halt test.",
      },
    ],
  }), bridgePlatform());
  assert.equal(clear.status, "clear");
  if (clear.status !== "clear") return;
  assert.ok(clear.interrogation_sha256.length === 64);
});
