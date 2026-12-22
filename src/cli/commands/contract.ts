import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logError, setExitCode } from "../output/cli-io.js";
import { runUserCommand, runUserCommandAsync, type CommandPresentation } from "../output/command-boundary.js";
import { contractViolationCode, formatContractViolation, scanContractImports } from "#missions/contract/contract-scan.js";
import type { ContractImportViolation, EffectiveScope } from "#core/contract-types.js";
import { resolveEffectiveScope, resolveEffectiveScopeForMission } from "#missions/contract/effective-scope.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import { resolvePinnedMission } from "#missions/mission/resolution.js";
import { contractSha256, normalizeContract } from "#missions/contract/contract-hash.js";
import { formatContractBlock, formatEffectiveScope } from "#missions/contract/format.js";
import { proposeContract } from "#missions/contract/propose.js";
import { resolveSkillKeyForLegislation } from "../flows/legislate.js";
import { loadWorkspace } from "#missions/workspace.js";

export interface ContractCheckCliOptions {
  mission?: string;
  json?: boolean;
  /** Restrict the import scan to these repo-relative files. */
  files?: string[];
}

function scopeJson(scope: EffectiveScope): Record<string, unknown> {
  return {
    tmvc_roots: scope.tmvcRoots,
    forbidden_zones: scope.forbiddenZones,
    allowed_imports: scope.allowedImports,
    banned_imports: scope.bannedImports,
    allow_dynamic_specifiers: scope.allowDynamicSpecifiers,
    strict_relative_imports: scope.strictRelativeImports,
    has_contract: scope.hasContract,
  };
}

function humanLines(missionRel: string, scope: EffectiveScope, violations: readonly ContractImportViolation[]): string[] {
  const lines = [
    `contract check: ${missionRel}${scope.hasContract ? "" : " (no contract block — effective scope from skill/policy)"}`,
    formatEffectiveScope(scope),
  ];
  if (violations.length === 0) {
    lines.push("contract check: OK — no import-site violations");
    return lines;
  }
  lines.push(`contract check: ${String(violations.length)} violation(s):`);
  for (const v of violations) lines.push(`  ${formatContractViolation(v)}`);
  return lines;
}

/** Read-only: resolve the effective cage for a mission and scan import sites (ADR-0022 containment). */
export function runContractCheck(options: ContractCheckCliOptions): void {
  runUserCommand({ json: options.json }, (): CommandPresentation => {
    const workspace = loadWorkspace();
    const missionRel = options.mission?.trim() || runBridgeSync(resolvePinnedMission(workspace.root), bridgePlatform());
    if (!missionRel) {
      throw refusal(
        GXT_ERROR.INVALID_ARGUMENT,
        "gantry contract check: pass --mission <path> or pin a mission first",
        { hint: "gantry mission pin .gitagent/missions/<file>.yaml", exitCode: 2 },
      );
    }
    const mission = runBridgeSync(parseMissionFile(workspace.root, missionRel), bridgePlatform());
    const scope = runBridgeSync(resolveEffectiveScopeForMission(workspace.root, workspace.manifest, mission), bridgePlatform());
    const violations = runBridgeSync(scanContractImports(
      workspace.root,
      scope,
      options.files && options.files.length > 0 ? { files: options.files } : {},
    ), bridgePlatform());
    if (violations.length > 0) setExitCode(EXIT_CODE.FAILURE);
    return {
      json: {
        ok: violations.length === 0,
        mission: missionRel,
        msn_id: mission.msnId,
        contract_sha256: mission.contractSha256,
        scope: scopeJson(scope),
        violations: violations.map((v) => ({ ...v, code: contractViolationCode(v.kind) })),
      },
      human: humanLines(missionRel, scope, violations),
    };
  });
}

export interface ContractProposeCliOptions {
  intent: string;
  skillKey?: string;
  paths?: string[];
  json?: boolean;
}

export async function runContractPropose(options: ContractProposeCliOptions): Promise<void> {
  if (!options.intent) {
    logError("contract propose: provide intent text");
    setExitCode(EXIT_CODE.USAGE);
    return;
  }
  await runUserCommandAsync({ json: options.json }, async (): Promise<CommandPresentation> => {
    const workspace = loadWorkspace();
    const resolved = resolveSkillKeyForLegislation({
      root: workspace.root,
      manifest: workspace.manifest,
      intent: options.intent,
      skillKey: options.skillKey,
    });
    if (!resolved.ok) {
      throw refusal(GXT_ERROR.INVALID_ARGUMENT, `contract propose: ${resolved.reason}`, { exitCode: 2 });
    }
    const proposed = runBridgeSync(proposeContract({
      root: workspace.root,
      manifest: workspace.manifest,
      intent: options.intent,
      skillKey: resolved.skillKey,
      paths: options.paths,
    }), bridgePlatform());
    const contract = normalizeContract(proposed.contract);
    runBridgeSync(resolveEffectiveScope({ manifest: workspace.manifest, skillKey: resolved.skillKey, contract }), bridgePlatform());
    const sha = contractSha256(contract);
    const human = [formatContractBlock(contract, proposed.gate), "", "Rationale:", ...proposed.rationale.map((r) => `  - ${r}`)];
    return {
      json: {
        ok: true,
        skill_key: resolved.skillKey,
        contract,
        contract_sha256: sha,
        gate: proposed.gate,
        rationale: proposed.rationale,
        block: formatContractBlock(contract, proposed.gate),
      },
      human,
    };
  });
}

export interface ContractShowCliOptions {
  mission?: string;
  json?: boolean;
}

export function runContractShow(options: ContractShowCliOptions): void {
  runUserCommand({ json: options.json }, (): CommandPresentation => {
    const workspace = loadWorkspace();
    const missionRel = options.mission?.trim() || runBridgeSync(resolvePinnedMission(workspace.root), bridgePlatform());
    if (!missionRel) {
      throw refusal(GXT_ERROR.INVALID_ARGUMENT, "gantry contract show: pass --mission <path> or pin a mission first", { exitCode: 2 });
    }
    const mission = runBridgeSync(parseMissionFile(workspace.root, missionRel), bridgePlatform());
    const contract = mission.contract ?? {};
    return {
      json: { ok: true, mission: missionRel, msn_id: mission.msnId, contract, contract_sha256: mission.contractSha256 },
      human: formatContractBlock(contract, mission.gate ? { command: mission.gate.command, successSubstring: mission.gate.successSubstring } : null),
    };
  });
}
