import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { checkPerimeter } from "#missions/perimeter.js";
import { logError, logInfo, logWarn, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";
import type { GitService } from "#git/services.js";
import { gitRunOk, trimmedOrNull } from "#missions/git-io.js";
import { ensurePlannerAllowedSignersFile } from "#missions/planner-signature.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import type { PerimeterViolation } from "#missions/perimeter.js";

export interface PerimeterOptions {
  baseRef?: string;
  ci?: boolean;
  json?: boolean;
}

function resolveBaseRef(root: string, baseRef?: string): Effect.Effect<string, never, GitService> {
  const exists = (ref: string) => Effect.map(gitRunOk(root, ["rev-parse", "--verify", `${ref}^{commit}`]), (r) => trimmedOrNull(r) !== null);
  return Effect.gen(function* () {
    if (baseRef?.trim()) return baseRef.trim();
    for (const ref of ["origin/main", "main"]) if (yield* exists(ref)) return ref;
    return "HEAD~1";
  });
}

export const runPerimeter = (options: PerimeterOptions): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const { root, manifest } = yield* loadWorkspaceEffect();
      const baseRef = yield* resolveBaseRef(root, options.baseRef);
      if (options.ci === true) {
        yield* ensurePlannerAllowedSignersFile(root, baseRef);
      }
      const result = yield* checkPerimeter(root, manifest, { baseRef, ci: options.ci === true });

      if (options.json) {
        process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
        if (!result.ok) setExitCode(EXIT_CODE.FAILURE);
        return;
      }

      for (const advisory of result.advisories) {
        logWarn(advisory);
      }

      const hard: PerimeterViolation[] = result.violations.filter((v) => !v.advisoryOnly);
      for (const v of hard) {
        logError(v.reason);
      }

      if (hard.length > 0) {
        setExitCode(EXIT_CODE.FAILURE);
        return;
      }

      if (result.violations.length > 0 && options.ci !== true) {
        logInfo("gantry perimeter: advisory-only mode — no hard failures locally");
      } else {
        logInfo("gantry perimeter: OK");
      }
    }),
  );
