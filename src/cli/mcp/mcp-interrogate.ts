import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { loadWorkspace } from "#missions/workspace.js";
import { mcpError, type McpErrorBody } from "./mcp-governance-shared.js";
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

export type InterrogateMcpResult = InterrogateResult | { status: "error"; error: McpErrorBody };

export function handleInterrogate(input: InterrogateMcpInput): InterrogateMcpResult {
  const intent = input.intent?.trim();
  if (!intent) {
    return mcpError("VALIDATION_ERROR", "intent is required", true);
  }
  const { root, manifest } = loadWorkspace();
  const skillKeyRaw = input.skill_key?.trim() || "gantry";
  const skillKey = skillKeyRaw;
  const gate = resolveLegislateGateOptions({
    gateCommand: input.gate_command,
    gateSuccessSubstring: input.gate_success_substring,
  });

  return runBridgeSync(runInterrogate({
    root,
    manifest,
    intent,
    skillKey,
    gateCommand: gate.command,
    gateSuccessSubstring: gate.successSubstring,
    paths: input.paths ?? [],
    interrogation: input.interrogation,
  }), bridgePlatform());
}
