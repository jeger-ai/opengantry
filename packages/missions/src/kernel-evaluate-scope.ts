import { normalizeRepoRelativePath } from "#core/posix-path.js";
import type { Manifest } from "#core/manifest.js";
import type { ParsedMission } from "#core/mission-types.js";
import { classifyScopePath, missionScopeLaw, skillScopeLaw } from "./scope-law.js";

export type ScopeEvaluationKind = "allowed" | "forbidden_zone" | "outside_tmvc";

export interface ScopeEvaluationResult {
  ok: boolean;
  kind: ScopeEvaluationKind;
  repo_rel_path: string;
  skill_key: string;
  message?: string;
}

export interface EvaluateScopeInput {
  manifest: Manifest;
  mission: ParsedMission;
  repoRelPath: string;
}

/**
 * In-memory scope check: the roots and forbidden zones of the mission's skill, narrowed by the mission's contract as
 * verify does (MSN-0537). The org policy is not read here. A skill the manifest does not know may change nothing.
 */
export function evaluateScope(input: EvaluateScopeInput): ScopeEvaluationResult {
  const skillKey = input.mission.skillKey ?? "unknown";
  const norm = normalizeRepoRelativePath(input.repoRelPath);
  const contract = Object.hasOwn(input.manifest.skills, skillKey.trim()) ? input.mission.contract : null;
  const law = contract ? missionScopeLaw(input.manifest, skillKey, null, contract) : skillScopeLaw(input.manifest, skillKey);
  const classification = classifyScopePath(law, norm), whose = `skill ${skillKey}${contract ? " and the mission's contract" : ""}`;

  switch (classification) {
    case "forbidden_zone":
      return {
        ok: false,
        kind: "forbidden_zone",
        repo_rel_path: norm,
        skill_key: skillKey,
        message: `path in forbidden zone for ${whose}`,
      };
    case "outside_tmvc":
      return {
        ok: false,
        kind: "outside_tmvc",
        repo_rel_path: norm,
        skill_key: skillKey,
        message: `path outside TMVC roots for ${whose}`,
      };
    case "inside_tmvc":
    case "governance_transport":
      return {
        ok: true,
        kind: "allowed",
        repo_rel_path: norm,
        skill_key: skillKey,
      };
    default: {
      const _never: never = classification;
      return _never;
    }
  }
}

/** Match iii function_id against promote-class patterns (deploy, merge, publish, apply, push). */
export function isPromoteClassFunctionId(functionId: string): boolean {
  const id = functionId.toLowerCase();
  return (
    id.includes("::promote") ||
    id.includes("::deploy") ||
    id.includes("::merge") ||
    id.includes("::publish") ||
    id.includes("::apply") ||
    id.includes("::push")
  );
}

export function evaluateFunctionScope(
  manifest: Manifest,
  mission: ParsedMission,
  functionId: string,
): ScopeEvaluationResult {
  const norm = functionId.replace(/::/g, "/");
  return evaluateScope({ manifest, mission, repoRelPath: norm });
}
