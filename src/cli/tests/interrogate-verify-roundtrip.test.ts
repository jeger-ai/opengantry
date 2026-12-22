import { PlatformLive } from "#git/platform.js";
import { runTest } from "#core/testing/run-test.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { runBridgeSync } from "#core/run-bridge.js";
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execSync } from "node:child_process";
import { runLegislate } from "../flows/legislate.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { getRepoRoot } from "./test-git.js";
import { stableFindingId } from "#core/interrogation.js";
import { runInterrogate } from "#missions/interrogate/run.js";
import { loadManifestEffect } from "#missions/manifest.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import { evaluateInterrogationPhase } from "#missions/mission-verify/interrogation.js";
import { copyMissionSchema } from "./test-fixtures.js";

function scaffoldGantryLegislateRepo(): string {
  const ogRoot = getRepoRoot();
  const dest = fs.mkdtempSync(path.join(os.tmpdir(), "og-interrogate-roundtrip-"));
  fs.mkdirSync(path.join(dest, ".gitagent", "foreman"), { recursive: true });
  fs.mkdirSync(path.join(dest, ".gitagent", "planner"), { recursive: true });
  copyMissionSchema(path.join(ogRoot, ".gitagent", "planner"), path.join(dest, ".gitagent", "planner"));
  fs.copyFileSync(
    path.join(ogRoot, ".gitagent", "foreman", "MANIFEST.yaml"),
    path.join(dest, ".gitagent", "foreman", "MANIFEST.yaml"),
  );
  fs.mkdirSync(path.join(dest, ".gitagent", "missions"), { recursive: true });
  execSync("git init", { cwd: dest, stdio: "pipe" });
  execSync('git config user.email "teacher@example.com"', { cwd: dest, stdio: "pipe" });
  execSync('git config user.name "Fixture"', { cwd: dest, stdio: "pipe" });
  execSync("git add -A", { cwd: dest, stdio: "pipe" });
  execSync('git commit -m "init"', { cwd: dest, stdio: "pipe" });
  return dest;
}

async function legislateWithEchoOkAnswer(dest: string, msnId: string): Promise<string> {
  const manifest = await runTest(loadManifestEffect(dest), PlatformLive);
  const gate = "echo OK";
  const halt = runBridgeSync(runInterrogate({
    root: dest,
    manifest,
    intent: "gantry cli helper tweak",
    skillKey: "gantry",
    gateCommand: gate,
    gateSuccessSubstring: "OK",
    paths: [],
    interrogation: [],
  }), bridgePlatform());
  assert.equal(halt.status, "halt");
  if (halt.status !== "halt") throw new Error("expected halt");
  const finding_id = stableFindingId("missing_test_criteria", `gate:${gate}`);
  const clear = runBridgeSync(runInterrogate({
    root: dest,
    manifest,
    intent: "gantry cli helper tweak",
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
        operator_answer: "Operator approved echo OK for roundtrip test.",
      },
    ],
  }), bridgePlatform());
  assert.equal(clear.status, "clear");
  if (clear.status !== "clear") throw new Error("expected clear");

  const result = await runTest(runLegislate({
    intent: "gantry cli helper tweak",
    msn: msnId,
    skillKey: "gantry",
    gateCommand: gate,
    gateSuccessSubstring: "OK",
    interrogation: {
      source: "operator_file",
      rows: clear.interrogation,
    },
    silent: true,
  }), PlatformLive);
  assert.equal(result.ok, true);
  if (!result.ok) throw new Error("legislate failed");
  return result.missionRel;
}

test("interrogation tamper: verify fails GXT_INTERROGATION_MISMATCH when answer edited", async () => {
  const dest = scaffoldGantryLegislateRepo();
  const prevCwd = process.cwd();
  process.chdir(dest);
  try {
    const missionRel = await legislateWithEchoOkAnswer(dest, "MSN-0911");
    const missionAbs = path.join(dest, missionRel);
    const body = fs.readFileSync(missionAbs, "utf8");
    fs.writeFileSync(
      missionAbs,
      body.replace(
        "Operator approved echo OK for roundtrip test.",
        "Operator approved echo OK for roundtrip test — amended.",
      ),
      "utf8",
    );
    const mission = runBridgeSync(parseMissionFile(dest, missionRel), bridgePlatform());
    const manifest = await runTest(loadManifestEffect(dest), PlatformLive);
    const outcome = runBridgeSync(evaluateInterrogationPhase({
      root: dest,
      manifest,
      mission,
      missionRel: missionRel.replace(/\\/g, "/"),
      options: { requireInterrogation: false },
      proofMsnId: mission.msnId!,
      executorLogPath: path.join(dest, "EXECUTOR_LOG.md"),
    }), bridgePlatform());
    assert.ok(outcome.failure);
    if (!outcome.failure) return;
    assert.equal(outcome.failure.code, GXT_ERROR.INTERROGATION_MISMATCH);
  } finally {
    process.chdir(prevCwd);
  }
});
