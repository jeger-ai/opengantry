import { Effect } from "effect";
import { LAW_FILES, type LawFileId } from "#core/law-file.js";
import { repoAbs } from "#git/repo-text.js";
import type { FsError, FsService } from "#git/services.js";
import { textIfPresent } from "#missions/git-io.js";
import type { DoctorLine } from "#missions/doctor/doctor-types.js";

/** A doctor warning for every law file a repository still keeps in its 3.x JSON form (ADR-0047 §4). */
export function runLawFileFormDoctorChecks(root: string): Effect.Effect<DoctorLine[], FsError, FsService> {
  const absent = (rel: string) => Effect.map(textIfPresent(repoAbs(root, rel)), (text) => text === null);
  return Effect.gen(function* () {
    const lines: DoctorLine[] = [];
    for (const id of Object.keys(LAW_FILES) as LawFileId[]) {
      const file = LAW_FILES[id];
      if (!(yield* absent(file.yaml)) || (yield* absent(file.json))) continue;
      lines.push({ level: "warn", message: `${file.json} is the 3.x form; run gantry migrate ${file.id} (the YAML form is read first, JSON is still read)` });
    }
    return lines;
  });
}
