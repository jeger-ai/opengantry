import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";
import type { InitAsset } from "./init-asset-catalog.js";
import { templatePathForAsset, type InitAssetSpec } from "./init-asset-catalog.js";

export interface PlannedWrite {
  absoluteTarget: string;
  body: string;
  executable: boolean;
}

export interface InitPlanResult {
  ok: boolean;
  /** Why planning stopped: the asset whose template is not under the templates root. */
  missingTemplate?: { targetPath: string; templateAbs: string };
  writes: PlannedWrite[];
  skippedUserMutable: string[];
  unchanged: string[];
  conflicts: string[];
}

/** Caller-supplied template post-processing (e.g. profile-specific config merges). */
export type InitBodyTransform = (body: string, targetPath: string) => string;

export function planInitAssets(
  assets: (InitAsset | InitAssetSpec)[],
  templatesRoot: string,
  repoRoot: string,
  force: boolean,
  transformBody?: InitBodyTransform,
): Effect.Effect<InitPlanResult, FsError, FsService> {
  return Effect.gen(function* () {
  const fsys = yield* FsService;
  const textIfPresent = (abs: string) => Effect.flatMap(fsys.stat(abs, { follow: true }), (k) => (k === null ? Effect.succeed(null) : fsys.readText(abs)));
  const writes: PlannedWrite[] = [];
  const conflicts: string[] = [];
  const skippedUserMutable: string[] = [];
  const unchanged: string[] = [];

  for (const asset of assets) {
    const spec = asset as InitAssetSpec;
    const templateRel = "templatePath" in spec && spec.templatePath
      ? spec.templatePath
      : templatePathForAsset(spec);
    const templateAbs = path.join(templatesRoot, templateRel.split("/").join(path.sep));
    const targetAbs = path.join(repoRoot, asset.targetPath.split("/").join(path.sep));
    const bodyRaw = yield* textIfPresent(templateAbs);
    if (bodyRaw === null) {
      return { ok: false, writes, skippedUserMutable, unchanged, conflicts, missingTemplate: { targetPath: asset.targetPath, templateAbs } };
    }
    const body = transformBody ? transformBody(bodyRaw, asset.targetPath) : bodyRaw;
    const existing = yield* textIfPresent(targetAbs);

    if (existing === null) {
      writes.push({ absoluteTarget: targetAbs, body, executable: asset.executable === true });
      continue;
    }
    if (existing === body) {
      unchanged.push(asset.targetPath);
      continue;
    }
    if (asset.mode === "scaffold_only") {
      skippedUserMutable.push(asset.targetPath);
      continue;
    }
    if (force) {
      writes.push({ absoluteTarget: targetAbs, body, executable: asset.executable === true });
      continue;
    }
    conflicts.push(asset.targetPath);
  }

  return { ok: true, writes, skippedUserMutable, unchanged, conflicts };
  });
}

export function applyInitWrites(writes: PlannedWrite[]): Effect.Effect<void, FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    for (const w of writes) {
      yield* fsys.makeDirectory(path.dirname(w.absoluteTarget));
      yield* fsys.writeAtomic(w.absoluteTarget, w.body);
      if (w.executable) yield* fsys.chmod(w.absoluteTarget, 0o755);
    }
  });
}
