/**
 * Curated in-process API for external runtimes (iii worker, daemons).
 * Do not deep-import dist/ modules — use this entry only.
 *
 * What reads or runs something returns an Effect (#400 §5, S6.2), and its name ends in `Effect` (MSN-0511). Run it with
 * this entry's own runtime: `Effect.runPromise(verifyMissionEffect(input).pipe(Effect.provide(KernelLive)))`.
 */
import { Effect, type Layer } from "effect";
import type { Manifest } from "#core/manifest.js";
import type { ParsedMission } from "#core/mission-types.js";
import type { Refusal } from "#core/refusal.js";
import { PlatformLive } from "#git/platform.js";
import type { FsError, FsService } from "#git/services.js";
import { loadManifestEffect } from "#missions/manifest.js";
import type { MissionVerifyEnv } from "#missions/mission-verify/io.js";
import type { VerifyEvaluation } from "#missions/mission-verify/options.js";
import { buildVerifyResultPayload, type VerifyResultPayload } from "#missions/mission-verify/payload.js";
import { parseMissionFile } from "#missions/mission/parser.js";

export { Cause, Effect, Exit, Layer } from "effect";
export { isRefusal, type Refusal } from "#core/refusal.js";
export type { FsError } from "#git/services.js";
export {
  evaluateScope,
  evaluateFunctionScope,
  isPromoteClassFunctionId,
  type EvaluateScopeInput,
  type ScopeEvaluationResult,
  type ScopeEvaluationKind,
} from "#missions/kernel-evaluate-scope.js";
export type { GateExecAdapter, GateExecContext, GateExecError, GateExecutionResult } from "#missions/gate-adapters/gate-adapter-types.js";
export { buildVerifyResultPayload as buildVerifyResultPayloadEffect };
/** What a verify evaluates; the command's presentation flags (--json, --sign, --export) are not options of the library. */
export type { VerifyEvaluation as VerifyOptions };
export type { Manifest, ParsedMission, VerifyResultPayload };

/** The services the kernel's Effects run over: GitService, FsService and ProcService. */
export type KernelEnv = MissionVerifyEnv;
export const KernelLive: Layer.Layer<KernelEnv> = PlatformLive;

export interface VerifyMissionInput {
  repoRoot: string;
  missionRelPath: string;
  options?: VerifyEvaluation;
}

/** Manifest and mission for middleware scope checks (no verify run); fails when either is missing or refused. */
export function loadGovernanceBundleEffect(repoRoot: string, missionRelPath: string): Effect.Effect<{ manifest: Manifest; mission: ParsedMission }, Refusal | FsError, FsService> {
  return Effect.all({ manifest: loadManifestEffect(repoRoot), mission: parseMissionFile(repoRoot, missionRelPath) });
}

/** Run every verify phase in process; a failed verify is a payload with `status: "failed"`, not a failure of the Effect. */
export function verifyMissionEffect(input: VerifyMissionInput): Effect.Effect<VerifyResultPayload, Refusal | FsError, KernelEnv> {
  return Effect.flatMap(loadGovernanceBundleEffect(input.repoRoot, input.missionRelPath), ({ manifest, mission }) =>
    buildVerifyResultPayload(input.repoRoot, manifest, mission, input.options ?? {}),
  );
}
