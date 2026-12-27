import { Effect } from "effect";
import { GitService } from "./services.js";

/** Staged paths from the index (not working tree), each name as it is (-z: git quotes none); a failed or broken git run lists none. */
export function gitStagedNameOnly(repoRoot: string): Effect.Effect<string[], never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) => git.run(repoRoot, ["diff", "--cached", "--name-only", "-z", "--diff-filter=ACMR"])).pipe(
    Effect.map((r) => (r.ok ? r.stdout.split("\0").filter(Boolean) : [])),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as a failed one, as gitRun did
    Effect.orElseSucceed(() => []),
  );
}

/** Stage a repo-relative path (`git add -- path`); a run that broke is a failed one with its reason. */
export function gitStagePath(repoRoot: string, repoRel: string): Effect.Effect<{ ok: boolean; stderr: string }, never, GitService> {
  return Effect.flatMap(Effect.service(GitService), (git) => git.run(repoRoot, ["add", "--", repoRel])).pipe(
    Effect.map((r) => ({ ok: r.ok, stderr: r.stderr.trim() })),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken git run reads as a failed one, as gitRun did
    Effect.catch((e) => Effect.succeed({ ok: false, stderr: e.message.trim() })),
  );
}
