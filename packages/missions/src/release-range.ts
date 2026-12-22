// MSN-0494 (#400 S6.8): a release branch merged into the default branch. Its pull request carries many missions, which
// the one-mission rule refuses. When the head is the tip of a remote `release/*` branch, each merge on its first-parent
// line is judged alone instead: one Planner-stamped mission, with a passing run record of exactly the code it merged.
import path from "node:path";
import { Effect } from "effect";
import { RUN_RECORD_SCHEMA } from "#core/run-record.js";
import type { Refusal } from "#core/refusal.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import { isVerifiableMissionPath } from "./dirty-missions.js";
import { assertPlannerMissionProof } from "./git/git-proof.js";
import { gitOutput, gitRunOk } from "./git-io.js";

/** `missions`: the newest one, which the caller verifies in full. `problems`: why the branch may not be merged as it is. */
export interface ReleaseRange {
  branch: string;
  merges: number;
  missions: string[];
  problems: string[];
}

type Release<A> = Effect.Effect<A, Refusal | FsError, GitService | FsService>;

const RELEASE_REFS = "refs/remotes/origin/release/";
const SUBJECT_MSN = /^\[(MSN-\d{4})\]/;

const lines = (root: string, args: string[]): Release<string[]> => Effect.map(gitOutput(root, args), (out) => out.split("\n").map((l) => l.trim()).filter(Boolean));
const read = (root: string, args: string[]) => Effect.map(gitRunOk(root, args), (r) => (r.ok ? r.stdout.trim() : null));

/** Why `msn`'s run record in `merge` does not stand for what the merge brought in, or null when it does. */
function recordProblem(root: string, msn: string, merge: string, base: string, head: string): Release<string | null> {
  return Effect.gen(function* () {
    const rel = `.gitagent/runs/${msn}.json`;
    const text = yield* read(root, ["show", `${merge}:${rel}`]);
    if (text === null) return `[${msn}] has no run record`;
    let record: { schema?: unknown; msn_id?: unknown; status?: unknown; head?: unknown; tree?: unknown };
    try {
      record = JSON.parse(text) as typeof record;
    } catch {
      return `[${msn}] has an unreadable run record`;
    }
    const recorded = typeof record.head === "string" && /^[0-9a-f]{40,64}$/.test(record.head) ? record.head : null;
    if (record.schema !== RUN_RECORD_SCHEMA || record.msn_id !== msn || record.status !== "PASS" || recorded === null) return `[${msn}] has no passing run record`;
    if (!(yield* lines(root, ["rev-list", `${base}..${head}`])).includes(recorded)) return `[${msn}]'s run record names a commit outside its pull request`;
    if ((yield* read(root, ["rev-parse", "--verify", `${recorded}^{tree}`])) !== record.tree) return `[${msn}]'s run record names another tree than its commit`;
    const later = (yield* lines(root, ["diff", "--name-only", "--no-renames", recorded, head])).filter((f) => f !== rel);
    return later.length === 0 ? null : `[${msn}] changed after its run record: ${later.slice(0, 5).join(", ")}`;
  });
}

/** One merge of the release branch: its mission file, null for a merge that brings only the default branch's commits. */
function judgeMerge(root: string, merge: string, base: string, head: string, defaultSha: string): Release<{ mission: string | null; problem: string | null }> {
  const refused = (problem: string) => ({ mission: null, problem });
  return Effect.gen(function* () {
    const subjects = yield* lines(root, ["log", "--no-merges", "--format=%s", `${base}..${merge}`, `^${defaultSha}`]);
    if (subjects.length === 0) return { mission: null, problem: null };
    const ids = [...new Set(subjects.map((s) => SUBJECT_MSN.exec(s)?.[1] ?? null))];
    const msn = ids[0];
    if (ids.length !== 1 || !msn) return refused(`carries commits of ${ids.map((id) => (id === null ? "no mission" : `[${id}]`)).join(", ")}`);
    const automatic = yield* read(root, ["merge-tree", "--write-tree", "--no-messages", base, head]);
    if (automatic === null || automatic !== (yield* read(root, ["rev-parse", "--verify", `${merge}^{tree}`]))) return refused(`[${msn}]: the merge was edited by hand, so no run record covers it`);
    const mission = (yield* lines(root, ["diff", "--name-only", "--diff-filter=ACMRT", base, merge])).find((f) => isVerifiableMissionPath(f) && path.posix.basename(f).startsWith(`${msn}.`));
    if (mission === undefined) return refused(`[${msn}] brings no mission file`);
    const problem = yield* recordProblem(root, msn, merge, base, head);
    return { mission, problem };
  });
}

/** Null unless `headSha` is the tip of a remote release branch that is merged into the default branch. */
export function releaseRange(root: string, baseSha: string, headSha: string, defaultSha: string | null): Release<ReleaseRange | null> {
  return Effect.gen(function* () {
    if (defaultSha === null || !(yield* gitRunOk(root, ["merge-base", "--is-ancestor", baseSha, defaultSha])).ok) return null;
    const branch = (yield* lines(root, ["for-each-ref", "--points-at", headSha, "--format=%(refname)", RELEASE_REFS]))[0];
    if (branch === undefined) return null;
    const steps = yield* lines(root, ["rev-list", "--first-parent", "--parents", `${baseSha}..${headSha}`, `^${defaultSha}`]);
    const problems: string[] = [];
    const missions: string[] = [];
    for (const step of steps) {
      const [merge = "", base, head, ...more] = step.split(" ");
      const at = merge.slice(0, 12);
      if (base === undefined || head === undefined || more.length > 0) {
        problems.push(`${at} is on the release branch without a pull request's merge`);
        continue;
      }
      const judged = yield* judgeMerge(root, merge, base, head, defaultSha);
      if (judged.problem !== null) problems.push(`merge ${at} ${judged.problem}`);
      if (judged.mission !== null) missions.push(judged.mission);
    }
    // The stamp as `gantry verify` checks it, over the whole range: an older mission lies beyond the usual scan depth.
    const depth = (yield* lines(root, ["rev-list", headSha])).length;
    for (const mission of missions) {
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a missing stamp is a problem of the range, kept with its message
      const proof = yield* Effect.exit(assertPlannerMissionProof(root, path.join(root, mission), { scanDepth: depth }));
      if (proof._tag === "Failure") problems.push(`${mission} has no Planner stamp`);
    }
    return { branch: branch.slice("refs/remotes/".length), merges: steps.length, missions: missions.slice(0, 1), problems };
  });
}
