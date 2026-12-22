import path from "node:path";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";
import {
  loadIntegrationCompat,
  type IntegrationCompatManifest,
} from "../integration-compat.js";
import type { InitProfile } from "./init-profile.js";

type InitAssetMode = "scaffold_only" | "managed_strict";

export interface InitAsset {
  targetPath: string;
  mode: InitAssetMode;
  executable?: boolean;
}

type InitAssetTag =
  | "core"
  | "skill-minimal"
  | "skill-specimen"
  | "hooks"
  | "ci"
  /** Never part of an init profile; `gantry upgrade` keeps it current where the repository has it. */
  | "opt-in"
  | "runtime"
  | "cursor"
  | "claude-code"
  | "codex-cli"
  | "opencode"
  | "junie"
  | "antigravity"
  | "cline"
  | "aider"
  | "openhands";

export interface InitAssetSpec extends InitAsset {
  /** Template path relative to templates/ (defaults to targetPath). */
  templatePath?: string;
  tags: InitAssetTag[];
}

interface AssetCatalogJson {
  schema_version: string;
  assets: InitAssetSpec[];
}

const catalogCache = new Map<string, InitAssetSpec[]>();

/** A gantry install missing its packaged templates, catalog or recipes (MSN-0459, owner decision); exit 2. */
export type TemplatesMissing = RefusalOf<typeof GXT_ERROR.TEMPLATES_MISSING>;
export const templatesMissing = (message: string): Effect.Effect<never, TemplatesMissing> =>
  Effect.fail(refusal(GXT_ERROR.TEMPLATES_MISSING, message, { exitCode: EXIT_CODE.USAGE }));

export function loadInitAssetCatalog(templatesRoot: string): Effect.Effect<readonly InitAssetSpec[], TemplatesMissing | FsError, FsService> {
  return Effect.gen(function* () {
    const cached = catalogCache.get(templatesRoot);
    if (cached) return cached;
    const fsys = yield* FsService;
    const compat = yield* loadIntegrationCompat(templatesRoot);
    const catalogRel = compat.asset_catalog ?? "integrations/asset-catalog.json";
    const catalogPath = path.join(templatesRoot, catalogRel.split("/").join(path.sep));
    if ((yield* fsys.stat(catalogPath, { follow: true })) === null) return yield* templatesMissing(`missing init asset catalog at ${catalogRel}`);
    const text = yield* fsys.readText(catalogPath);
    // A catalog that is not JSON stays the parser's own error (a defect), as it was.
    const raw = yield* Effect.sync(() => JSON.parse(text) as AssetCatalogJson);
    if (raw.schema_version !== "1" || !Array.isArray(raw.assets)) return yield* templatesMissing(`${catalogRel}: unsupported schema`);
    catalogCache.set(templatesRoot, raw.assets);
    return raw.assets;
  });
}

function skillTag(profile: InitProfile): InitAssetTag {
  return profile.skillsPreset === "minimal" ? "skill-minimal" : "skill-specimen";
}

function assetMatchesProfile(asset: InitAssetSpec, profile: InitProfile): boolean {
  const skill = skillTag(profile);
  const activeTags = new Set<InitAssetTag>([
    "core",
    skill,
    "runtime",
    ...(profile.gitHooks ? (["hooks"] as InitAssetTag[]) : []),
    ...(profile.ciWorkflow ? (["ci"] as InitAssetTag[]) : []),
    ...profile.ides,
  ]);
  return asset.tags.some((t) => activeTags.has(t));
}

export function resolveAssetsFromProfile(
  profile: InitProfile,
  compat: IntegrationCompatManifest,
  templatesRoot: string,
): Effect.Effect<InitAssetSpec[], TemplatesMissing | FsError, FsService> {
  void compat;
  return Effect.map(loadInitAssetCatalog(templatesRoot), (assets) => assets.filter((a) => assetMatchesProfile(a, profile)));
}

export function templatePathForAsset(asset: InitAssetSpec): string {
  return (asset.templatePath ?? asset.targetPath).split("/").join(path.sep);
}
