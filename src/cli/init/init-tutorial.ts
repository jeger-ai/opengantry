import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { manifestExists } from "#missions/manifest.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import path from "node:path";
import * as p from "../flows/prompts.js";
import { CLI_NAME } from "#core/constants.js";
import { fromPosix } from "#core/posix-path.js";
import { logError, logInfo, setExitCode, logWarn } from "../output/cli-io.js";
import { plannerMissionStamped } from "#missions/git/git-proof.js";
import { runLegislate } from "../flows/legislate.js";
import { loadWorkspace } from "#missions/workspace.js";
import { listMissionFiles } from "#missions/mission/resolution.js";
import { runVerifyCore } from "../flows/verify-run.js";

const ADOPTION_DOC = "docs/ADOPTION.md";
/** Tutorial mission id (9000 band — distinct from production MSN sequence). */
const TUTORIAL_MSN_ID = "MSN-9001";

function findExistingTutorialMission(repoRoot: string): string | null {
  for (const abs of runBridgeSync(listMissionFiles(repoRoot), bridgePlatform())) {
    const name = path.basename(abs);
    if (name.startsWith(`${TUTORIAL_MSN_ID}.`) && name.endsWith(".yaml")) {
      return `.gitagent/missions/${name}`;
    }
  }
  return null;
}

function pickTutorialSkillKey(skillKeys: string[]): string {
  const preferred = ["logic", "ui", "gantry"];
  for (const key of preferred) {
    if (skillKeys.includes(key)) return key;
  }
  const nonSubstrate = skillKeys.filter((k) => k !== "substrate");
  return nonSubstrate[0] ?? skillKeys[0] ?? "logic";
}

function missionAbsolute(repoRoot: string, missionRel: string): string {
  return path.join(repoRoot, fromPosix(missionRel));
}

async function confirmTeacherStamp(
  repoRoot: string,
  missionPath: string,
): Promise<boolean> {
  while (true) {
    logInfo([
      `git add ${missionPath}`,
      `git commit -m "[${TUTORIAL_MSN_ID}] legislate mission"`,
      "gantry planner set \"$(git config user.email)\"  # if not already configured",
    ].join("\n  "));
    const ready = await p.confirm({
      message:
        "I've run the git commands above (gantry will check git history before continuing)",
      initialValue: false,
    });
    if (p.isCancel(ready) || !ready) return false;

    const warnings: string[] = [];
    const stamped = runBridgeSync(plannerMissionStamped(repoRoot, missionAbsolute(repoRoot, missionPath), { msnId: TUTORIAL_MSN_ID, warnings }), bridgePlatform());
    for (const w of warnings) logWarn(w);
    if (stamped) {
      p.log.success("Planner stamp OK — [MSN-9001] commit touches this mission file");
      return true;
    }

    p.log.warn(
      "Git-proof not satisfied yet: no allowlisted Planner commit [MSN-9001] modifying this mission file.",
    );
    const retry = await p.confirm({
      message: "Run the commands above in another terminal, then check again?",
      initialValue: true,
    });
    if (p.isCancel(retry) || !retry) return false;
  }
}

async function scaffoldTutorialMission(
  repoRoot: string,
  skillKey: string,
): Promise<string | null> {
  p.log.step("Step 2 — Scaffold tutorial mission (gantry legislate)");
  const existing = findExistingTutorialMission(repoRoot);
  if (existing) {
    p.log.message(`Using existing tutorial mission: ${existing}`);
    return existing;
  }

  const result = runLegislate({
    intent: "Tutorial: experience the OpenGantry mission graph (init --tutorial)",
    msn: TUTORIAL_MSN_ID,
    skillKey,
    gateCommand: "gantry doctor",
    silent: true,
  });
  if (!result.ok) {
    logError("Tutorial start failed — check the MANIFEST skills, then rerun gantry init --tutorial");
    setExitCode(result.exitCode);
    p.outro("Tutorial incomplete");
    return null;
  }
  p.log.success(`Mission scaffold: ${result.missionRel}`);
  return result.missionRel;
}

