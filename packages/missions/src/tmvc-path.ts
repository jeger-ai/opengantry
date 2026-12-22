import type { Manifest } from "#core/manifest.js";
import { isPathUnderRoot } from "#core/law.js";
import { patternCoversPath } from "#core/path-glob.js";
import { normalizeRepoRelativePath } from "#core/posix-path.js";

export function tmvcRootsForSkill(manifest: Manifest, skillKey: string | null): string[] {
  if (!skillKey?.trim()) return [];
  const resolved = skillKey.trim();
  const skill = manifest.skills[resolved];
  return skill ? [...skill.tmvc_roots] : [];
}

export function forbiddenZonesForSkill(manifest: Manifest, skillKey: string | null): string[] {
  if (!skillKey?.trim()) return [];
  const resolved = skillKey.trim();
  const skill = manifest.skills[resolved];
  return skill ? [...skill.forbidden_zones] : [];
}

/** A `path_risks` key with `*` is a glob, any other a path prefix (MSN-0492). */
export const isPathRiskGlob = (key: string): boolean => key.includes("*");

/** The tier of a repo-relative path: its longest matching `path_risks` prefix, or the tier of a glob that covers it when that is higher. */
export function pathRiskTier(manifest: Manifest, repoRel: string): string {
  const norm = normalizeRepoRelativePath(repoRel);
  let bestTier = "unlisted";
  let bestLen = 0;
  const globTiers: string[] = [];
  for (const [prefix, tier] of Object.entries(manifest.path_risks)) {
    if (isPathRiskGlob(prefix)) {
      if (patternCoversPath(prefix, norm)) globTiers.push(tier);
      continue;
    }
    const p = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
    if (isPathUnderRoot(norm, p)) {
      if (p.length >= bestLen) {
        bestLen = p.length;
        bestTier = tier;
      }
    }
  }
  const rank = (tier: string): number => ["Tier-1", "Tier-2", "Tier-3"].indexOf(tier);
  return globTiers.reduce((best, tier) => (rank(tier) > rank(best) ? tier : best), bestTier);
}
