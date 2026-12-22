import { Effect } from "effect";
import { gitRun } from "./git.js";
import { GitService } from "./services.js";

/** Staged paths from the index (not working tree); a failed or broken git run lists none. */
export function gitStagedNameOnly(repoRoot: string): Effect.Effect<string[], never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) => git.run(repoRoot, ["diff", "--cached", "--name-only", "--diff-filter=ACMR"])).pipe(
    Effect.map((r) => (r.ok ? r.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) : [])),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as a failed one, as gitRun did
    Effect.orElseSucceed(() => []),
  );
}

/** Stage a repo-relative path (`git add -- path`). */
export function gitStagePath(repoRoot: string, repoRel: string): { ok: boolean; stderr: string } {
  const r = gitRun(repoRoot, ["add", "--", repoRel]);
  return { ok: r.ok, stderr: r.stderr.trim() };
}
