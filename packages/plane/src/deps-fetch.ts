// MSN-0447 (#400 S3.1b): the dependency fetch over GitService. git is the network client (spec G7's named exception).
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import type { MissionDependencySpec } from "#core/mission-types.js";
import { GitService } from "#git/services.js";
import { assertSafeFetchRef, depsRefForRepo, gitUrlForRepo } from "./deps-slug.js";

/** Explicit network path (ADR-0026 / ADR-0044). Doctor and verify MUST NOT call this. */
export function fetchMissionDependency(root: string, dep: MissionDependencySpec): Effect.Effect<string, RefusalOf<typeof GXT_ERROR.DEPENDENCY_UNFETCHED>, GitService> {
  return Effect.gen(function* () {
    const destRef = yield* depsRefForRepo(dep.repo);
    const srcRef = yield* assertSafeFetchRef(dep.ref ?? "refs/gxt/ledger");
    const url = yield* gitUrlForRepo(dep.repo);
    const git = yield* GitService;
    const r = yield* git.run(root, ["fetch", "--", url, `${srcRef}:${destRef}`]).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: GitBroken is a service failure, not a refusal; gitRun returned it as a failed run in 4.x
      Effect.catchTag("GitBroken", (e) => Effect.succeed({ ok: false, status: -1, stdout: "", stderr: e.message })),
    );
    if (!r.ok) {
      return yield* Effect.fail(
        refusal(GXT_ERROR.DEPENDENCY_UNFETCHED, `gantry deps fetch failed for ${dep.repo}: ${r.stderr.trim()}`, { hint: "grant read access to refs/gxt/ledger or check the URL" }),
      );
    }
    return destRef;
  });
}
