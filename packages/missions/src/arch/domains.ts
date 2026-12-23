import path from "node:path";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";

/** `TARGET_ARCHITECTURE.yaml` `domain`: which files the perimeter walks and whether import-layer rules apply. */
const DOMAINS = {
  code: { extensions: [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"], importRules: true },
  content: { extensions: [".md", ".html", ".htm", ".txt", ".json"], importRules: false },
} as const;

export type DomainKey = keyof typeof DOMAINS;

type ArchSpecRefusal = RefusalOf<typeof GXT_ERROR.ARCH_SPEC_INVALID>;

/** The built-in domain `key` names (trimmed, any case); an unknown one refuses GXT_ARCH_SPEC_INVALID. */
export function domainSpec(key: string): Effect.Effect<(typeof DOMAINS)[DomainKey], ArchSpecRefusal> {
  const normalized = key.trim().toLowerCase();
  if (!Object.hasOwn(DOMAINS, normalized)) {
    return Effect.fail(refusal(GXT_ERROR.ARCH_SPEC_INVALID, `unknown domain: ${key} (built-in: ${Object.keys(DOMAINS).join(", ")})`, { exitCode: EXIT_CODE.USAGE }));
  }
  return Effect.succeed(DOMAINS[normalized as DomainKey]);
}

const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "dist", "build", "coverage", ".next", "out", "vendor"]);

/** Walk repository files with one of `extensions`, skipping dot and build directories. */
export function walkDomainFiles(repoRoot: string, extensions: readonly string[]): Effect.Effect<string[], FsError, FsService> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const exts = new Set(extensions.map((e) => e.toLowerCase()));
    const files: string[] = [];
    const walk = (dir: string): Effect.Effect<void, FsError> =>
      Effect.gen(function* () {
        if ((yield* fsys.stat(dir, { follow: true })) === null) return;
        for (const name of yield* fsys.readDirectory(dir)) {
          const kind = yield* fsys.stat(path.join(dir, name));
          if (kind === "directory") {
            if (!name.startsWith(".") && !SKIP_DIR_NAMES.has(name)) yield* walk(path.join(dir, name));
          } else if (kind === "file" && exts.has(path.extname(name).toLowerCase())) {
            files.push(path.join(dir, name));
          }
        }
      });
    yield* walk(repoRoot);
    return files.sort();
  });
}
