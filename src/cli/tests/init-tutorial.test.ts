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
import { answerTutorialQuestions, stampCommands, tutorialMission } from "../init/init-tutorial.js";
import { runLegislate } from "../flows/legislate.js";
import { getRepoRoot } from "./test-git.js";
import { captureConsoleAsync, runCommand } from "./test-shared.js";

const CLI = path.join(getRepoRoot(), "dist/cli/index.js");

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

test("tutorial: after the commands it prints, the mission passes and is recorded (MSN-0508)", async () => {
  await inNewRepo(async (root) => {
    const bin = fs.mkdtempSync(path.join(os.tmpdir(), "og-tutorial-bin-"));
    fs.writeFileSync(path.join(bin, "gantry"), `#!/bin/sh\nexec "${process.execPath}" "${CLI}" "$@"\n`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`, GIT_CONFIG_GLOBAL: os.devNull };
    const sh = (script: string) => execSync(script, { cwd: root, env, encoding: "utf8", stdio: "pipe" });
    for (const [k, v] of [["user.email", "planner@example.org"], ["user.name", "Planner"], ["commit.gpgsign", "false"]] as const) sh(`git config ${k} ${v}`);
    const mission = tutorialMission("logic");
    const rows = await runTest(answerTutorialQuestions(root, mission, () => Effect.succeed("doctor is a safe first gate")), PlatformLive);
    const written = await runTest(runLegislate({ ...mission, interrogation: { source: "operator_file", rows: rows! }, silent: true }), PlatformLive);
    assert.ok(written.ok);
    for (const command of stampCommands(written.missionRel)) sh(command);
    sh(`gantry verify --mission ${written.missionRel} --record`);
    sh(`git add .gitagent/runs && git commit -m "[${mission.msn}] Run record" && gantry verify --mission ${written.missionRel}`);
  });
});

test("tutorial: quitting the question writes no mission", async () => {
  await inNewRepo(async (root) => {
    assert.equal(await runTest(answerTutorialQuestions(root, tutorialMission("logic"), () => Effect.succeed(CANCEL)), PlatformLive), null);
    assert.deepEqual(fs.readdirSync(path.join(root, ".gitagent/missions")).filter((f) => f.startsWith("MSN-")), []);
  });
});
