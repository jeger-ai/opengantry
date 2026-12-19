import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { missionVerifyBridge } from "#missions/mission-verify/io.js";
import { runBridgePromise } from "#core/run-bridge.js";
/**
 * Curated in-process API for external runtimes (iii worker, daemons).
 * Do not deep-import dist/ modules — use this entry only.
 */
export {
  evaluateScope,
  evaluateFunctionScope,
  isPromoteClassFunctionId,
  type EvaluateScopeInput,
  type ScopeEvaluationResult,
  type ScopeEvaluationKind,
} from "#missions/kernel-evaluate-scope.js";

export type { VerifyOptions } from "./flows/verify-options.js";
// MSN-0452 (#400 S3.3b, owner decision: flip now): a gate adapter is an Effect over ProcService and FsService.
export type { GateExecAdapter, GateExecContext, GateExecError, GateExecutionResult } from "#missions/gate-adapters/gate-adapter-types.js";
export type { VerifyResultPayload } from "#missions/mission-verify/payload.js";
// MSN-0451 (#400 S3.3a, owner decision: flip now, ahead of S6.1): buildVerifyResultPayload is an Effect. Run it with
// `Effect.runPromise(op.pipe(Effect.provide(KernelLive)))`; KernelEnv and KernelLive are interim (GitService, FsService
// and ProcService on PlatformLive) until S6.1 settles the kernel's services. verifyMission stays a Promise for now.
export { buildVerifyResultPayload } from "#missions/mission-verify/payload.js";
export type KernelEnv = MissionVerifyEnv;
export const KernelLive: Layer.Layer<KernelEnv> = PlatformLive;

import type { Layer } from "effect";
import { PlatformLive } from "#git/platform.js";
import type { MissionVerifyEnv } from "#missions/mission-verify/io.js";
import type { Manifest } from "#core/manifest.js";
import type { ParsedMission } from "#core/mission-types.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import { loadManifest } from "#missions/manifest.js";
import type { VerifyOptions } from "./flows/verify-options.js";
import type { VerifyResultPayload } from "#missions/mission-verify/payload.js";
import { buildVerifyResultPayload } from "#missions/mission-verify/payload.js";

export interface VerifyMissionInput {
  repoRoot: string;
  missionRelPath: string;
  options?: VerifyOptions;
}

/** Run full verify phases in-process and return structured JSON payload. */
export async function verifyMission(input: VerifyMissionInput): Promise<VerifyResultPayload> {
  const manifest = loadManifest(input.repoRoot);
  const mission = runBridgeSync(parseMissionFile(input.repoRoot, input.missionRelPath), bridgePlatform());
  const options = input.options ?? {};
  return runBridgePromise(buildVerifyResultPayload(input.repoRoot, manifest, mission, options), missionVerifyBridge());
}

/** Load manifest + mission for middleware scope checks (no verify run). */
export function loadGovernanceBundle(repoRoot: string, missionRelPath: string) {
  return {
    manifest: loadManifest(repoRoot),
    mission: runBridgeSync(parseMissionFile(repoRoot, missionRelPath), bridgePlatform()),
  };
}

export type { Manifest, ParsedMission };
