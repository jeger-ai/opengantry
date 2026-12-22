import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { contractSha256, normalizeContract } from "#missions/contract/contract-hash.js";
import { resolveEffectiveScope } from "#missions/contract/effective-scope.js";
import { formatContractBlock } from "#missions/contract/format.js";
import { proposeContract } from "#missions/contract/propose.js";
import { resolveSkillKeyForLegislation } from "../flows/legislate.js";
import { mcpError, type McpErrorBody } from "./mcp-governance-shared.js";
import type { MissionContract } from "#core/contract-types.js";
import { loadWorkspace } from "#missions/workspace.js";

export interface ProposeContractMcpInput {
  intent: string;
  skill_key?: string;
  paths?: string[];
}

export interface ProposeContractMcpResult {
  status: "ok";
  skill_key: string;
  contract: MissionContract;
  contract_sha256: string;
  gate_command: string;
  gate_success_substring: string | null;
  rationale: string[];
  block: string;
}

export function handleProposeContract(
  input: ProposeContractMcpInput,
): ProposeContractMcpResult | { status: "error"; error: McpErrorBody } {
  if (!input.intent?.trim()) {
    return mcpError("VALIDATION_ERROR", "intent is required", true);
  }
  if (!input.skill_key?.trim()) {
    return mcpError("VALIDATION_ERROR", "skill_key is required for gxt_propose_contract", true);
  }
  const { root, manifest } = loadWorkspace();
  const resolved = runBridgeSync(resolveSkillKeyForLegislation({
    root,
    manifest,
    intent: input.intent.trim(),
    skillKey: input.skill_key.trim(),
  }), bridgePlatform());
  if (!resolved.ok) {
    return mcpError(resolved.kind === "unknown_skill" ? "UNKNOWN_SKILL" : "VALIDATION_ERROR", resolved.reason, true);
  }
  const skillKey = resolved.skillKey;

  const proposed = runBridgeSync(proposeContract({
    root,
    manifest,
    intent: input.intent.trim(),
    skillKey,
    paths: input.paths,
  }), bridgePlatform());
  const contract = normalizeContract(proposed.contract);
  try {
    runBridgeSync(resolveEffectiveScope({ manifest, skillKey, contract }), bridgePlatform());
  } catch (e) {
    return mcpError("CONTRACT_SCOPE_ESCAPE", e instanceof Error ? e.message : String(e), true);
  }
  return {
    status: "ok",
    skill_key: skillKey,
    contract,
    contract_sha256: contractSha256(contract),
    gate_command: proposed.gate.command,
    gate_success_substring: proposed.gate.successSubstring,
    rationale: proposed.rationale,
    block: formatContractBlock(contract, proposed.gate),
  };
}
