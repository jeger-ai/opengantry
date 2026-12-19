// MSN-0448 (#400 S3.2a): the change since the base over GitService and FsService. A failed git read refuses with
// GXT_VERIFY_GIT_FAILED (exit 2), as the thrown GantryUserError did.
import path from "node:path";
import { Effect } from "effect";
import { CLI_NAME } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import { type FsError, FsService, GitService } from "#git/services.js";

/**
 * What a change touched since the base: the files and the lines it added. Committed work is `base...HEAD` (from
 * the merge base, like a pull request); `worktree` diffs the working tree against the base and adds untracked
 * files that are not ignored, so the implementer can check before committing.
 */

export interface AddedLine {
  file: string;
  line: number;
  text: string;
}

export type DiffRefusal = RefusalOf<typeof GXT_ERROR.VERIFY_GIT_FAILED>;
type Diff<A> = Effect.Effect<A, DiffRefusal | FsError, GitService | FsService>;

/** git's stdout; a failed run refuses GXT_VERIFY_GIT_FAILED with git's first stderr line. */
export function gitText(root: string, args: string[]): Effect.Effect<string, DiffRefusal, GitService> {
  const failed = (stderr: string) =>
    refusal(GXT_ERROR.VERIFY_GIT_FAILED, `verify: git ${args.join(" ")} failed: ${stderr.trim().split("\n")[0] ?? ""}`, { exitCode: EXIT_CODE.USAGE });
  return Effect.flatMap(Effect.service(GitService), (g) => g.run(root, args, { maxBuffer: 512 * 1024 * 1024 })).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: GitBroken is a service failure, not a refusal; a run without an exit code was a failed gitRun in 4.x
    Effect.catchTag("GitBroken", (e) => Effect.fail(failed(e.message))),
    Effect.flatMap((r) => (r.ok ? Effect.succeed(r.stdout) : Effect.fail(failed(r.stderr)))),
  );
}

/**
 * NUL-separated git output through GitService.output: a failure, or an output over the buffer, refuses
 * GXT_VERIFY_GIT_FAILED with gitOutput's message, never an empty or short list (MSN-0388, MSN-0389, MSN-0393).
 */
export function gitListing(root: string, args: string[], maxBuffer?: number): Effect.Effect<string[], DiffRefusal, GitService> {
  const failed = (message: string) => Effect.fail(refusal(GXT_ERROR.VERIFY_GIT_FAILED, message, { exitCode: EXIT_CODE.USAGE }));
  return Effect.flatMap(Effect.service(GitService), (g) => g.output(root, args, maxBuffer === undefined ? {} : { maxBuffer })).pipe(
    Effect.map(zlines),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed listing is GXT_VERIFY_GIT_FAILED, as gitOutput threw it in 4.x
    Effect.catchTags({
      GitFailed: (e) => failed(e.message),
      // As a failed read: the broken reason stands where git's first stderr line would.
      GitBroken: (e) => failed(`${CLI_NAME}: git ${args.join(" ")} failed: ${e.message.trim().split("\n")[0] || "exit null"}`),
    }),
  );
}

/** NUL-separated git output: paths arrive unquoted, whatever bytes they hold. */
function zlines(text: string): string[] {
  return text.split("\0").filter(Boolean);
}

function range(base: string, worktree: boolean): string {
  return worktree ? base : `${base}...HEAD`;
}

function untrackedFiles(root: string): Effect.Effect<string[], DiffRefusal, GitService> {
  return Effect.map(gitText(root, ["ls-files", "-z", "--others", "--exclude-standard"]), zlines);
}

/** Repo-relative POSIX paths changed since the base (renames as a delete and an add), sorted. */
export function changedFiles(root: string, base: string, worktree: boolean): Effect.Effect<string[], DiffRefusal, GitService> {
  return Effect.gen(function* () {
    const changed = zlines(yield* gitText(root, ["diff", "--name-only", "-z", "--no-renames", range(base, worktree)]));
    const untracked = worktree ? yield* untrackedFiles(root) : [];
    return [...new Set([...changed, ...untracked])].sort();
  });
}

const absOf = (root: string, rel: string): string => path.join(root, ...rel.split("/"));

/** The files of `files` that exist (as fs.existsSync saw them: a path it cannot reach is absent). */
function present(root: string, files: readonly string[]): Diff<string[]> {
  return Effect.flatMap(Effect.service(FsService), (fs) =>
    Effect.filter(files, (f) =>
      fs.realPath(absOf(root, f)).pipe(
        Effect.as(true),
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a file error is a service failure, not a refusal; a path existsSync could not see was absent in 4.x
        Effect.catch(() => Effect.succeed(false)),
      ),
    ),
  );
}

function fileLines(root: string, rel: string): Diff<string[]> {
  return Effect.flatMap(Effect.service(FsService), (fs) => fs.readText(absOf(root, rel))).pipe(
    Effect.map((text) => {
      const out = text.split("\n");
      if (out.at(-1) === "") out.pop();
      return out;
    }),
  );
}

/** Lines added to `files` (deletions never count); an untracked file counts in full. */
export function countAddedLines(root: string, base: string, files: readonly string[], worktree: boolean): Diff<number> {
  return Effect.gen(function* () {
    const here = yield* present(root, files);
    if (here.length === 0) return 0;
    const untracked = worktree ? new Set(yield* untrackedFiles(root)) : new Set<string>();
    const tracked = here.filter((f) => !untracked.has(f));
    let added = 0;
    if (tracked.length > 0) {
      // With -z and no renames each record is "added<TAB>deleted<TAB>path"; binary files report "-".
      for (const row of zlines(yield* gitText(root, ["diff", "--numstat", "-z", "--no-renames", range(base, worktree), "--", ...tracked]))) {
        added += Number(row.split("\t")[0]) || 0;
      }
    }
    for (const f of here.filter((x) => untracked.has(x))) added += (yield* fileLines(root, f)).length;
    return added;
  });
}

const HUNK = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/;

/**
 * Added lines of one file's `-U0` diff. The hunk header says how many lines it adds, so an added line that itself
 * starts with "++ " is never mistaken for a file header.
 */
function parseUnifiedZero(file: string, diff: string): AddedLine[] {
  const out: AddedLine[] = [];
  let n = 0;
  let left = 0;
  for (const line of diff.split("\n")) {
    if (left > 0 && line.startsWith("+")) {
      out.push({ file, line: n, text: line.slice(1) });
      n += 1;
      left -= 1;
      continue;
    }
    const hunk = HUNK.exec(line);
    if (hunk) {
      n = Number(hunk[1]);
      left = hunk[2] === undefined ? 1 : Number(hunk[2]);
    }
  }
  return out;
}

/** Every added line of `files` with its line number in the new version. */
export function addedLinesOf(root: string, base: string, files: readonly string[], worktree: boolean): Diff<AddedLine[]> {
  return Effect.gen(function* () {
    const here = yield* present(root, files);
    if (here.length === 0) return [];
    const untracked = worktree ? new Set(yield* untrackedFiles(root)) : new Set<string>();
    // One diff per file: the file name comes from the list, never from a (possibly quoted) diff header.
    const out: AddedLine[] = [];
    for (const f of here.filter((x) => !untracked.has(x))) {
      out.push(...parseUnifiedZero(f, yield* gitText(root, ["diff", "-U0", "--no-color", "--no-renames", "--no-ext-diff", range(base, worktree), "--", f])));
    }
    for (const f of here.filter((x) => untracked.has(x))) {
      (yield* fileLines(root, f)).forEach((text, i) => out.push({ file: f, line: i + 1, text }));
    }
    return out;
  });
}
