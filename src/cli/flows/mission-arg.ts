import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import fs from "node:fs";

import { formatRepoRelative } from "#core/posix-path.js";
import { currentReporter, type Reporter } from "../output/reporter.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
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
export function resolveMissionArg(repoRoot: string, explicit?: string): ResolvedMissionArg {
  const trimmed = explicit?.trim();
  if (trimmed) {
    const abs = resolveMissionFilePath(repoRoot, trimmed);
    if (!fs.existsSync(abs)) {
      throw refusal(
        GXT_ERROR.PARSE_ERROR,
        `gantry: mission not found at ${trimmed}`,
        { hint: MISSION_REQUIRED_HINT, exitCode: 2 },
      );
    }
    return {
      missionRel: formatRepoRelative(repoRoot, abs),
      missionAbs: abs,
      source: "flag",
    };
  }

  const pinRel = runBridgeSync(resolvePinnedMission(repoRoot, { profile: "full" }), bridgePlatform());
  if (pinRel) {
    const abs = resolveMissionFilePath(repoRoot, pinRel);
    if (fs.existsSync(abs)) {
      return {
        missionRel: formatRepoRelative(repoRoot, abs),
        missionAbs: abs,
        source: "pin",
      };
    }
  }

  throw refusal(
    GXT_ERROR.INVALID_ARGUMENT,
    "gantry: --mission is required (or pin a mission first)",
    { hint: MISSION_REQUIRED_HINT, exitCode: 2 },
  );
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
