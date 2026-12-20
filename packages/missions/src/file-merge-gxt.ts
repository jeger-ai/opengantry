import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";
import { textIfPresent } from "./git-io.js";

/** What a merge did to one file (the CLI reports an appended count). */
export interface MergedFragment {
  file: string;
  appended: number;
}

function parseFragmentLines(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
}

export function mergeGxtFragment(
  repoRoot: string,
  targetFilename: string,
  templatePath: string,
  headerComment: string,
): Effect.Effect<MergedFragment, FsError, FsService> {
  return Effect.gen(function* () {
  const fsys = yield* FsService;
  const none = { file: targetFilename, appended: 0 };
  const template = yield* textIfPresent(templatePath);
  if (template === null) return none;

  const fragmentLines = parseFragmentLines(template);
  if (fragmentLines.length === 0) return none;

  const targetPath = path.join(repoRoot, targetFilename);
  const existing = (yield* textIfPresent(targetPath)) ?? "";
  const existingLines = existing.split(/\r?\n/).map((l) => l.trim());
  const missingLines = fragmentLines.filter((line) => !existingLines.includes(line));
  if (missingLines.length === 0) return none;

  const prefix = existing.length > 0 && !existing.endsWith("\n") ? "\n" : existing.length > 0 ? "" : "";
  const block = `${prefix}\n${headerComment}\n${missingLines.join("\n")}\n`;
  yield* fsys.writeAtomic(targetPath, existing + block);
  return { file: targetFilename, appended: missingLines.length };
  });
}

export function mergeGitignoreFromTemplate(repoRoot: string, templatesRoot: string): Effect.Effect<MergedFragment, FsError, FsService> {
  return mergeGxtFragment(
    repoRoot,
    ".gitignore",
    path.join(templatesRoot, ".gitignore.gxt"),
    "# OpenGantry (gantry init) — local forensic paths",
  );
}

export function mergePrettierignoreFromTemplate(repoRoot: string, templatesRoot: string): Effect.Effect<MergedFragment, FsError, FsService> {
  return mergeGxtFragment(
    repoRoot,
    ".prettierignore",
    path.join(templatesRoot, ".prettierignore.gxt"),
    "# OpenGantry (gantry init) — keep EXECUTOR_LOG line numbers stable for trace mapping",
  );
}
