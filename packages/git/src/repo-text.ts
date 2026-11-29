// MSN-0419 (#400 S2.2): law files are read with FsService.readText and written with writeAtomic (a temp file in the
// same directory, then rename), so a crash never leaves a half-written one.
import fs from "node:fs";
import path from "node:path";
import { Effect } from "effect";
import { LAW_FILES, lawFileToYaml, readLawFile, type LawFileId, type LawFileSource } from "#core/law-file.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "./bridge-platform.js";
import { FsService } from "./services.js";

const withFs = <A, E>(f: (fs: FsService["Service"]) => Effect.Effect<A, E>): A => runBridgeSync(Effect.flatMap(Effect.service(FsService), f), bridgePlatform());

/** Absolute path of a repository-relative (posix) path under root. */
export function repoAbs(root: string, rel: string): string {
  return path.join(root, ...rel.split("/"));
}

/** Reads repository-relative paths from the working tree under root: the text, or null when the file is absent. */
export function workingTreeReader(root: string): (rel: string) => string | null {
  return (rel) => {
    const abs = repoAbs(root, rel);
    try {
      return withFs((f) => f.readText(abs));
    } catch (e) {
      // As 4.x judged it: a path existsSync cannot see (missing, under a file, an unsearchable directory, a link loop)
      // is absent; a file that exists and cannot be read throws.
      if (!fs.existsSync(abs)) return null;
      throw e;
    }
  };
}

/** The law file on disk: the YAML form, else the 3.x JSON form; null when neither exists (ADR-0047 dual-read). */
export function readLawFileAt(root: string, id: LawFileId): LawFileSource | null {
  return readLawFile(LAW_FILES[id], workingTreeReader(root));
}

/** Repository-relative path of the authoritative file; the YAML path when none exists yet (what init writes). */
export function lawFileRelAt(root: string, id: LawFileId): string {
  return readLawFileAt(root, id)?.rel ?? LAW_FILES[id].yaml;
}

/** Write the YAML form atomically (a replaced file gets the default mode); returns its absolute path. */
export function writeLawFileYaml(root: string, id: LawFileId, doc: unknown): string {
  const abs = repoAbs(root, LAW_FILES[id].yaml);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  withFs((f) => f.writeAtomic(abs, lawFileToYaml(LAW_FILES[id], doc)));
  return abs;
}
