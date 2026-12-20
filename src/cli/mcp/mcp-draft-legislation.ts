import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { MSN_ID_PATTERN } from "#core/constants.js";
import { createDraftToken, DraftTokenRefused } from "#missions/draft-token.js";
import {
  mcpError,
  type DraftLegislationInput,
  type DraftLegislationResult,
  type McpErrorBody,
} from "./mcp-governance-shared.js";
import { manifestHasSkill } from "#missions/skill-key.js";
import { resolveLegislateGateOptions } from "#missions/legislate/legislate-gate-options.js";
import { runInterrogate } from "#missions/interrogate/run.js";
import { DEFAULT_GATE_ADAPTER } from "#core/gate-adapter.js";
import { loadWorkspace } from "#missions/workspace.js";
import { normalizeContract } from "#missions/contract/contract-hash.js";
import { resolveEffectiveScope } from "#missions/contract/effective-scope.js";
import { formatContractBlock } from "#missions/contract/format.js";
import { isGantryUserError } from "#core/user-error.js";
import type { MissionContract } from "#core/contract-types.js";

function buildDraftChatMessage(input: DraftLegislationInput, manifestSkillDesc?: string): string {
  const lines = [
    "## Proposed GXT mission (draft — not yet written)",
    "",
    "_Do not fabricate operator_answer values. Answers must be quoted verbatim from operator chat._",
    "",
  ];
  if (input.contract) {
    lines.push("## Mission contract (Planner-sealed cage)", "", formatContractBlock(input.contract), "");
  }
  lines.push(
    "- **Title:** " + input.title,
    "- **MSN:** " + input.msn_id,
    "- **Skill:** " + input.skill_key,
    "- **Gate:** `" + input.gate_command + "`",
  );
  if (input.gate_success_substring?.trim()) {
    lines.push("- **Gate success substring:** `" + input.gate_success_substring.trim() + "`");
  }
  if (input.gate_adapter !== undefined && input.gate_adapter !== DEFAULT_GATE_ADAPTER) {
    lines.push("- **Gate adapter:** `" + input.gate_adapter + "` (ADR-0041 explicit routing)");
  }
  if (manifestSkillDesc) {
    lines.push("- **Skill scope:** " + manifestSkillDesc);
  }
  if (input.interrogation.length > 0) {
    lines.push("", "## Interrogation record (review before approving)");
    for (const row of input.interrogation) {
      lines.push(
        "",
        "### " + row.finding_id + " (" + row.kind + ")",
        "**Q:** " + row.question,
        "**Hypothesis:** " + row.hypothesis,
        "**Operator answer:** " + row.operator_answer,
      );
      if (row.adr_refs?.length) {
        lines.push("**ADR refs:** " + row.adr_refs.join(", "));
      }
    }
  }
  lines.push(
    "",
    "Reply with clear approval (e.g. **yes**, **approve**, **looks good**) to execute legislation, or **deny** / **no** to cancel.",
    "",
    "_No mission file will be written until you approve._",
  );
  return lines.join("\n");
}

function validateDraftInput(input: DraftLegislationInput): McpErrorBody | null {
  if (!input.title?.trim()) {
    return { code: "VALIDATION_ERROR", message: "title is required", retryable: true };
  }
  if (!MSN_ID_PATTERN.test(input.msn_id?.trim() ?? "")) {
    return { code: "VALIDATION_ERROR", message: 'msn_id must match "MSN-0007"', retryable: true };
  }
  if (!input.skill_key?.trim()) {
    return { code: "VALIDATION_ERROR", message: "skill_key is required", retryable: true };
  }
  if (!input.gate_command?.trim()) {
    return { code: "VALIDATION_ERROR", message: "gate_command is required", retryable: true };
  }
  if (!Array.isArray(input.interrogation)) {
    return { code: "VALIDATION_ERROR", message: "interrogation array is required", retryable: true };
  }
  return null;
}

export function handleDraftLegislation(
  input: DraftLegislationInput,
): DraftLegislationResult | { status: "error"; error: McpErrorBody } {
  const validation = validateDraftInput(input);
  if (validation) return mcpError(validation.code, validation.message, validation.retryable);

  const { root, manifest } = loadWorkspace();
  const skillKey = input.skill_key.trim();
  if (!manifestHasSkill(manifest, skillKey)) {
    return mcpError(
      "UNKNOWN_SKILL",
      `unknown skill_key "${input.skill_key}" (manifest skills: ${Object.keys(manifest.skills).join(", ")})`,
      true,
    );
  }

  const gate = resolveLegislateGateOptions({
    gateCommand: input.gate_command.trim(),
    gateSuccessSubstring: input.gate_success_substring,
    adapter: input.gate_adapter,
  });

  let sealed: MissionContract | undefined;
  let tmvcRoots: string[] | undefined;
  if (input.contract) {
    sealed = normalizeContract(input.contract);
    try {
      tmvcRoots = runBridgeSync(resolveEffectiveScope({ manifest, skillKey, contract: sealed }), bridgePlatform()).tmvcRoots;
    } catch (e) {
      return mcpError(
        "CONTRACT_SCOPE_ESCAPE",
        isGantryUserError(e) ? e.message : e instanceof Error ? e.message : String(e),
        true,
      );
    }
  }

  const interrogate = runBridgeSync(runInterrogate({
    root,
    manifest,
    intent: input.title,
    skillKey,
    gateCommand: gate.command,
    gateSuccessSubstring: gate.successSubstring,
    paths: input.paths ?? [],
    interrogation: input.interrogation,
    tmvcRoots,
  }), bridgePlatform());

  if (interrogate.status === "halt") {
    return mcpError(
      "INTERROGATION_INCOMPLETE",
      `Interrogation incomplete: ${interrogate.next_question.finding_id}`,
      false,
    );
  }

  let token: ReturnType<typeof createDraftToken>;
  try {
    const gateFields = { gate_command: gate.command, gate_success_substring: gate.successSubstring ?? undefined, gate_adapter: gate.adapter };
    const { interrogation, interrogation_sha256, declared_paths } = interrogate;
    token = createDraftToken(root, { title: input.title, msn_id: input.msn_id.trim(), skill_key: skillKey, ...gateFields, interrogation, interrogation_sha256, declared_paths, contract: sealed });
  } catch (err) {
    // A legacy in-repo key or a bad state dir refuses the draft (MSN-0381); the message tells the operator what to fix.
    if (err instanceof DraftTokenRefused) return mcpError(err.code, err.message, err.retryable);
    throw err;
  }

  const draftInput: DraftLegislationInput = {
    ...input,
    skill_key: skillKey,
    interrogation: interrogate.interrogation,
    interrogation_sha256: interrogate.interrogation_sha256,
    declared_paths: interrogate.declared_paths,
    contract: sealed,
  };

  return {
    status: "awaiting_human_approval",
    draft_token: token.draft_token,
    chat_message_to_user: buildDraftChatMessage(draftInput, manifest.skills[skillKey]?.desc),
    expires_at: token.expires_at,
    requires_planner_commit: true,
  };
}
