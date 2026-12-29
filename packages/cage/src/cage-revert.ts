import { Effect } from "effect";
import path from "node:path";
import { errorMessage } from "#core/user-error.js";
import { FsFailed, type FsError, FsService } from "#git/services.js";
import { clearFolderAt, pinnedCageParent } from "./cage-write-path.js";
import { readCageScopeBlob, type CageScopeIo } from "./cage-scope.js";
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

/** Copy what is at `from` now (a file, or a link as a link) before it is replaced; a failure leaves it in place. */
export type KeepCopy = (from: string, rel: string, baseline?: CageEntry | null) => Effect.Effect<void, FsError, FsService>;

/** Whether a link put in place of a folder leads the path out of the root: a restore there would hit another project's files. */
function leavesRoot(change: CageChange): Effect.Effect<boolean, FsError, FsService> {
  if (change.rel.startsWith("../")) return Effect.succeed(false); // the git folder of a linked worktree
  return Effect.gen(function* () {
    const fsys = yield* FsService;
    const given = change.abs.slice(0, -change.rel.length);
    if ((yield* fsys.stat(given)) === null) return false; // the root itself is gone: the restore makes it again
    const root = yield* fsys.realPath(given);
    let dir = path.dirname(change.abs);
    while ((yield* fsys.stat(dir, { follow: true })) === null) dir = path.dirname(dir);
    const real = yield* fsys.realPath(dir);
    return real !== root && !real.startsWith(root + path.sep);
  });
}

function revertChange(change: CageChange, pinned: string, keep?: KeepCopy): Effect.Effect<CageOutcome, FsError, CageScopeIo> {
  return Effect.gen(function* () {
    if (yield* leavesRoot(change)) return yield* Effect.fail(new FsFailed({ path: change.rel, message: "ELOOP: a link leads out of the repository" }));
    if (keep) yield* keep(pinned, change.rel);
    if (change.kind === "added") {
      yield* (yield* FsService).remove(pinned);
      return "removed";
    }
    const before = change.before!;
    // Out-of-scope entries keep no bytes: the baseline is a blob in the scope tree.
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a scope blob that cannot be read is a failed restore (revert_failed), as before
    const fromGit = !before.bytes && before.linkTarget === null && before.git ? yield* readCageScopeBlob(before.git.root, before.rel, before.git.oid).pipe(Effect.mapError((e) => new FsFailed({ path: before.rel, message: e.message }))) : null;
    const bytes = before.linkTarget ?? before.bytes ?? fromGit;
    if (bytes === null) return "detect_only";
    yield* clearFolderAt(change.abs, pinned);
    if (before.type === "symlink") return yield* Effect.as(restoreSymlinkEffect(pinned, bytes.toString()), "reverted" as const);
    // git knows no 0600: a file private now must not come back readable for others. A trusted host (raw-blob) records it all.
    const now = fromGit && !before.git!.oid.startsWith("raw-blob-") ? ((yield* (yield* FsService).info(pinned))?.mode ?? 0o777) : null;
    yield* restoreFileEffect(pinned, now === null ? before : { ...before, fileMode: before.fileMode & (0o700 | now | ((now & 0o444) >> 2)) }, bytes as Uint8Array);
    return "reverted";
  });
}

/** Two passes as one list: a path in both has the outcome of the second (a folder in the way can be gone by then). */
export const lastOutcome = (first: readonly CageResolvedChange[], second: readonly CageResolvedChange[]): CageResolvedChange[] => [...new Map([...first, ...second].map((c) => [c.abs, c])).values()];

/** A `.gitignore` or git config the cage put back: files it had hidden from a scope are visible again. */
export function restoredGitignore(c: CageResolvedChange): boolean {
  return (c.outcome === "reverted" || c.outcome === "removed") && (c.rule === "git_control" || path.posix.basename(c.rel) === ".gitignore");
}

/** Added files go first: they can lie in a folder that took the place of a file to restore (MSN-0536). */
export const addedFirst = <T extends Pick<CageChange, "kind">>(changes: Iterable<T>): T[] => [...changes].sort((a, b) => Number(b.kind === "added") - Number(a.kind === "added"));

/** The changes left because something the cage does not judge is in the way, for the message; "" when there are none. */
export function inTheWay(changes: readonly CageResolvedChange[], before = "", after = ""): string {
  const names = changes.filter((c) => c.outcome === "revert_failed" && /^(?:ENOTEMPTY|ENOTDIR|EEXIST)$/.test(c.errorCode ?? "")).map((c) => c.rel.replace(/\p{Cc}/gu, "?"));
  return names.length === 0 ? "" : `${before}files or folders the cage does not judge are in the way of ${names.join(", ")}: move them away, then start the cage again${after}`;
}

export function resolveCageChangesEffect(changes: readonly CageChange[], opts: { reportOnly: boolean; keep?: KeepCopy }): Effect.Effect<CageResolvedChange[], never, CageScopeIo> {
  const resolved = Effect.forEach(addedFirst(changes), (change): Effect.Effect<CageResolvedChange, never, CageScopeIo> => {
    if (change.mode === "report") return Effect.succeed({ ...change, outcome: "kept", errorCode: null });
    if (opts.reportOnly) return Effect.succeed({ ...change, outcome: "reported", errorCode: null });
    return Effect.scoped(Effect.flatMap(pinnedCageParent(change.abs, change.kind !== "added"), (pinned) => revertChange(change, pinned, opts.keep))).pipe(
      Effect.map((outcome): CageResolvedChange => ({ ...change, outcome, errorCode: null })),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed restore is the revert_failed outcome with its errno, as the catch was
      Effect.catch((err) => Effect.succeed<CageResolvedChange>({ ...change, outcome: "revert_failed", errorCode: errnoCode(err) })),
    );
  });
  return Effect.map(resolved, (all) => all.sort((a, b) => a.rel.localeCompare(b.rel)));
}
