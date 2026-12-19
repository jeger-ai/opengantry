// MSN-0451 (#400 S3.3a): the services mission verify runs over, and the adapter for the modules later slices port.
import { Effect } from "effect";
import { fromGantryUserError, hasRefusalFamily, isRefusal, type Refusal } from "#core/refusal.js";
import { isGantryUserError } from "#core/user-error.js";
import { type FsError, FsService, GitService, type ProcService } from "#git/services.js";

/** What mission verify fails with: a refusal family, or a file error it could not read or write past. */
export type MissionVerifyRefusal = Refusal | FsError;
/** The services mission verify runs over. */
export type MissionVerifyEnv = GitService | FsService | ProcService;

/**
 * Run a function of a module a later slice ports (git-proof, msn-commits, trace-quote, trace-evidence, the admission
 * journal, break-glass, the gate log, effective scope) inside the Effect: a refusal stays one, a thrown GantryUserError
 * with a family becomes its refusal, anything else stays the defect it was.
 */
export function unported<A>(f: () => A): Effect.Effect<A, Refusal> {
  return Effect.suspend(() => {
    try {
      return Effect.succeed(f());
    } catch (e) {
      if (isRefusal(e)) return Effect.fail(e);
      if (isGantryUserError(e) && hasRefusalFamily(e.gxtCode)) return Effect.fail(fromGantryUserError(e));
      return Effect.die(e);
    }
  });
}

/** {@link unported} for an async function (the gate adapters, S3.3b): a rejection is mapped as a throw is. */
export function unportedPromise<A>(f: () => Promise<A>): Effect.Effect<A, Refusal> {
  return Effect.flatMap(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a rejection is classified below, a refusal stays one and anything else stays a defect
    Effect.result(Effect.tryPromise({ try: f, catch: (e) => e })),
    (r) => (r._tag === "Success" ? Effect.succeed(r.success) : unported(() => {
      throw r.failure;
    })),
  );
}

/** A git run as gitRun read it: `ok` false for a failed run and for one that broke. */
export function gitOk(root: string, args: string[]): Effect.Effect<{ ok: boolean; stdout: string; stderr: string }, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (g) => g.run(root, args)).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: GitBroken is a service failure, not a refusal; gitRun read it as a failed run in 4.x
    Effect.catchTag("GitBroken", (e) => Effect.succeed({ ok: false, stdout: "", stderr: e.message })),
  );
}

/** The commit `ref` names, or null (as gitRevParse). */
export function revParse(root: string, ref: string): Effect.Effect<string | null, never, GitService> {
  return Effect.map(gitOk(root, ["rev-parse", "--verify", `${ref}^{commit}`]), (r) => (r.ok && r.stdout.trim() ? r.stdout.trim() : null));
}

/** Whether something is at `p` (lstat, never followed); only a missing path is absent, any other error fails. */
export function present(p: string): Effect.Effect<boolean, FsError, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fs) => Effect.map(fs.stat(p), (k) => k !== null));
}

/** The errno code of a file error (as `err.code` read in 4.x), else its message. */
export function errnoOf(e: { message: string }): string {
  return /^(E[A-Z]+)\b/.exec(e.message)?.[1] ?? e.message;
}
