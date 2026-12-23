// MSN-0487 (#400 S5.9c, owner decision): the tutorial asks the user the questions legislate stops at. Before, a new
// repository stopped at "interrogation required" and the tutorial could not go on.
import test from "node:test";
import assert from "node:assert/strict";
import { execSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { runTest } from "#core/testing/run-test.js";
import type { PresentedQuestion } from "#core/interrogation.js";
import { PlatformLive } from "#git/platform.js";
import { CANCEL } from "../flows/prompts.js";
import { runInit } from "../commands/init.js";
import { answerTutorialQuestions, tutorialMission } from "../init/init-tutorial.js";
import { runLegislate } from "../flows/legislate.js";
import { captureConsoleAsync, runCommand } from "./test-shared.js";

async function inNewRepo<T>(body: (root: string) => Promise<T>): Promise<T> {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "og-init-tutorial-")));
  execSync("git init -q", { cwd: root });
  const previous = process.cwd();
  process.chdir(root);
  try {
    await captureConsoleAsync(() => runCommand(runInit({ yes: true })));
    return await body(root);
  } finally {
    process.chdir(previous);
    process.exitCode = undefined;
  }
}

test("tutorial: the user's answer to the gate question is recorded and legislate writes the mission", async () => {
  await inNewRepo(async (root) => {
    const mission = tutorialMission("logic");
    const asked: PresentedQuestion[] = [];
    const rows = await runTest(answerTutorialQuestions(root, mission, (q) => Effect.sync(() => (asked.push(q), "  doctor is a safe first gate  "))), PlatformLive);
    assert.deepEqual(asked.map((q) => q.kind), ["missing_test_criteria"]);
    assert.ok(rows);
    const result = await runTest(runLegislate({ ...mission, interrogation: { source: "operator_file", rows }, silent: true }), PlatformLive);
    assert.equal(result.ok, true);
    if (result.ok) assert.match(fs.readFileSync(result.missionAbs, "utf8"), /operator_answer: doctor is a safe first gate\n/);
  });
});

test("tutorial: quitting the question writes no mission", async () => {
  await inNewRepo(async (root) => {
    assert.equal(await runTest(answerTutorialQuestions(root, tutorialMission("logic"), () => Effect.succeed(CANCEL)), PlatformLive), null);
    assert.deepEqual(fs.readdirSync(path.join(root, ".gitagent/missions")).filter((f) => f.startsWith("MSN-")), []);
  });
});
