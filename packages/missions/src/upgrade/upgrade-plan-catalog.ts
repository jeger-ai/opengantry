import crypto from "node:crypto";
import path from "node:path";
import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";
import {
  INTEGRATION_IDE_KEYS,
  loadIntegrationCompat,
  type IntegrationCompatManifest,
} from "../integration-compat.js";
import { type InitAssetSpec, loadInitAssetCatalog } from "../init/init-asset-catalog.js";
import { defaultInitProfile, type InitProfile } from "../init/init-profile.js";
import { toPosixRel } from "#core/posix-path.js";
import type { PlannedWrite } from "../init/init-plan.js";
import type { UpgradeFileChange } from "./upgrade-plan-types.js";

/** managed_strict substrate assets eligible for gantry upgrade (excludes user law / missions). */
export function upgradeEligibleAssets(assets: InitAssetSpec[]): InitAssetSpec[] {
  return assets.filter((a) => a.mode === "managed_strict");
}

type Io<A> = Effect.Effect<A, FsError, FsService>;

function pathExists(repoRoot: string, rel: string): Io<boolean> {
  return Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(path.join(repoRoot, rel.split("/").join(path.sep)), { follow: true }), (k) => k !== null));
}

/** The opt-in assets this repository has: init never writes them, upgrade keeps them current (MSN-0492). */
export function presentOptInAssets(repoRoot: string, templatesRoot: string): Effect.Effect<InitAssetSpec[], FsError | Refusal, FsService> {
  return Effect.flatMap(loadInitAssetCatalog(templatesRoot), (all) =>
    Effect.filter(all.filter((a) => a.tags.includes("opt-in")), (a) => pathExists(repoRoot, a.targetPath)),
  );
}

function detectIntegrationPresent(
  repoRoot: string,
  key: string,
  entry: IntegrationCompatManifest["integrations"][typeof INTEGRATION_IDE_KEYS[number]],
): Io<boolean> {
  if (key === "codex-cli") return pathExists(repoRoot, ".codex/config.toml");
  return Effect.map(Effect.filter(entry.canonical_paths, (p) => pathExists(repoRoot, p)), (found) => found.length > 0);
}

/** Infer init profile from on-disk substrate assets for upgrade planning. */
export function inferInitProfileFromRepo(repoRoot: string, templatesRoot: string): Effect.Effect<InitProfile, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const profile = defaultInitProfile();
    const compat = yield* loadIntegrationCompat(templatesRoot);
    const detected = yield* Effect.filter(INTEGRATION_IDE_KEYS, (key) => detectIntegrationPresent(repoRoot, key, compat.integrations[key]));
    if (detected.length > 0) profile.ides = [...detected];
    profile.gitHooks = (yield* pathExists(repoRoot, ".githooks/pre-push")) || (yield* pathExists(repoRoot, ".githooks/pre-commit"));
    profile.ciWorkflow = yield* pathExists(repoRoot, ".github/workflows/gxt-validate.yml");
    profile.skillsPreset = (yield* pathExists(repoRoot, "skills/gantry.md")) ? "specimen" : "minimal";
    return profile;
  });
}

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function fileState(absPath: string): Io<{ bytes: number; sha256: string } | null> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    if ((yield* fsys.stat(absPath, { follow: true })) === null) return null;
    const buf = Buffer.from(yield* fsys.readBytes(absPath));
    return { bytes: buf.length, sha256: sha256Buffer(buf) };
  });
}

/** Summarize planned upgrade writes for dry-run / changelog preview. */
export function buildUpgradeFileChanges(
  repoRoot: string,
  writes: PlannedWrite[],
): Io<UpgradeFileChange[]> {
  return Effect.forEach(writes, (w) => Effect.map(fileState(w.absoluteTarget), (before): UpgradeFileChange => {
    const rel = toPosixRel(repoRoot, w.absoluteTarget);
    const afterBuf = Buffer.from(w.body, "utf8");
    return {
      path: rel,
      action: before === null ? "add" : "update",
      bytes_before: before?.bytes ?? null,
      bytes_after: afterBuf.length,
      sha256_before: before?.sha256 ?? null,
      sha256_after: sha256Buffer(afterBuf),
    };
  }));
}

export function groupUpgradeChangesByCategory(
  changes: UpgradeFileChange[],
): Record<string, UpgradeFileChange[]> {
  const groups: Record<string, UpgradeFileChange[]> = {
    workflows: [],
    scripts: [],
    hooks: [],
    substrate: [],
    other: [],
  };
  for (const c of changes) {
    if (c.path.startsWith(".github/workflows/")) groups.workflows!.push(c);
    else if (c.path.startsWith("scripts/")) groups.scripts!.push(c);
    else if (c.path.startsWith(".githooks/") || c.path.startsWith(".cursor/hooks")) groups.hooks!.push(c);
    else if (c.path.startsWith(".gitagent/")) groups.substrate!.push(c);
    else groups.other!.push(c);
  }
  return groups;
}
