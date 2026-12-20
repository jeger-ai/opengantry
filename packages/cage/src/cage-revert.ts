// MSN-0469 (#400 S4.2b): restores as Effects over FsService under the pinned parent (cage-write-path); the sync names
// stay as bridges for the watcher files and the tests until S4.3.
import { Effect } from "effect";
import path from "node:path";
import { runBridgeSync } from "#core/run-bridge.js";
import { errorMessage } from "#core/user-error.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { FsFailed, type FsError, FsService } from "#git/services.js";
import { pinnedCageParent } from "./cage-write-path.js";
import { readCageScopeBlob } from "./cage-scope.js";
import type { CageChange, CageEntry } from "./cage-snapshot.js";

/**
 * - `reverted`: baseline bytes (or symlink) restored
 * - `removed`: an added file was deleted
 * - `kept`: report-only rule (lockfiles, report entries, `--allow-override`); change left in place
 * - `reported`: `--report-only` run; change left in place
 * - `detect_only`: no baseline bytes; change left in place. No longer produced for revert-rule files since
 *   MSN-0254 (a file the snapshot cannot hold stops cage before the command runs, exit 2); kept in the
 *   union so `gantry.cage-report.v1` consumers that match on it keep parsing.
 * - `revert_failed`: restore attempted and failed (`error_code` says why)
 */
export type CageOutcome = "reverted" | "removed" | "kept" | "reported" | "detect_only" | "revert_failed";

export interface CageResolvedChange extends CageChange {
  outcome: CageOutcome;
  errorCode: string | null;
}

/** The errno a failed restore reports: the error's code, else the one its message starts with (FsError keeps it there). */
function errnoCode(err: unknown): string {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (typeof code === "string") return code;
  return /^(E[A-Z0-9]+)\b/.exec(errorMessage(err))?.[1] ?? "ERROR";
}

/** Write to a sibling temp file (its mode set past the umask) and rename over the target, so a failed restore never truncates it. */
export function restoreFileEffect(abs: string, entry: CageEntry, bytes: Uint8Array): Effect.Effect<void, FsError, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fsys) =>
    Effect.andThen(fsys.makeDirectory(path.dirname(abs)), fsys.writeAtomic(abs, bytes, { mode: entry.fileMode, exactMode: true })),
  );
}

export function restoreSymlinkEffect(abs: string, target: string): Effect.Effect<void, FsError, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fsys) =>
    Effect.andThen(Effect.andThen(fsys.makeDirectory(path.dirname(abs)), fsys.remove(abs)), fsys.makeSymlink(target, abs)),
  );
}

/** The scope tree's blob (git through cage-scope, synchronous until S4.3); a failed read is FsFailed with its message. */
const scopeBlob = (root: string, rel: string, oid: string): Effect.Effect<Buffer, FsFailed> =>
  Effect.try({ try: () => readCageScopeBlob(root, rel, oid), catch: (e) => new FsFailed({ path: rel, message: errorMessage(e) }) });

function revertChange(change: CageChange, pinned: string): Effect.Effect<CageOutcome, FsError, FsService> {
  return Effect.gen(function* () {
    if (change.kind === "added") {
      yield* (yield* FsService).remove(pinned);
      return "removed";
    }
    const before = change.before!;
    // Out-of-scope entries keep no bytes: the baseline is a blob in the scope tree.
    const fromGit = !before.bytes && before.linkTarget === null && before.git ? yield* scopeBlob(before.git.root, before.rel, before.git.oid) : null;
    if (before.type === "symlink") {
      yield* restoreSymlinkEffect(pinned, before.linkTarget ?? fromGit!.toString("utf8"));
      return "reverted";
    }
    const bytes = before.bytes ?? fromGit;
    if (!bytes) return "detect_only";
    yield* restoreFileEffect(pinned, before, bytes);
    return "reverted";
  });
}

/** A `.gitignore` the cage put back: files it had hidden from a scope are visible again. */
export function restoredGitignore(c: CageResolvedChange): boolean {
  return (c.outcome === "reverted" || c.outcome === "removed") && path.posix.basename(c.rel) === ".gitignore";
}

export function resolveCageChangesEffect(
  changes: readonly CageChange[],
  opts: { reportOnly: boolean },
): Effect.Effect<CageResolvedChange[], never, FsService> {
  return Effect.forEach(changes, (change): Effect.Effect<CageResolvedChange, never, FsService> => {
    if (change.mode === "report") return Effect.succeed({ ...change, outcome: "kept", errorCode: null });
    if (opts.reportOnly) return Effect.succeed({ ...change, outcome: "reported", errorCode: null });
    return Effect.scoped(Effect.flatMap(pinnedCageParent(change.abs, change.kind !== "added"), (pinned) => revertChange(change, pinned))).pipe(
      Effect.map((outcome): CageResolvedChange => ({ ...change, outcome, errorCode: null })),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed restore is the revert_failed outcome with its errno, as the catch was
      Effect.catch((err) => Effect.succeed<CageResolvedChange>({ ...change, outcome: "revert_failed", errorCode: errnoCode(err) })),
    );
  });
}

// The sync forms stay for the watcher files and the tests until S4.3 ports them.

export function resolveCageChanges(changes: readonly CageChange[], opts: { reportOnly: boolean }): CageResolvedChange[] {
  return runBridgeSync(resolveCageChangesEffect(changes, opts), bridgePlatform());
}
