/**
 * Curated in-process API for external runtimes (iii worker, daemons).
 * Do not deep-import dist/ modules — use this entry only.
 *
 * What reads or runs something returns an Effect (#400 §5, S6.2). Run it with this entry's own runtime:
 * `Effect.runPromise(verifyMission(input).pipe(Effect.provide(KernelLive)))`.
 */
import { Effect, type Layer } from "effect";
import type { Manifest } from "#core/manifest.js";
import type { ParsedMission } from "#core/mission-types.js";
import type { Refusal } from "#core/refusal.js";
import { PlatformLive } from "#git/platform.js";
import type { FsError, FsService } from "#git/services.js";
import { loadManifestEffect } from "#missions/manifest.js";
import type { MissionVerifyEnv } from "#missions/mission-verify/io.js";
import { buildVerifyResultPayload, type VerifyResultPayload } from "#missions/mission-verify/payload.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import type { VerifyOptions } from "./flows/verify-options.js";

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
export { buildVerifyResultPayload };
export type { Manifest, ParsedMission, VerifyOptions, VerifyResultPayload };

/** The services the kernel's Effects run over: GitService, FsService and ProcService. */
export type KernelEnv = MissionVerifyEnv;
export const KernelLive: Layer.Layer<KernelEnv> = PlatformLive;

export interface VerifyMissionInput {
  repoRoot: string;
  missionRelPath: string;
  options?: VerifyOptions;
}

/** Manifest and mission for middleware scope checks (no verify run); fails when either is missing or refused. */
export function loadGovernanceBundle(repoRoot: string, missionRelPath: string): Effect.Effect<{ manifest: Manifest; mission: ParsedMission }, Refusal | FsError, FsService> {
  return Effect.all({ manifest: loadManifestEffect(repoRoot), mission: parseMissionFile(repoRoot, missionRelPath) });
}

/** Run every verify phase in process; a failed verify is a payload with `status: "failed"`, not a failure of the Effect. */
export function verifyMission(input: VerifyMissionInput): Effect.Effect<VerifyResultPayload, Refusal | FsError, KernelEnv> {
  return Effect.flatMap(loadGovernanceBundle(input.repoRoot, input.missionRelPath), ({ manifest, mission }) =>
    buildVerifyResultPayload(input.repoRoot, manifest, mission, input.options ?? {}),
  );
}
