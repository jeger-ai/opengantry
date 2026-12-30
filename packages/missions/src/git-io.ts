// MSN-0461 (#400 S3.7a): the git and file reads the missions top-level modules share.
import { Effect } from "effect";
import { CLI_NAME } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { type FsError, FsService, GitService } from "#git/services.js";

/** git's run as gitRunOk read it: `ok` false for a failed run and for one that did not reach an exit. */
export function gitRunOk(root: string, args: string[]): Effect.Effect<{ ok: boolean; stdout: string }, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as a failed one, as gitRunOk did
    Effect.orElseSucceed(Effect.map(git.run(root, args), (r) => ({ ok: r.ok, stdout: r.stdout })), () => ({ ok: false, stdout: "" })),
  );
}

/** git's run with its stderr, as gitRun read it: a run that did not reach an exit is a failed one, status null, with the reason as stderr. */
export function gitRun(root: string, args: string[]): Effect.Effect<{ ok: boolean; status: number | null; stdout: string; stderr: string }, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as a failed one, as gitRun did
    Effect.catch(git.run(root, args), (e) => Effect.succeed({ ok: false, status: null, stdout: "", stderr: e.message })),
  );
}

/** The run's trimmed stdout when it succeeded and printed something, else null (as gitConfigGet). */
export const trimmedOrNull = (r: { ok: boolean; stdout: string }): string | null => (r.ok && r.stdout.trim() ? r.stdout.trim() : null);

/** The commit `ref` names, or null (as gitRevParse). */
export const revParse = (root: string, ref: string): Effect.Effect<string | null, never, GitService> =>
  Effect.map(gitRunOk(root, ["rev-parse", "--verify", `${ref}^{commit}`]), trimmedOrNull);

/** Something is at the path, following a final symlink (as existsSync did). */
export const exists = (abs: string): Effect.Effect<boolean, FsError, FsService> =>
  Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(abs, { follow: true }), (k) => k !== null));

/** The file's text, or null when nothing is there. */
export const textIfPresent = (abs: string): Effect.Effect<string | null, FsError, FsService> =>
  Effect.flatMap(Effect.service(FsService), (fsys) => Effect.flatMap(fsys.stat(abs, { follow: true }), (k) => (k === null ? Effect.succeed(null) : fsys.readText(abs))));

export type GitReadRefusal = RefusalOf<typeof GXT_ERROR.VERIFY_GIT_FAILED>;

/**
 * stdout of a git read that must succeed, as gitOutput: a failed or cut-short read refuses GXT_VERIFY_GIT_FAILED with
 * gitOutput's message, at `exitCode` (the CI checks keep their exit 1; MSN-0462), never an empty listing (MSN-0389).
 */
export function gitOutput(root: string, args: string[], exitCode: number = EXIT_CODE.FAILURE): Effect.Effect<string, GitReadRefusal, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) =>
    git.output(root, args).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed git read is the one git refusal, with gitOutput's message
      Effect.catchTags({
        GitFailed: (e) => Effect.fail(refusal(GXT_ERROR.VERIFY_GIT_FAILED, e.message, { exitCode })),
        GitBroken: (e) => Effect.fail(refusal(GXT_ERROR.VERIFY_GIT_FAILED, `${CLI_NAME}: git ${args.join(" ")} failed: ${e.message.trim().split("\n")[0] || "exit null"}`, { exitCode })),
      }),
    ),
  );
}
