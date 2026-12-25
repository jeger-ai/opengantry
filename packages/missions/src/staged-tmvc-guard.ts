import { CLI_NAME } from "#core/constants.js";
import { Effect } from "effect";
import type { GitService } from "#git/services.js";
import { normalizeRepoRelativePath } from "#core/posix-path.js";
import { forbiddenZonesForSkill, tmvcRootsForSkill } from "./tmvc-path.js";
import { classifyScopePath, skillScopeLaw, type TmvcPathClassification } from "./scope-law.js";
import type { EffectiveScope } from "#core/contract-types.js";
import { gitStagedNameOnly } from "#git/git-staged.js";
import type { Manifest } from "#core/manifest.js";

interface StagedTmvcViolation {
  path: string;
  classification: Exclude<TmvcPathClassification, "governance_transport" | "inside_tmvc">;
}

interface StagedTmvcGuardResult {
  ok: boolean;
  skipped: boolean;
  skipReason?: string;
  violations: StagedTmvcViolation[];
  stagedPaths: string[];
  tmvcRoots: string[];
  forbiddenZones: string[];
}

interface StagedTmvcGuardOptions {
  repoRoot: string;
  manifest: Manifest;
  skillKey: string | null;
  /** When true, no mission/skill context — caller should treat as skip. */
  noMission?: boolean;
  /** The pinned mission's own file and run record: never drift. */
  own?: readonly string[];
  /** Effective scope (contract-narrowed); when absent the manifest skill's law applies. */
  scope?: Pick<EffectiveScope, "law" | "tmvcRoots" | "forbiddenZones">;
}

function toViolation(
  repoRel: string,
  classification: TmvcPathClassification,
): StagedTmvcViolation | null {
  if (classification === "governance_transport" || classification === "inside_tmvc") {
    return null;
  }
  return { path: repoRel, classification };
}

/** Evaluate staged index paths against mission TMVC roots (path metadata only). */
export function evaluateStagedTmvcGuard(options: StagedTmvcGuardOptions): Effect.Effect<StagedTmvcGuardResult, never, GitService> {
  if (options.noMission === true) {
    return Effect.succeed({
      ok: true,
      skipped: true,
      skipReason: "no pinned mission",
      violations: [],
      stagedPaths: [],
      tmvcRoots: [],
      forbiddenZones: [],
    });
  }

  const tmvcRoots = options.scope ? [...options.scope.tmvcRoots] : tmvcRootsForSkill(options.manifest, options.skillKey);
  const forbiddenZones = options.scope
    ? [...options.scope.forbiddenZones]
    : forbiddenZonesForSkill(options.manifest, options.skillKey);
  const law = options.scope?.law ?? skillScopeLaw(options.manifest, options.skillKey);
  return Effect.map(gitStagedNameOnly(options.repoRoot), (staged) => {
    const stagedPaths = staged.map(normalizeRepoRelativePath);
    const violations = stagedPaths.filter((p) => !options.own?.includes(p)).map((p) => toViolation(p, classifyScopePath(law, p))).filter((v): v is StagedTmvcViolation => v !== null);
    return { ok: violations.length === 0, skipped: false, violations, stagedPaths, tmvcRoots, forbiddenZones };
  });
}

export function formatStagedTmvcAdvisory(result: StagedTmvcGuardResult): string[] {
  if (result.skipped) {
    return [`tmvc guard: skipped (${result.skipReason ?? "unknown"})`];
  }
  if (result.violations.length === 0) {
    return ["tmvc guard: OK — all staged paths within TMVC roots"];
  }
  const lines = [
    `tmvc guard: ${String(result.violations.length)} staged path(s) outside TMVC roots or in forbidden zones:`,
  ];
  for (const v of result.violations) {
    const label = v.classification === "forbidden_zone" ? "FORBIDDEN" : "OUTSIDE_TMVC";
    lines.push(`  [${label}] ${v.path}`);
  }
  lines.push(`Effective TMVC roots: ${result.tmvcRoots.join(" ")}`);
  lines.push(`Unstage those paths, or pin the mission this commit belongs to (${CLI_NAME} mission pin <file>, ${CLI_NAME} mission unpin).`);
  return lines;
}
