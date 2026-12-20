import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { getRepoRoot } from "#git/git.js";
import { type FsError, type FsService, GitService, type NotARepository } from "#git/services.js";
import { loadManifest, loadManifestEffect } from "./manifest.js";
import { checkSkillManifestSync, type SkillSyncResult } from "./skill-sync.js";
import type { Manifest } from "#core/manifest.js";

export interface Workspace {
  root: string;
  manifest: Manifest;
}

export function loadWorkspace(): Workspace {
  const root = getRepoRoot();
  const manifest = loadManifest(root);
  return { root, manifest };
}

/** The workspace of the current directory: its repository root and manifest (MSN-0461: the Effect form). */
export function loadWorkspaceEffect(cwd: string = process.cwd()): Effect.Effect<Workspace, NotARepository | FsError | Refusal, GitService | FsService> {
  return Effect.gen(function* () {
    const root = yield* (yield* GitService).repoRoot(cwd);
    return { root, manifest: yield* loadManifestEffect(root) };
  });
}

export function loadWorkspaceWithSkillSync(): Workspace & { skillSync: SkillSyncResult } {
  const { root, manifest } = loadWorkspace();
  const skillSync = runBridgeSync(checkSkillManifestSync(root, manifest), bridgePlatform());
  return { root, manifest, skillSync };
}
