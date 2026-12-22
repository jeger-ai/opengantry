import { Effect } from "effect";
import path from "node:path";
import { settled } from "../output/command-boundary.js";
import { FsService } from "#git/services.js";
import { writeAgentErrorPayload, type AgentErrorPayload } from "#missions/error-payloads.js";
import type { ForbiddenViolation } from "#missions/forbidden-scan.js";
import { exists } from "#missions/git-io.js";
import type { RuntimeExecResult } from "#missions/runtime-exec.js";
import { errorMessage } from "#core/user-error.js";
import { verifyResultPayloadFromOptions } from "../flows/verify-run.js";
import type { VerifyResultPayload } from "#missions/mission-verify/payload.js";
import { pinActiveMission, resolvePinnedMission } from "#missions/mission/resolution.js";
import { resolveRuntimeEnv, resolvedRuntimeEnvToJsonPayload } from "#missions/runtime-env.js";
import { runRuntimeExec } from "#missions/runtime-exec.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { mcpError, resolveGuardedMissionAbs, type LastErrorResult, type McpTool, type PinMissionResult, type ResolveMissionResult } from "./mcp-governance-shared.js";

type RuntimeEnvMcpResult = { status: "ok"; env: Record<string, string> };

export type RuntimeExecMcpResult =
  | { status: "success"; exit_code: number; flight_id: string }
  | {
      status: Exclude<RuntimeExecResult["status"], "success">;
      exit_code: number;
      violations: ForbiddenViolation[];
      agent_error: AgentErrorPayload;
    };

/** `body`, with any failure as the error result `code`. */
const orError = <A>(code: string, body: McpTool<A>): McpTool<A> => Effect.map(settled(body), (r) => (r.ok ? r.value : mcpError(code, errorMessage(r.error), true)));

export function handleRuntimeEnv(missionFilePath: string): McpTool<RuntimeEnvMcpResult> {
  const resolved = Effect.flatMap(loadWorkspaceEffect(), (workspace) => resolveRuntimeEnv(workspace, missionFilePath));
  return orError("RUNTIME_ENV_FAILED", Effect.map(resolved, (env) => ({ status: "ok", env: resolvedRuntimeEnvToJsonPayload(env) })));
}

export const handleVerify = (input: { mission_file_path: string; pre_push?: boolean; skip_stale_evidence?: boolean; ci?: boolean }): McpTool<VerifyResultPayload> =>
  verifyResultPayloadFromOptions({
    mission: input.mission_file_path,
    prePush: input.pre_push === true,
    skipStaleEvidence: input.skip_stale_evidence === true,
    ci: input.ci === true,
  });

export type RuntimeExecMcpInput = {
  mission_file_path: string;
  command: string[];
  cwd?: string;
  timeout_ms?: number;
};

export function handleRuntimeExec(input: RuntimeExecMcpInput): McpTool<RuntimeExecMcpResult> {
  const body = Effect.gen(function* () {
    const workspace = yield* loadWorkspaceEffect();
    const resolved = yield* resolveRuntimeEnv(workspace, input.mission_file_path);
    const result = yield* runRuntimeExec(workspace, {
      mission: input.mission_file_path,
      workerCommand: input.command,
      cwd: input.cwd,
      timeoutMs: input.timeout_ms,
      streamOutput: false,
    });
    if (result.status === "success") return { status: result.status, exit_code: result.exitCode, flight_id: result.flightId };
    const agent_error = yield* writeAgentErrorPayload(workspace.root, resolved, result);
    return { status: result.status, exit_code: result.exitCode, violations: result.violations, agent_error };
  });
  return orError("RUNTIME_EXEC_FAILED", body);
}

export function handleLastError(): McpTool<LastErrorResult> {
  return Effect.gen(function* () {
    const { root } = yield* loadWorkspaceEffect();
    const errPath = path.join(root, ".gitagent", "history", ".ignored-last-error.json");
    if (!(yield* exists(errPath))) return { status: "empty", message: "No last error recorded." };
    const payload = Effect.map((yield* FsService).readText(errPath), (text) => JSON.parse(text) as AgentErrorPayload);
    const read = yield* settled(payload);
    return read.ok ? { status: "found", payload: read.value } : { status: "error", message: "Failed to parse last error file." };
  });
}

export function handlePinMission(missionFilePath: string): McpTool<PinMissionResult> {
  return Effect.gen(function* () {
    const { root } = yield* loadWorkspaceEffect();
    const resolution = yield* resolveGuardedMissionAbs(root, missionFilePath);
    if (resolution.kind === "denied") return resolution.error;
    const pinned = yield* settled(pinActiveMission(root, resolution.missionAbs));
    if (!pinned.ok) return mcpError("MISSION_NOT_FOUND", `mission file not found: ${missionFilePath}`, true);
    return { status: "pinned", mission_file_path: pinned.value, message: `Pinned active mission: ${pinned.value}` };
  });
}

export function handleResolveMission(explicit?: string): McpTool<ResolveMissionResult> {
  return Effect.gen(function* () {
    const { root } = yield* loadWorkspaceEffect();
    const resolved = yield* resolvePinnedMission(root, { explicit, profile: "full" });
    if (resolved) return { status: "resolved", mission_file_path: resolved };
    return { status: "unpinned", mission_file_path: null, message: "No active mission pinned. Run Mission Architect / gxt_draft_legislation first." };
  });
}
