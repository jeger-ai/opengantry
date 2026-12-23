import { Effect } from "effect";
import { settled } from "../output/command-boundary.js";
import { formatRepoRelative } from "#core/posix-path.js";
import { DraftTokenRefused, verifyDraftTokenEffect } from "#missions/draft-token.js";
import { runLegislate, type LegislateOptions } from "../flows/legislate.js";
import {
  mcpError,
  deniedWrite,
  type ExecuteLegislationResult,
  type McpTool,
} from "./mcp-governance-shared.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export function handleExecuteLegislation(draftToken: string): McpTool<ExecuteLegislationResult> {
  return Effect.gen(function* () {
    const { root } = yield* loadWorkspaceEffect();

    const verified = yield* settled(verifyDraftTokenEffect(root, draftToken, { consume: true }));
    if (!verified.ok) {
      if (verified.error instanceof DraftTokenRefused) return mcpError(verified.error.code, verified.error.message, verified.error.retryable);
      return yield* Effect.fail(verified.error);
    }
    const payload = verified.value;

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

    const result = yield* runLegislate(legislateOpts);
    if (!result.ok) {
      return mcpError("LEGISLATE_FAILED", "gantry legislate failed; check skill_key, msn, or output path", true);
    }

    const missionRel = formatRepoRelative(root, result.missionAbs);
    const denied = yield* deniedWrite(missionRel);
    if (denied) return denied;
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
  });
}
