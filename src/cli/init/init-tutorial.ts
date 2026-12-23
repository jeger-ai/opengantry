import { Effect } from "effect";
import type { CommandEnv } from "../output/command-boundary.js";
import { manifestExistsEffect } from "#missions/manifest.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import path from "node:path";
import * as p from "../flows/prompts.js";
import { CLI_NAME } from "#core/constants.js";
import { fromPosix } from "#core/posix-path.js";
import { logError, logInfo, setExitCode, logWarn } from "../output/cli-io.js";
import { plannerMissionStamped } from "#missions/git/git-proof.js";
import { runLegislate } from "../flows/legislate.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { listMissionFiles } from "#missions/mission/resolution.js";
import type { InterrogationRow, PresentedQuestion } from "#core/interrogation.js";
import { loadPolicyBundleQuiet, resolveEffectiveScope } from "#missions/contract/effective-scope.js";
import { isStubOperatorAnswer } from "#missions/interrogate/answers.js";
import { runInterrogate } from "#missions/interrogate/run.js";
import { runVerifyCore } from "../flows/verify-run.js";

const GUIDE = "https://opengantry.ai/docs/start/first-mission/";
/** Tutorial mission id (9000 band — distinct from production MSN sequence). */
const TUTORIAL_MSN_ID = "MSN-9001";

const findExistingTutorialMission = (repoRoot: string) =>
  Effect.map(listMissionFiles(repoRoot), (files) => {
    const name = files.map((abs) => path.basename(abs)).find((n) => n.startsWith(`${TUTORIAL_MSN_ID}.`) && n.endsWith(".yaml"));
    return name ? `.gitagent/missions/${name}` : null;
  });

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

/** The setup is committed first: what changes after the Planner's commit is judged as the mission's work. */
export const stampCommands = (missionPath: string): string[] => [
  'gantry planner set "$(git config user.email)"  # if not already configured',
  `git add -A -- ":!${missionPath}" && git commit -m "Add OpenGantry"  # takes every open change: commit or stash other work first`,
  `git add ${missionPath} && git commit -m "[${TUTORIAL_MSN_ID}] legislate mission"`,
];

function confirmTeacherStamp(
  repoRoot: string,
  missionPath: string,
): Effect.Effect<boolean, unknown, CommandEnv> {
  return Effect.gen(function* () {
    while (true) {
      logInfo(stampCommands(missionPath).join("\n  "));
      const ready = yield* p.confirm({
        message:
          "I've run the git commands above (gantry will check git history before continuing)",
        initialValue: false,
      });
      if (p.isCancel(ready) || !ready) return false;

      const warnings: string[] = [];
      const stamped = yield* plannerMissionStamped(repoRoot, missionAbsolute(repoRoot, missionPath), { msnId: TUTORIAL_MSN_ID, warnings });
      for (const w of warnings) logWarn(w);
      if (stamped) {
        p.log.success("Planner stamp OK — [MSN-9001] commit touches this mission file");
        return true;
      }

      p.log.warn(
        "Git-proof not satisfied yet: no allowlisted Planner commit [MSN-9001] modifying this mission file.",
      );
      const retry = yield* p.confirm({
        message: "Run the commands above in another terminal, then check again?",
        initialValue: true,
      });
      if (p.isCancel(retry) || !retry) return false;
    }
  });
}

/** What the tutorial legislates. */
export const tutorialMission = (skillKey: string) => ({
  intent: "Tutorial: experience the OpenGantry mission graph (init --tutorial)",
  msn: TUTORIAL_MSN_ID,
  skillKey,
  gateCommand: "gantry doctor",
});

/** The planner's answer to one interrogation question; CANCEL when they quit. */
type AskPlanner = (question: PresentedQuestion) => p.Asked<string>;

const askPlanner: AskPlanner = (question) => {
  p.note([question.question, `Suggested: ${question.hypothesis}`, `Evidence: ${question.evidence}`].join("\n"), "gantry interrogate — a question for the Planner");
  return p.text({
    message: "Your answer (it is recorded in the mission)",
    validate: (value) => (isStubOperatorAnswer(value) ? "Answer in your own words; it stays on the record" : undefined),
  });
};

/**
 * The questions legislate would stop at for the tutorial mission, answered by the user (MSN-0487, owner decision); null
 * once they quit. A new repository asks one: the tutorial's gate is not on the skill allowlist.
 */