async function runTutorialVerifyStep(
  missionPath: string,
): Promise<{ verifyOk: boolean; ranVerify: boolean; verifyExitCode?: number }> {
  p.log.step("Step 5 — Verify");
  logInfo(`  gantry verify --mission ${missionPath} --fix`);
  const runVerifyNow = await p.confirm({
    message: "Run gantry verify now (git-proof, gate, trace — expect errors until trace is complete)?",
    initialValue: true,
  });
  if (p.isCancel(runVerifyNow) || !runVerifyNow) {
    return { verifyOk: true, ranVerify: false };
  }

  const verifyResult = await runVerifyCore({
    mission: missionPath,
    fix: true,
    fixNonInteractive: true,
    audience: "planner",
  });
  const verifyOk = verifyResult.ok;
  if (!verifyOk) {
    p.log.warn("Verify did not pass yet — expected until gate runs and trace rows cite EXECUTOR_LOG.md");
  }
  return { verifyOk, ranVerify: true, verifyExitCode: verifyResult.exitCode };
}

function emitTutorialOutro(
  missionPath: string,
  verifyOk: boolean,
  ranVerify: boolean,
  verifyExitCode?: number,
): void {
  if (!verifyOk) {
    setExitCode(verifyExitCode ?? 1);
    p.outro(
      `Tutorial incomplete — finish stamp/trace, then: gantry verify --mission ${missionPath} — see ${ADOPTION_DOC}`,
    );
    return;
  }
  if (!ranVerify) {
    p.outro(
      `Tutorial paused before verify — run: gantry verify --mission ${missionPath} — see ${ADOPTION_DOC}`,
    );
    return;
  }
  p.outro(`Tutorial complete — full loop: ${ADOPTION_DOC}`);
}

export async function runInitTutorial(): Promise<void> {
  const { root: repoRoot, manifest } = loadWorkspace();
  if (!manifestExists(repoRoot)) {
    logError("init --tutorial: substrate missing — init must complete before tutorial");
    setExitCode(EXIT_CODE.USAGE);
    return;
  }

  p.intro(`${CLI_NAME} init --tutorial — first mission graph (~3 min)`);
  const confirm = await p.confirm({
    message: "Walk through scaffold → Planner stamp → trace → verify (strict checks)?",
    initialValue: true,
  });
  if (p.isCancel(confirm) || !confirm) {
    p.cancel("Tutorial skipped");
    return;
  }

  p.log.step("Step 1 — Planner allowlist");
  logInfo('  gantry planner set "$(git config user.email)"');

  const missionPath = await scaffoldTutorialMission(
    repoRoot,
    pickTutorialSkillKey(Object.keys(manifest.skills)),
  );
  if (!missionPath) return;

  p.log.step("Step 3 — Planner stamp (manual, required)");
  if (!(await confirmTeacherStamp(repoRoot, missionPath))) {
    p.note(
      "Verify will fail until git-proof passes. Re-run: gantry verify --mission " + missionPath,
      "Paused",
    );
    p.outro(`Tutorial paused — see ${ADOPTION_DOC}`);
    return;
  }

  p.log.step("Step 4 — Executor trace");
  logInfo(`  eval "$(gantry runtime env --mission ${missionPath})"`);
  logInfo(
    "  Append a unique gate evidence line to EXECUTOR_LOG.md, then set mission trace_row PASS + trace_quote",
  );
  logInfo(
    "  Init merged EXECUTOR_LOG.md into .prettierignore — keep formatters off the trace log so line anchors stay stable",
  );

  const { verifyOk, ranVerify, verifyExitCode } = await runTutorialVerifyStep(missionPath);
  p.log.step("Step 6 — Status dashboard");
  logInfo("  gantry doctor --json");
  emitTutorialOutro(missionPath, verifyOk, ranVerify, verifyExitCode);
}
