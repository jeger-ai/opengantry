import { normalizeRepoRelativePath } from "#core/posix-path.js";
import { judgePath, pathLaw } from "#core/path-law.js";
import { REL_MISSIONS_PREFIX } from "./git/git-proof.js";
import { forbiddenZoneRules } from "./scope-law.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { isRefusal, refusal, type Refusal } from "#core/refusal.js";
import type { Manifest } from "#core/manifest.js";

/** An MCP write outside what the tool may write (MSN-0465: a `GXT_MCP_WRITE_DENIED` refusal, no longer an Error subclass). */
function mcpWriteDenied(repoRelPath: string, reason: string): Refusal {
  return refusal(GXT_ERROR.MCP_WRITE_DENIED, `MCP write denied: ${reason} (${normalizeRepoRelativePath(repoRelPath)})`);
}

/** True for the refusal the write guards throw. */
export function isMcpWriteDenied(e: unknown): e is Refusal {
  return isRefusal(e) && e.gxtCode === GXT_ERROR.MCP_WRITE_DENIED;
}

function assertNoPathTraversal(repoRel: string): void {
  const norm = normalizeRepoRelativePath(repoRel);
  if (norm.includes("..") || norm.startsWith("/")) {
    throw mcpWriteDenied(norm, "path must be repo-relative without traversal");
  }
}

/** Mission file writes via MCP must stay under `.gitagent/missions/`. */
export function assertMcpMissionWritePath(repoRelPath: string): void {
  assertNoPathTraversal(repoRelPath);
  const norm = normalizeRepoRelativePath(repoRelPath);
  if (!norm.startsWith(REL_MISSIONS_PREFIX)) {
    throw mcpWriteDenied(
      norm,
      `mission writes must stay under ${REL_MISSIONS_PREFIX}`,
    );
  }
}

function allManifestForbiddenZones(manifest: Manifest): string[] {
  const zones = new Set<string>();
  for (const skill of Object.values(manifest.skills)) {
    for (const fz of skill.forbidden_zones ?? []) {
      zones.add(fz);
    }
  }
  return [...zones];
}

/**
 * Tier-3 substrate upgrade: each `planned_writes` entry is Planner-authorized via signed mission.
 * Deny forbidden-zone targets not explicitly listed in `planned_writes`.
 */
export function assertMcpSubstrateUpgradeWritePaths(
  manifest: Manifest,
  plannedWrites: readonly string[],
): void {
  const authorized = new Set(plannedWrites.map((p) => normalizeRepoRelativePath(p)));
  const zones = pathLaw({ rules: forbiddenZoneRules("manifest", allManifestForbiddenZones(manifest)) });

  for (const relPath of plannedWrites) {
    assertNoPathTraversal(relPath);
    const norm = normalizeRepoRelativePath(relPath);
    const hit = judgePath(zones, norm)?.pattern ?? null;
    if (hit && !authorized.has(norm)) {
      throw mcpWriteDenied(norm, `forbidden zone ${hit} not authorized by upgrade mission`);
    }
  }
}