export function answerTutorialQuestions(
  root: string,
  mission: { intent: string; skillKey: string; gateCommand: string },
  ask: AskPlanner,
): Effect.Effect<InterrogationRow[] | null, unknown, CommandEnv> {
  return Effect.gen(function* () {
    const { manifest } = yield* loadWorkspaceEffect();
    const policy = yield* loadPolicyBundleQuiet(root);
    const { tmvcRoots } = yield* resolveEffectiveScope({ manifest, skillKey: mission.skillKey, contract: null, policy });
    const interrogation: InterrogationRow[] = [];
    for (;;) {
      const asked = yield* runInterrogate({ root, manifest, ...mission, gateSuccessSubstring: null, paths: [], tmvcRoots, interrogation });
      if (asked.status === "clear") return interrogation;
      const { finding_id, kind, question, hypothesis } = asked.next_question;
      const answer = yield* ask(asked.next_question);
      if (p.isCancel(answer)) return null;
      interrogation.push({ finding_id, kind, question, hypothesis, operator_answer: answer.trim() });
    }
  });
}

function scaffoldTutorialMission(
  repoRoot: string,
  skillKey: string,
): Effect.Effect<string | null, unknown, CommandEnv> {
  return Effect.gen(function* () {
    p.log.step("Step 2 — Scaffold tutorial mission (gantry legislate)");
    const existing = yield* findExistingTutorialMission(repoRoot);
    if (existing) {
      p.log.message(`Using existing tutorial mission: ${existing}`);
      return existing;
    }

    const mission = tutorialMission(skillKey);
    const rows = yield* answerTutorialQuestions(repoRoot, mission, askPlanner);
    if (rows === null) {
      p.outro(`Tutorial paused before the mission was written — see ${GUIDE}`);
      return null;
    }
    const result = yield* runLegislate({ ...mission, interrogation: { source: "operator_file", rows }, silent: true });
    if (!result.ok) {
      logError("Tutorial start failed — check the MANIFEST skills, then rerun gantry init --tutorial");
      setExitCode(result.exitCode);
      p.outro("Tutorial incomplete");
      return null;
    }
    p.log.success(`Mission scaffold: ${result.missionRel}`);
    return result.missionRel;
  });
}

/** Step 5: the gate runs and gantry writes the run record; false when it did not pass or the user stopped (both said so). */
function recordTutorialRun(missionPath: string): Effect.Effect<boolean, unknown, CommandEnv> {
  return Effect.gen(function* () {
    p.log.step("Step 5 — Verify and record");
    logInfo(`  gantry verify --mission ${missionPath} --record`);
    const now = yield* p.confirm({ message: "Run it now (approval, scope, gate; then it writes the run record)?", initialValue: true });
    if (p.isCancel(now) || !now) {
      p.outro(`Tutorial paused — run the command above when you are ready — see ${GUIDE}`);
      return false;
    }
    const result = yield* runVerifyCore({ mission: missionPath, record: true, audience: "planner" });
    if (result.ok) return true;
    setExitCode(result.exitCode || 1);
    p.outro(`Tutorial incomplete — fix what verify names, then run the command above — see ${GUIDE}`);
    return false;
  });
}

export function runInitTutorial(): Effect.Effect<void, unknown, CommandEnv> {
  return Effect.gen(function* () {
    const { root: repoRoot, manifest } = yield* loadWorkspaceEffect();
    if (!(yield* manifestExistsEffect(repoRoot))) {
      logError("init --tutorial: substrate missing — init must complete before tutorial");
      setExitCode(EXIT_CODE.USAGE);
      return;
    }

    p.intro(`${CLI_NAME} init --tutorial — first mission graph (~3 min)`);
    const confirm = yield* p.confirm({
      message: "Walk through mission → Planner commit → verify → run record?",
      initialValue: true,
    });
    if (p.isCancel(confirm) || !confirm) {
      p.cancel("Tutorial skipped");
      return;
    }

    p.log.step("Step 1 — Planner allowlist");
    logInfo('  gantry planner set "$(git config user.email)"');

    const missionPath = yield* scaffoldTutorialMission(
      repoRoot,
      pickTutorialSkillKey(Object.keys(manifest.skills)),
    );
    if (!missionPath) return;

    p.log.step("Step 3 — Planner stamp (manual, required)");
    if (!(yield* confirmTeacherStamp(repoRoot, missionPath))) {
      p.note(
        "Verify will fail until git-proof passes. Re-run: gantry verify --mission " + missionPath,
        "Paused",
      );
      p.outro(`Tutorial paused — see ${GUIDE}`);
      return;
    }

    p.log.step("Step 4 — The work");
    logInfo("  This mission changes no code. In a real one the executor edits inside the skill's roots and commits as [MSN-NNNN].");

    if (!(yield* recordTutorialRun(missionPath))) return;
    p.log.step("Step 6 — Commit the record");
    logInfo([`  git add .gitagent/runs/${TUTORIAL_MSN_ID}.json`, `git commit -m "[${TUTORIAL_MSN_ID}] Run record"`, `gantry verify --mission ${missionPath}  # what CI checks`].join("\n  "));
    p.outro(`Tutorial complete — your first real mission: ${GUIDE}`);
  });
}
