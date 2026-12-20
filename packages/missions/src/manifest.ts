import { Effect } from "effect";
import { CLI_NAME, REL_MANIFEST_JSON, REL_MANIFEST_YAML } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { parseManifestSource, type Manifest } from "#core/manifest.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { readLawFileAtEffect } from "#git/repo-text.js";
import type { FsError, FsService } from "#git/services.js";

/** A manifest exists (its YAML or 3.x JSON form). MSN-0461: the Effect form for ported code. */
export function manifestExistsEffect(root: string): Effect.Effect<boolean, FsError | Refusal, FsService> {
  return Effect.map(readLawFileAtEffect(root, "manifest"), (source) => source !== null);
}

/**
 * The repository's manifest, validated. A missing one refuses GXT_MANIFEST_MISSING (exit 2; MSN-0461 owner decision),
 * message unchanged; an invalid one stays the parser's own error, as it was.
 */
export function loadManifestEffect(root: string): Effect.Effect<Manifest, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const source = yield* readLawFileAtEffect(root, "manifest");
    if (!source) {
      return yield* Effect.fail(refusal(GXT_ERROR.MANIFEST_MISSING, `${CLI_NAME}: missing ${REL_MANIFEST_YAML} (or the 3.x ${REL_MANIFEST_JSON})`, { exitCode: EXIT_CODE.USAGE }));
    }
    return yield* Effect.sync(() => parseManifestSource(source));
  });
}

/** The sync forms stay for unported callers until S5/S6 (owner decision, MSN-0461). */
export function manifestExists(root: string): boolean {
  return runBridgeSync(manifestExistsEffect(root), bridgePlatform());
}

export function loadManifest(root: string): Manifest {
  return runBridgeSync(loadManifestEffect(root), bridgePlatform());
}
