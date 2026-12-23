import { EXIT_CODE } from "#core/exit-codes.js";
import { Effect } from "effect";
import path from "node:path";
import { setExitCode } from "../output/cli-io.js";
import { type CommandEffect, type CommandPresentation, runCommandEffect } from "../output/command-boundary.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import type { ParsedMission } from "#core/mission-types.js";
import { parseMissionFile } from "#missions/mission/parser.js";
import { resolveMissionArgEffect } from "../flows/mission-arg.js";
import { fetchMissionDependency } from "#plane/deps-fetch.js";
import { checkMissionDependencies, type DependencyCheckResult } from "#plane/deps-resolve.js";
import { CLI_NAME } from "#core/constants.js";
import { type FsService, GitService } from "#git/services.js";
import { exists, gitRun } from "#missions/git-io.js";

function loadMissionDeps(root: string, missionArg?: string): Effect.Effect<ParsedMission, unknown, FsService> {
  return Effect.flatMap(resolveMissionArgEffect(root, missionArg), (resolved) => parseMissionFile(root, resolved.missionRel));
}

export function reportDependencyResults(
  results: DependencyCheckResult[],
  opts: { headline: string },
): CommandPresentation {
  const failed = results.filter((r) => r.code !== "ok");
  if (failed.length > 0) setExitCode(EXIT_CODE.FAILURE);
  const human =
    results.length === 0
      ? `${opts.headline}: 0 dependency check(s)`
      : results.map((r) => `${opts.headline}: ${r.repo} ${r.msn_id} ${r.code}`);
  return {
    json: { status: failed.length === 0 ? "ok" : "failed", results },
    human,
  };
}

export const runDepsFetch = (opts: { mission?: string; json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const mission = yield* loadMissionDeps(root, opts.mission);
      const refs = yield* Effect.forEach(mission.dependsOn, (d) => fetchMissionDependency(root, d));
      return { json: { status: "ok", refs }, human: `gantry deps fetch: ${refs.length} ref(s)` };
    }),
  );

export const runDepsCheck = (opts: { mission?: string; since?: string; json?: boolean }): CommandEffect =>
  opts.since !== undefined
    ? runDepsCheckSince(opts.since, opts.json)
    : runCommandEffect(
        { json: opts.json },
        Effect.gen(function* () {
          const { root } = yield* loadWorkspaceEffect();
          const mission = yield* loadMissionDeps(root, opts.mission);
          return reportDependencyResults(yield* checkMissionDependencies(root, mission), { headline: "gantry deps check" });
        }),
      );

/** What to diff from: `tag^`; the empty tree when `tag` is a root commit, an error when it is a shallow clone's boundary. */
function sinceBase(root: string, tag: string): Effect.Effect<string, Error, GitService> {
  return Effect.gen(function* () {
    const parents = yield* gitRun(root, ["rev-list", "--parents", "-n1", `${tag}^{commit}`, "--"]);
    if (!parents.ok || parents.stdout.trim().split(/\s+/).length > 1) return `${tag}^`; // an unknown ref fails in the diff itself
    if ((yield* gitText(root, ["rev-parse", "--is-shallow-repository"])).trim() === "true") {
      return yield* Effect.fail(new Error(`gantry: --since ${tag} is a shallow clone's boundary commit: fetch more history (git fetch --deepen=<n> or --unshallow)`));
    }
    // A root commit: every file is new.
    const hashed = Effect.flatMap(Effect.service(GitService), (git) => git.run(root, ["hash-object", "-t", "tree", "--stdin"], { input: "" }));
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a git run that broke fails with the message a failed one has
    const empty = yield* Effect.mapError(hashed, (e) => new Error(`gantry: git hash-object -t tree failed: ${e.message.trim()}`));
    if (!empty.ok || !empty.stdout.trim()) return yield* Effect.fail(new Error(`gantry: git hash-object -t tree failed: ${empty.stderr.trim() || `exit ${String(empty.status)}`}`));
    return empty.stdout.trim();
  });
}

/** stdout of a git read that must succeed: a failed or cut-short one is an error with git's reason, never an empty listing (MSN-0389). */
const gitText = (root: string, args: string[]): Effect.Effect<string, Error, GitService> =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a read that broke fails with the message a failed one has
  Effect.mapError(Effect.flatMap(Effect.service(GitService), (git) => git.output(root, args)), (e) =>
    e._tag === "GitFailed" ? e : new Error(`${CLI_NAME}: git ${args.join(" ")} failed: ${e.message.trim().split("\n")[0] || "exit null"}`),
  );

/** `deps check --since <ref>`: every mission file changed since the ref (a release tag). */
const runDepsCheckSince = (since: string, json: boolean | undefined): CommandEffect =>
  runCommandEffect(
    { json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const tag = since.trim();
      // A failed diff (an unknown ref, a shallow clone) is an error, never "no mission changed" (MSN-0393).
      const listing = yield* gitText(root, ["diff", "--name-only", ...(tag ? [yield* sinceBase(root, tag), "HEAD"] : ["HEAD"]), "--", ".gitagent/missions/"]);
      const files = listing.split("\n").map((s) => s.trim()).filter((s) => s.endsWith(".yaml") || s.endsWith(".yml"));
      const results: DependencyCheckResult[] = [];
      for (const rel of files) {
        if (!(yield* exists(path.join(root, rel)))) continue;
        results.push(...(yield* checkMissionDependencies(root, yield* parseMissionFile(root, rel))));
      }
      return reportDependencyResults(results, { headline: "gantry deps check" });
    }),
  );
