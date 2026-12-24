import { Effect } from "effect";
import { type FileInfo, type FsError, FsService } from "#git/services.js";
import path from "node:path";
import crypto from "node:crypto";
import { patternCoversPath } from "#core/path-glob.js";
import { toPosixRel } from "#core/posix-path.js";

interface ForbiddenFileState {
  repoRelPath: string;
  exists: boolean;
  size: number;
  mtimeMs: number;
  sha256: string;
}

interface ForbiddenScanBaseline {
  repoRoot: string;
  files: Record<string, ForbiddenFileState>;
}

export interface ForbiddenViolation {
  kind: "added" | "modified" | "deleted";
  path: string;
}

const MAX_HASH_BYTES = 10 * 1024 * 1024;

function toRepoRelativePosix(repoRoot: string, absolutePath: string): string {
  return toPosixRel(repoRoot, absolutePath);
}

function hashBuffer(data: Buffer): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}

type Scan<A> = Effect.Effect<A, FsError, FsService>;

/** A file's state: size and mtime from FsService.info, the hash of its bytes (MSN-0463). */
function fileState(repoRoot: string, absPath: string, info: FileInfo): Scan<ForbiddenFileState> {
  return Effect.gen(function* () {
    const rel = toRepoRelativePosix(repoRoot, absPath);
    // Keep the signal deterministic while avoiding very large file reads in v1.
    const sha256 = info.size > MAX_HASH_BYTES ? `SKIPPED_SIZE_GT_${String(MAX_HASH_BYTES)}` : hashBuffer(Buffer.from(yield* (yield* FsService).readBytes(absPath)));
    return { repoRelPath: rel, exists: true, size: info.size, mtimeMs: info.mtimeMs, sha256 };
  });
}

/** Every file below `absRoot`; with `globs` only those one of them covers, and nothing in `.git` or `node_modules`. */
function scanRootRecursive(repoRoot: string, absRoot: string, acc: Record<string, ForbiddenFileState>, globs?: readonly string[]): Scan<void> {
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const root = yield* fsys.info(absRoot, { follow: true });
    if (root === null) return;
    if (root.kind === "file") {
      const state = yield* fileState(repoRoot, absRoot, root);
      acc[state.repoRelPath] = state;
      return;
    }
    if (root.kind !== "directory") return;
    const walk = (dir: string): Scan<void> =>
      Effect.gen(function* () {
        // Gate logs and the feed of the last failed verify: gitignored, written by gantry itself also inside a flight.
        if (toRepoRelativePosix(repoRoot, dir) === ".gitagent/tmp") return;
        for (const name of yield* fsys.readDirectory(dir)) {
          if (globs && (name === ".git" || name === "node_modules")) continue;
          const child = path.join(dir, name);
          const entry = yield* fsys.info(child);
          if (entry?.kind === "directory") {
            yield* walk(child);
            continue;
          }
          if (entry?.kind !== "file" || globs?.some((g) => patternCoversPath(g, toRepoRelativePosix(repoRoot, child))) === false) continue;
          const state = yield* fileState(repoRoot, child, entry);
          acc[state.repoRelPath] = state;
        }
      });
    yield* walk(absRoot);
  });
}

function snapshotForbiddenFiles(repoRoot: string, forbiddenZones: readonly string[]): Scan<Record<string, ForbiddenFileState>> {
  return Effect.gen(function* () {
    const files: Record<string, ForbiddenFileState> = {};
    const globs = forbiddenZones.map((zone) => toRepoRelativePosix(repoRoot, zone)).filter((zone) => /[*?]/.test(zone));
    for (const zone of forbiddenZones) if (!globs.includes(toRepoRelativePosix(repoRoot, zone))) yield* scanRootRecursive(repoRoot, path.resolve(zone), files);
    if (globs.length > 0) yield* scanRootRecursive(repoRoot, repoRoot, files, globs);
    return files;
  });
}

export function buildForbiddenBaseline(repoRoot: string, forbiddenZones: readonly string[]): Scan<ForbiddenScanBaseline> {
  return Effect.map(snapshotForbiddenFiles(repoRoot, forbiddenZones), (files) => ({ repoRoot, files }));
}

export function detectForbiddenViolations(baseline: ForbiddenScanBaseline, forbiddenZones: readonly string[]): Scan<ForbiddenViolation[]> {
  return Effect.map(snapshotForbiddenFiles(baseline.repoRoot, forbiddenZones), (current) => violationsOf(baseline, current));
}

function violationsOf(baseline: ForbiddenScanBaseline, current: Record<string, ForbiddenFileState>): ForbiddenViolation[] {
  const violations: ForbiddenViolation[] = [];

  const baseKeys = new Set(Object.keys(baseline.files));
  const currentKeys = new Set(Object.keys(current));

  for (const key of currentKeys) {
    if (!baseKeys.has(key)) {
      violations.push({ kind: "added", path: key });
      continue;
    }
    const a = baseline.files[key]!;
    const b = current[key]!;
    if (a.sha256 !== b.sha256 || a.size !== b.size || a.mtimeMs !== b.mtimeMs) {
      violations.push({ kind: "modified", path: key });
    }
  }

  for (const key of baseKeys) {
    if (!currentKeys.has(key)) {
      violations.push({ kind: "deleted", path: key });
    }
  }

  return violations.sort((x, y) => x.path.localeCompare(y.path));
}
