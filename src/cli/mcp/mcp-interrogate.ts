import { Effect } from "effect";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { mcpError, type McpTool } from "./mcp-governance-shared.js";
import type { InterrogationRow } from "#core/interrogation.js";
import { runInterrogate, type InterrogateResult } from "#missions/interrogate/run.js";
import { resolveLegislateGateOptions } from "#missions/legislate/legislate-gate-options.js";

export interface InterrogateMcpInput {
  intent: string;
  msn_id: string;
  skill_key?: string;
  gate_command?: string;
  gate_success_substring?: string;
  paths?: string[];
  interrogation?: InterrogationRow[];
}

export function handleInterrogate(input: InterrogateMcpInput): McpTool<InterrogateResult> {
  const intent = input.intent?.trim();
  if (!intent) return Effect.succeed(mcpError("VALIDATION_ERROR", "intent is required", true));
  return Effect.gen(function* () {
    const { root, manifest } = yield* loadWorkspaceEffect();
    const gate = resolveLegislateGateOptions({ gateCommand: input.gate_command, gateSuccessSubstring: input.gate_success_substring });
    return yield* runInterrogate({
      root,
      manifest,
      intent,
      skillKey: input.skill_key?.trim() || "gantry",
      gateCommand: gate.command,
      gateSuccessSubstring: gate.successSubstring,
      paths: input.paths ?? [],
      interrogation: input.interrogation,
    });
  });
}
