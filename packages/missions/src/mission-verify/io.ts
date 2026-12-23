// MSN-0451 (#400 S3.3a): the services mission verify runs over. MSN-0464 (#400 S3.7d) removed the `unported` adapter.
import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import { type FsError, FsService, GitService, type ProcBroken, type ProcService } from "#git/services.js";

/** What mission verify fails with: a refusal family, a file error it could not read or write past, or a gate that could not run. */
export type MissionVerifyRefusal = Refusal | FsError | ProcBroken;
/** The services mission verify runs over. */
export type MissionVerifyEnv = GitService | FsService | ProcService;

/** Whether something is at `p` (lstat, never followed); only a missing path is absent, any other error fails. */
export function present(p: string): Effect.Effect<boolean, FsError, FsService> {
  return Effect.flatMap(Effect.service(FsService), (fs) => Effect.map(fs.stat(p), (k) => k !== null));
}

/** The errno code of a file error (as `err.code` read in 4.x), else its message. */
export function errnoOf(e: { message: string }): string {
  return /^(E[A-Z]+)\b/.exec(e.message)?.[1] ?? e.message;
}
