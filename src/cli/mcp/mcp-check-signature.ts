import { Effect } from "effect";
import { logWarn } from "../output/cli-io.js";
import { settled } from "../output/command-boundary.js";
import { formatRepoRelative } from "#core/posix-path.js";
import { isRefusal } from "#core/refusal.js";
import { exists } from "#missions/git-io.js";
import { assertPlannerMissionProof } from "#missions/git/git-proof.js";
import { mcpError, resolveGuardedMissionAbs, type CheckSignatureResult, type McpTool } from "./mcp-governance-shared.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export function handleCheckSignature(missionFilePath: string): McpTool<CheckSignatureResult> {
  return Effect.gen(function* () {
    const { root } = yield* loadWorkspaceEffect();
    const resolution = yield* resolveGuardedMissionAbs(root, missionFilePath);
    if (resolution.kind === "denied") return resolution.error;
    const missionAbs = resolution.missionAbs;
    if (!(yield* exists(missionAbs))) return mcpError("MISSION_NOT_FOUND", `mission file not found: ${missionFilePath}`, true);

    const warnings: string[] = [];
    const mission_file_path = formatRepoRelative(root, missionAbs);
    const proof = yield* settled(assertPlannerMissionProof(root, missionAbs, { warnings }));
    if (!proof.ok) {
      if (!isRefusal(proof.error)) return yield* Effect.fail(proof.error);
      return { status: "signature_missing", msn_id: "unknown", mission_file_path, message: proof.error.message, next_tools: [] };
    }
    for (const w of warnings) logWarn(w);
    const msnId = proof.value;
    return {
      status: "signature_valid",
      msn_id: msnId,
      mission_file_path,
      message: `Planner signature valid for ${msnId}. You may pin the mission and begin executor execution.`,
      next_tools: ["gxt_pin_mission", "gxt_runtime_env"],
    };
  });
}
