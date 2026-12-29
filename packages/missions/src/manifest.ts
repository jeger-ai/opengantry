import { Effect } from "effect";
import { CLI_NAME, REL_MANIFEST_JSON, REL_MANIFEST_YAML } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { errorMessage } from "#core/user-error.js";
import { parseManifestSource, type Manifest } from "#core/manifest.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { readLawFileAtEffect } from "#git/repo-text.js";
import type { FsError, FsService } from "#git/services.js";

/** A manifest exists (its YAML or 3.x JSON form). MSN-0461: the Effect form for ported code. */
export function manifestExistsEffect(root: string): Effect.Effect<boolean, FsError | Refusal, FsService> {
  return Effect.map(readLawFileAtEffect(root, "manifest"), (source) => source !== null);
}

/**
 * The repository's manifest, validated. A missing one refuses GXT_MANIFEST_MISSING (exit 2; MSN-0461 owner decision),
 * message unchanged; an invalid one refuses GXT_MANIFEST_INVALID with the file's name (exit 2; MSN-0537).
 */
export function loadManifestEffect(root: string): Effect.Effect<Manifest, FsError | Refusal, FsService> {
  const invalid = (rel: string) => (e: unknown) => refusal(GXT_ERROR.MANIFEST_INVALID, `${CLI_NAME}: ${rel}: ${errorMessage(e)}`, { exitCode: EXIT_CODE.USAGE });
  return Effect.gen(function* () {
    // With both forms there the read parses them to compare: what breaks then is a form that does not parse.
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the parser's error becomes the refusal
    const source = yield* Effect.catchDefect(readLawFileAtEffect(root, "manifest"), (e) => Effect.fail(invalid(`${REL_MANIFEST_YAML} or ${REL_MANIFEST_JSON}`)(e)));
    if (!source) {
      return yield* Effect.fail(refusal(GXT_ERROR.MANIFEST_MISSING, `${CLI_NAME}: missing ${REL_MANIFEST_YAML} (or the 3.x ${REL_MANIFEST_JSON})`, { exitCode: EXIT_CODE.USAGE }));
    }
    return yield* Effect.try({ try: () => parseManifestSource(source), catch: invalid(source.rel) });
  });
}
