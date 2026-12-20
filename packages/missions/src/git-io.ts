// MSN-0461 (#400 S3.7a): the git and file reads the missions top-level modules share.
import { Effect } from "effect";
import { type FsError, FsService, GitService } from "#git/services.js";

/** git's run as gitRunOk read it: `ok` false for a failed run and for one that did not reach an exit. */
export function gitRunOk(root: string, args: string[]): Effect.Effect<{ ok: boolean; stdout: string }, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as a failed one, as gitRunOk did
    Effect.orElseSucceed(Effect.map(git.run(root, args), (r) => ({ ok: r.ok, stdout: r.stdout })), () => ({ ok: false, stdout: "" })),
  );
}

/** The run's trimmed stdout when it succeeded and printed something, else null (as gitConfigGet). */
export const trimmedOrNull = (r: { ok: boolean; stdout: string }): string | null => (r.ok && r.stdout.trim() ? r.stdout.trim() : null);

/** Something is at the path, following a final symlink (as existsSync did). */
export const exists = (abs: string): Effect.Effect<boolean, FsError, FsService> =>
  Effect.flatMap(Effect.service(FsService), (fsys) => Effect.map(fsys.stat(abs, { follow: true }), (k) => k !== null));

/** The file's text, or null when nothing is there. */
export const textIfPresent = (abs: string): Effect.Effect<string | null, FsError, FsService> =>
  Effect.flatMap(Effect.service(FsService), (fsys) => Effect.flatMap(fsys.stat(abs, { follow: true }), (k) => (k === null ? Effect.succeed(null) : fsys.readText(abs))));
