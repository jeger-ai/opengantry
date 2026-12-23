import { Effect } from "effect";
import { type CommandEnv, settled } from "../output/command-boundary.js";
import type { AgentErrorPayload } from "#missions/error-payloads.js";
import type { GateAdapterId } from "#core/gate-adapter.js";
import type { MissionContract } from "#core/contract-types.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { assertMcpMissionWritePath, isMcpWriteDenied } from "#missions/substrate-write-guard.js";
import type { Refusal } from "#core/refusal.js";
import { resolveMissionFilePath } from "#missions/mission/resolution.js";
import type { InterrogationRow } from "#core/interrogation.js";

export interface McpErrorBody {
  code: string;
  message: string;
  retryable: boolean;
}

export interface DraftLegislationInput {
  title: string;
  msn_id: string;
  skill_key: string;
  gate_command: string;
  gate_success_substring?: string;
  gate_adapter?: GateAdapterId;
  paths?: string[];
  interrogation: InterrogationRow[];
  interrogation_sha256?: string;
  declared_paths?: string[];
  contract?: MissionContract;
}

export interface DraftLegislationResult {
  status: "awaiting_human_approval";
  draft_token: string;
  chat_message_to_user: string;
  expires_at: string;
  requires_planner_commit: true;
}

export interface ExecuteLegislationResult {
  status: "pending_signature";
  msn_id: string;
  mission_file_path: string;
  suggested_human_action: string;
  commit_message: string;
  commit_target: string;
  requires_planner_commit: true;
  next_tool: "gxt_check_signature";
}

export interface CheckSignatureResult {
  status: "signature_valid" | "signature_missing";
  msn_id: string;
  mission_file_path: string;
  message: string;
  next_tools?: string[];
}

export type PinMissionResult =
  | { status: "pinned"; mission_file_path: string; message: string }
  | { status: "error"; error: McpErrorBody };

export type ResolveMissionResult =
  | { status: "resolved"; mission_file_path: string }
  | {
      status: "unpinned";
      mission_file_path: null;
      message: string;
    };

export type LastErrorResult =
  | { status: "empty"; message: string }
  | { status: "found"; payload: AgentErrorPayload }
  | { status: "error"; message: string };

export function mcpError(code: string, message: string, retryable: boolean): McpFailure {
  return { status: "error", error: { code, message, retryable } };
}

function mcpWriteDenied(err: Refusal): McpFailure {
  return mcpError(GXT_ERROR.MCP_WRITE_DENIED, err.message, false);
}

/** The error result of a tool; the call itself succeeds (isError stays unset). */
export type McpFailure = { status: "error"; error: McpErrorBody };

/** A tool's handler: its result, or a failure the server returns as an isError result with the failure's message. */
export type McpTool<A> = Effect.Effect<A | McpFailure, unknown, CommandEnv>;

type GuardedMissionResolution =
  | { kind: "resolved"; missionAbs: string }
  | { kind: "denied"; error: McpFailure };

/** The write guard's verdict on `path`: null, or the error result of a denied write. */
export const deniedWrite = (path: string): Effect.Effect<McpFailure | null, unknown> =>
  Effect.flatMap(settled(Effect.sync(() => assertMcpMissionWritePath(path))), (r) => {
    if (r.ok) return Effect.succeed(null);
    return isMcpWriteDenied(r.error) ? Effect.succeed(mcpWriteDenied(r.error)) : Effect.fail(r.error);
  });

export const resolveGuardedMissionAbs = (root: string, missionFilePath: string): Effect.Effect<GuardedMissionResolution, unknown> =>
  Effect.map(deniedWrite(missionFilePath), (error) => (error ? { kind: "denied", error } : { kind: "resolved", missionAbs: resolveMissionFilePath(root, missionFilePath) }));
