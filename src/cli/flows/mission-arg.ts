import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { Effect } from "effect";
import type { FsError, FsService } from "#git/services.js";
import { exists } from "#missions/git-io.js";

import { formatRepoRelative } from "#core/posix-path.js";
import { currentReporter, type Reporter } from "../output/reporter.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { resolveMissionFilePath, resolvePinnedMission } from "#missions/mission/resolution.js";

export type MissionSource = "flag" | "pin";

export interface ResolvedMissionArg {
  /** Repo-relative POSIX-ish mission path for display and parseMissionFile. */
  missionRel: string;
  missionAbs: string;
  source: MissionSource;
}

const MISSION_REQUIRED_HINT =
  "gantry mission pin .gitagent/missions/<file>.yaml  # then re-run without --mission";

/**
 * Resolve mission for verify/runtime env.
 * Order: explicit `--mission` flag, then pin/env/legacy active-mission paths.
 * No positional args (verify/scan keep flag→pin only).
 */
export function resolveMissionArgEffect(repoRoot: string, explicit?: string): Effect.Effect<ResolvedMissionArg, Refusal | FsError, FsService> {
  const found = (abs: string, source: MissionSource): ResolvedMissionArg => ({ missionRel: formatRepoRelative(repoRoot, abs), missionAbs: abs, source });
  return Effect.gen(function* () {
    const trimmed = explicit?.trim();
    if (trimmed) {
      const abs = resolveMissionFilePath(repoRoot, trimmed);
      if (yield* exists(abs)) return found(abs, "flag");
      return yield* refusal(GXT_ERROR.PARSE_ERROR, `gantry: mission not found at ${trimmed}`, { hint: MISSION_REQUIRED_HINT, exitCode: 2 });
    }
    const pinRel = yield* resolvePinnedMission(repoRoot, { profile: "full" });
    const pinAbs = pinRel ? resolveMissionFilePath(repoRoot, pinRel) : null;
    if (pinAbs !== null && (yield* exists(pinAbs))) return found(pinAbs, "pin");
    return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, "gantry: --mission is required (or pin a mission first)", { hint: MISSION_REQUIRED_HINT, exitCode: 2 });
  });
}

/** {@link resolveMissionArgEffect} for the callers not on Effect yet (runtime S5.9b, verify S5.9c). */
export function resolveMissionArg(repoRoot: string, explicit?: string): ResolvedMissionArg {
  return runBridgeSync(resolveMissionArgEffect(repoRoot, explicit), bridgePlatform());
}

/** Human banner when mission came from pin (skipped in JSON / explicit --mission). */
export function emitPinnedMissionBanner(
  resolved: ResolvedMissionArg,
  opts?: { json?: boolean },
  reporter: Reporter = currentReporter(),
): void {
  if (opts?.json) return;
  if (resolved.source !== "pin") return;
  reporter.info(`[gantry] Using pinned mission: ${resolved.missionRel}`);
}
