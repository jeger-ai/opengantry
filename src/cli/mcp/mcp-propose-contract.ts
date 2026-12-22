import { Effect } from "effect";
import { errorMessage } from "#core/user-error.js";
import { settled } from "../output/command-boundary.js";
import { contractSha256, normalizeContract } from "#missions/contract/contract-hash.js";
import { resolveEffectiveScope } from "#missions/contract/effective-scope.js";
import { formatContractBlock } from "#missions/contract/format.js";
import { proposeContract } from "#missions/contract/propose.js";
import { resolveSkillKeyForLegislation } from "../flows/legislate.js";
import { mcpError, type McpTool } from "./mcp-governance-shared.js";
import type { MissionContract } from "#core/contract-types.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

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

export function handleProposeContract(input: ProposeContractMcpInput): McpTool<ProposeContractMcpResult> {
  return Effect.gen(function* () {
    if (!input.intent?.trim()) {
      return mcpError("VALIDATION_ERROR", "intent is required", true);
    }
    if (!input.skill_key?.trim()) {
      return mcpError("VALIDATION_ERROR", "skill_key is required for gxt_propose_contract", true);
    }
    const { root, manifest } = yield* loadWorkspaceEffect();
    const resolved = yield* resolveSkillKeyForLegislation({
      root,
      manifest,
      intent: input.intent.trim(),
      skillKey: input.skill_key.trim(),
    });
    if (!resolved.ok) {
      return mcpError(resolved.kind === "unknown_skill" ? "UNKNOWN_SKILL" : "VALIDATION_ERROR", resolved.reason, true);
    }
    const skillKey = resolved.skillKey;

    const proposed = yield* proposeContract({
      root,
      manifest,
      intent: input.intent.trim(),
      skillKey,
      paths: input.paths,
    });
    const contract = normalizeContract(proposed.contract);
    const scope = yield* settled(resolveEffectiveScope({ manifest, skillKey, contract }));
    if (!scope.ok) return mcpError("CONTRACT_SCOPE_ESCAPE", errorMessage(scope.error), true);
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
  });
}
