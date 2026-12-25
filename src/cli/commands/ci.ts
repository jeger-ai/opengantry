/** `gantry ci <check>`: the checks CI and the dev gate run (ADR-0052 step 5b; scripts/validate-gxt.sh and verify-pr-missions.sh folded in). */
import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { CLI_NAME } from "#core/constants.js";
import { logError, logInfo, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { checkMsnRange, checkUpgradeTmp, missionsForRange, type CiCheckResult } from "#missions/ci-checks.js";
import { revParse } from "#missions/git-io.js";
import { evaluateTrustedAutomationCommit, evaluateTrustedAutomationRange } from "#missions/trusted-automation.js";
import type { GitService } from "#git/services.js";
import { runVerifyCore } from "../flows/verify-run.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export interface CiRangeOptions {
  base?: string;
  head?: string;
}

function resolveRange(root: string, options: CiRangeOptions): Effect.Effect<{ baseSha: string; headSha: string }, Refusal, GitService> {
  return Effect.gen(function* () {
    const baseRef = options.base?.trim() || process.env.BASE_SHA?.trim() || "";
    const headRef = options.head?.trim() || process.env.HEAD_SHA?.trim() || "HEAD";
    if (!baseRef) {
      return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} ci: --base <ref> is required (or BASE_SHA in the environment)`, { hint: "gantry ci <check> --base origin/main --head HEAD", exitCode: 2 });
    }
    const baseSha = yield* revParse(root, baseRef);
    const headSha = yield* revParse(root, headRef);
    if (!baseSha) return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} ci: invalid base ref: ${baseRef}`, { exitCode: 2 });
    if (!headSha) return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} ci: invalid head ref: ${headRef}`, { exitCode: 2 });
    return { baseSha, headSha };
  });
}

function present(result: CiCheckResult): void {
  for (const line of result.lines) {
    if (result.failures.includes(line)) logError(line);
    else logInfo(line);
  }
  if (!result.ok) setExitCode(EXIT_CODE.FAILURE);
}

export const runCiMsnRange = (options: CiRangeOptions): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const { root, manifest } = yield* loadWorkspaceEffect();
      const { baseSha, headSha } = yield* resolveRange(root, options);
      present(yield* checkMsnRange(root, manifest, baseSha, headSha));
    }),
  );

export const runCiUpgradeTmp = (): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      present(yield* checkUpgradeTmp(root));
    }),
  );

export interface CiTrustedAutomationOptions extends CiRangeOptions {
  commit?: string;
}

/** Prints the trusted-automation verdict for one commit or a range; exit 0 when eligible, 1 otherwise. */
export const runCiTrustedAutomation = (options: CiTrustedAutomationOptions): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const { root, manifest } = yield* loadWorkspaceEffect();
      const commit = options.commit?.trim();
      const verdict = commit
        ? yield* evaluateTrustedAutomationCommit(root, manifest, (yield* revParse(root, commit)) ?? commit, `${commit}^`)
        : yield* Effect.flatMap(resolveRange(root, options), ({ baseSha, headSha }) => evaluateTrustedAutomationRange(root, manifest, baseSha, headSha));
      if (verdict.eligible) {
        logInfo(verdict.reason);
        return;
      }
      logError(`TRUSTED-AUTOMATION-DENY: ${verdict.reason}`);
      setExitCode(EXIT_CODE.FAILURE);
    }),
  );

/** Full verify on every mission file the range changed; a range that touches enforced paths needs one unless automation is trusted. */
export const runCiVerifyMissions = (options: CiRangeOptions): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const { root, manifest } = yield* loadWorkspaceEffect();
      const { baseSha, headSha } = yield* resolveRange(root, options);
      const outcome = yield* missionsForRange(root, manifest, baseSha, headSha);
      // A range into an integration branch: its own merges are reported whatever the verdict (MSN-0432).
      if (outcome.report) logInfo([`${CLI_NAME} ci verify-missions: the range's own merges (MSN-0432)`, ...outcome.report].join("\n"));
      switch (outcome.kind) {
        case "none":
        case "trusted":
          logInfo(`${CLI_NAME} ci verify-missions: ${outcome.message}`);
          return;
        case "fail":
          logError(`${CLI_NAME} ci verify-missions FAILED: ${outcome.message}`);
          setExitCode(EXIT_CODE.FAILURE);
          return;
        case "verify": {
          // The gate runs in this checkout and the record is read from it: they say nothing about another commit.
          if ((yield* revParse(root, "HEAD")) !== headSha) return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} ci verify-missions: --head ${headSha.slice(0, 12)} is not checked out`, { hint: `git checkout ${headSha}`, exitCode: 2 });
          if (outcome.release) logInfo(`${CLI_NAME} ci verify-missions: ${outcome.release}`);
          for (const mission of outcome.missions) {
            logInfo(`${CLI_NAME} ci verify-missions: ${CLI_NAME} verify --mission ${mission}`);
            const result = yield* runVerifyCore({ mission, baseRef: baseSha });
            if (!result.ok) {
              setExitCode(result.exitCode || 1);
              return;
            }
          }
          logInfo(`${CLI_NAME} ci verify-missions OK (${String(outcome.missions.length)} mission(s))`);
          return;
        }
        default: {
          const _exhaustive: never = outcome;
          return _exhaustive;
        }
      }
    }),
  );
