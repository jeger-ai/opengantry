import { Effect } from "effect";
import { setExitCode } from "../output/cli-io.js";
import { Reporter, currentReporter } from "../output/reporter.js";
import { initFailurePayload } from "#missions/mission-verify/payload.js";
import { emitVerifyDocument } from "../flows/verify-presenters.js";
import type { VerifyOptions } from "../flows/verify-options.js";
import { resolveDefaultChangedBaseRef } from "#missions/mission-changed.js";
import { discoverChangedMissionFiles } from "#missions/mission-verify/engine.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import type { FsService, GitService } from "#git/services.js";
import { type CommandEffect, settled } from "../output/command-boundary.js";
import { reportUserFacingError } from "../output/errors.js";
import { runVerifyCore } from "../flows/verify-run.js";

function structuredVerifyOutput(options: VerifyOptions): boolean {
  return options.json === true || options.format !== undefined;
}

/** Boundary reporter: structured document on stdout, human error otherwise. */
function reportVerifyBoundaryError(e: unknown, options: VerifyOptions, reporter: Reporter): Effect.Effect<void, never, GitService | FsService> {
  if (!structuredVerifyOutput(options)) return Effect.sync(() => reportUserFacingError(e));
  return Effect.gen(function* () {
    const payload = initFailurePayload(e);
    const workspace = yield* settled(loadWorkspaceEffect());
    yield* emitVerifyDocument(payload, options, reporter, { root: workspace.ok ? workspace.value.root : undefined });
    setExitCode(payload.exit_code);
  });
}

/** Flags of `--contract` that a mission's verify would ignore. */
const CONTRACT_ONLY = ["base", "worktree", "quick", "baseline", "baselineFile", "checkResult", "out", "criticalityRecord", "allowedSigners", "certificateIdentity", "certificateOidcIssuer"];

function incompatibleOptions(options: VerifyOptions): string | null {
  const exporting = Boolean(options.exportPath?.trim());
  if (options.fix === true && structuredVerifyOutput(options)) {
    return "The --fix flag cannot be used with structured output (--json or --format json|sarif|junit). Automated repair is not supported in structured output mode.";
  }
  if (options.changedMissions === true && exporting) return "gantry verify --export cannot be used with --changed-missions (one envelope per mission file).";
  if (options.breakGlass === true && exporting) return "gantry verify --export needs a passing verify; --break-glass skips it.";
  if (options.sign !== undefined && (options.sign !== true || !exporting)) {
    return "gantry verify --mission: --sign takes no value and signs the --export envelope (keyless is --contract only).";
  }
  if (options.changedMissions === true && options.mission) return "Use either --mission or --changed-missions, not both.";
  const foreign = CONTRACT_ONLY.find((o) => (options as Record<string, unknown>)[o] !== undefined);
  if (foreign) return `gantry verify: --${foreign.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} goes with --contract${foreign === "base" ? "; for a mission name the base with --base-ref" : ""}.`;
  return null;
}

const assertVerifyOptionsCompatible = (options: VerifyOptions): Effect.Effect<void, Refusal> => {
  const problem = incompatibleOptions(options);
  return problem === null ? Effect.void : refusal(GXT_ERROR.INVALID_ARGUMENT, problem, { exitCode: 2 });
};

const runVerifyChangedMissions = (options: VerifyOptions, reporter: Reporter) =>
  Effect.gen(function* () {
    const { root } = yield* loadWorkspaceEffect();
    const baseRef = options.baseRef?.trim() || (yield* resolveDefaultChangedBaseRef(root));
    const missions = yield* discoverChangedMissionFiles(root, baseRef);
    if (missions.length === 0) {
      reporter.info(`gantry verify: no changed mission files vs ${baseRef}`);
      if (structuredVerifyOutput(options)) yield* emitVerifyDocument(null, options, reporter);
      return 0;
    }
    if (missions.length > 1 && structuredVerifyOutput(options)) {
      return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, `gantry verify --changed-missions: --json and --format print one document, and ${String(missions.length)} mission files changed vs ${baseRef}`, {
        exitCode: 2,
        hint: `Run gantry verify --mission <file> for each: ${missions.join(", ")}`,
      });
    }
    let worstExit = 0;
    for (const mission of missions) {
      reporter.info(`gantry verify: ${mission} (changed vs ${baseRef})`);
      const result = yield* runVerifyCore({ ...options, mission, changedMissions: false }, reporter);
      if (!result.ok) worstExit = Math.max(worstExit, result.exitCode);
    }
    return worstExit;
  });

/**
 * The verify command. Its one reporter comes from its options (--json, --format, --audience); an in-process caller
 * that sets no audience inherits the command's.
 */
export const runVerify = (options: VerifyOptions): CommandEffect =>
  Effect.gen(function* () {
    const reporter = Reporter.forVerify({ ...options, audience: options.audience ?? currentReporter().audience });
    const body = options.changedMissions
      ? runVerifyChangedMissions(options, reporter)
      : Effect.map(runVerifyCore(options, reporter), (result) => (result.ok ? 0 : result.exitCode));
    const outcome = yield* settled(Effect.andThen(assertVerifyOptionsCompatible(options), body));
    if (!outcome.ok) yield* reportVerifyBoundaryError(outcome.error, options, reporter);
    else if (outcome.value !== 0) setExitCode(outcome.value);
  });
