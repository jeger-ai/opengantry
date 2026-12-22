// MSN-0419 (#400 S2.2): law files are read with FsService.readText and written with writeAtomic (a temp file in the
// same directory, then rename), so a crash never leaves a half-written one.
import path from "node:path";
import { Effect } from "effect";
import { LAW_FILES, lawFileToYaml, selectLawFileSource, type LawFileId, type LawFileSource } from "#core/law-file.js";
import { isRefusal, type RefusalOf } from "#core/refusal.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { type FsError, FsService } from "./services.js";

/** Absolute path of a repository-relative (posix) path under root. */
export function repoAbs(root: string, rel: string): string {
  return path.join(root, ...rel.split("/"));
}

/**
 * The law file on disk: the YAML form, else the 3.x JSON form; null when neither exists (ADR-0047 dual-read). Only
 * NotFound reads as absent; any other file error fails (fail-closed: 4.x also read a path existsSync could not see, such
 * as one under an unsearchable directory, as absent). Two forms that differ refuse with GXT_LAW_FILE_AMBIGUOUS.
 */
export function readLawFileAtEffect(root: string, id: LawFileId): Effect.Effect<LawFileSource | null, FsError | RefusalOf<typeof GXT_ERROR.LAW_FILE_AMBIGUOUS>, FsService> {
  const file = LAW_FILES[id];
  const text = (rel: string) =>
    Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(repoAbs(root, rel))).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: NotFound is a service failure, not a refusal; a missing law file is absent
      Effect.catchTag("NotFound", () => Effect.succeed(null)),
    );
  return Effect.flatMap(Effect.all([text(file.yaml), text(file.json)]), ([yaml, json]) =>
    Effect.suspend(() => {
      try {
        return Effect.succeed(selectLawFileSource(file, yaml, json));
      } catch (e) {
        // A parse error of a form is a defect here as it was a plain Error in 4.x; the ambiguity is the refusal.
        return isRefusal(e) ? Effect.fail(e as RefusalOf<typeof GXT_ERROR.LAW_FILE_AMBIGUOUS>) : Effect.die(e);
      }
    }),
  );
}

/** Repository-relative path of the authoritative file; the YAML path when none exists yet (what init writes). */
export const lawFileRelAt = (root: string, id: LawFileId) => Effect.map(readLawFileAtEffect(root, id), (file) => file?.rel ?? LAW_FILES[id].yaml);

/** Write the YAML form atomically (a replaced file gets the default mode); returns its absolute path. */
export function writeLawFileYaml(root: string, id: LawFileId, doc: unknown): Effect.Effect<string, FsError, FsService> {
  const abs = repoAbs(root, LAW_FILES[id].yaml);
  return Effect.flatMap(Effect.service(FsService), (f) => Effect.andThen(f.makeDirectory(path.dirname(abs)), Effect.as(f.writeAtomic(abs, lawFileToYaml(LAW_FILES[id], doc)), abs)));
}
