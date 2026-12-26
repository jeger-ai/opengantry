import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logInfo, logWarn, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";
import { resolveRuntimeEnv } from "#missions/runtime-env.js";
import {
  evaluateStagedTmvcGuard,
  formatStagedTmvcAdvisory,
} from "#missions/staged-tmvc-guard.js";
import { missionOwnPaths } from "#missions/mission-verify/run-record.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

/** The pre-commit TMVC guard on the staged index: advisory, blocking when strict (or GANTRY_TMVC_GUARD_STRICT=1). */
export const runTmvcGuard = (options: { mission: string; strict?: boolean }): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const workspace = yield* loadWorkspaceEffect();
      const resolved = yield* resolveRuntimeEnv(workspace, options.mission);
      const result = yield* evaluateStagedTmvcGuard({
        repoRoot: workspace.root,
        manifest: workspace.manifest,
        skillKey: resolved.skill_key,
        scope: resolved.scope,
        own: missionOwnPaths(resolved.mission_file, resolved.msn_id),
      });
      for (const line of formatStagedTmvcAdvisory(result)) (result.ok && !result.skipped ? logInfo : logWarn)(line);
      const strict = options.strict === true || process.env.GANTRY_TMVC_GUARD_STRICT === "1";
      if (!result.skipped && !result.ok && strict) setExitCode(EXIT_CODE.FAILURE);
    }),
  );
