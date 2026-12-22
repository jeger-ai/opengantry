import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { formatRepoRelative } from "#core/posix-path.js";
import { DraftTokenRefused, verifyDraftToken } from "#missions/draft-token.js";
import { runLegislate, type LegislateOptions } from "../flows/legislate.js";
import {
  mcpError,
  mcpWriteDenied,
  type ExecuteLegislationResult,
  type McpErrorBody,
} from "./mcp-governance-shared.js";
import { assertMcpMissionWritePath, isMcpWriteDenied } from "#missions/substrate-write-guard.js";
import { loadWorkspace } from "#missions/workspace.js";

export function handleExecuteLegislation(
  draftToken: string,
): ExecuteLegislationResult | { status: "error"; error: McpErrorBody } {
  const { root } = loadWorkspace();

  let payload;
  try {
    payload = verifyDraftToken(root, draftToken, { consume: true });
  } catch (err) {
    if (err instanceof DraftTokenRefused) {
      return mcpError(err.code, err.message, err.retryable);
    }
    throw err;
  }

  const legislateOpts: LegislateOptions = {
    intent: payload.title,
    msn: payload.msn_id,
    skillKey: payload.skill_key,
    gateCommand: payload.gate_command,
    gateSuccessSubstring: payload.gate_success_substring,
    gateAdapter: payload.gate_adapter,
    paths: payload.declared_paths,
    interrogation: {
      source: "draft_token",
      rows: payload.interrogation,
      sha256: payload.interrogation_sha256,
    },
    contract: payload.contract ?? null,
  };

  const result = runBridgeSync(runLegislate(legislateOpts), bridgePlatform());
  if (!result.ok) {
    return mcpError("LEGISLATE_FAILED", "gantry legislate failed; check skill_key, msn, or output path", true);
  }

  const missionRel = formatRepoRelative(root, result.missionAbs);
  try {
    assertMcpMissionWritePath(missionRel);
  } catch (err) {
    if (isMcpWriteDenied(err)) return mcpWriteDenied(err);
    throw err;
  }
  const escapedTitle = payload.title.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  const commitMessage = `[${payload.msn_id}] Legislate ${escapedTitle}`;
  const suggestedHumanAction = `git add ${missionRel} && git commit -m "${commitMessage}"`;

  return {
    status: "pending_signature",
    msn_id: payload.msn_id,
    mission_file_path: missionRel,
    suggested_human_action: suggestedHumanAction,
    commit_message: commitMessage,
    commit_target: missionRel,
    requires_planner_commit: true,
    next_tool: "gxt_check_signature",
  };
}
