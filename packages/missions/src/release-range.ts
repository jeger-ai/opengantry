// MSN-0494 (#400 S6.8): a release branch merged into the default branch. Its pull request carries many missions, which
// the one-mission rule refuses. When the head is the tip of a remote `release/*` branch, each merge on its first-parent
// line is judged alone instead: one mission with a Planner stamp among its own commits and a passing run record of exactly
// the code it merged. A merge that only brings the default branch in is compared with git's own merge (MSN-0504). A name it judges is read with -z; in one it only shows, git quotes a line break.
import path from "node:path";
import { Effect } from "effect";
import { checksPassed, RUN_RECORD_SCHEMA } from "#core/run-record.js";
import type { Refusal } from "#core/refusal.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import { isVerifiableMissionPath } from "./dirty-missions.js";
import { stampedInRange } from "./git/git-proof.js";
import { extractMsnIdFromMissionBody } from "./mission/parser.js";
import { gitOutput, gitRunOk } from "./git-io.js";

/**
 * `missions`: the newest one, which the caller verifies in full. `problems`: why the branch may not be merged as it is.
 * `edited`: merges without a mission that somebody edited by hand; they pass and are named (owner decision, MSN-0504).
 */
export interface ReleaseRange {
  branch: string;
  merges: number;
  carried: number;
  missions: string[];
  problems: string[];
  edited: string[];
  /** Unsigned stamps under the warn tier. */
  warnings: string[];
}

type Release<A> = Effect.Effect<A, Refusal | FsError, GitService | FsService>;

const RELEASE_REFS = "refs/remotes/origin/release/";
const SUBJECT_MSN = /^\S+\s+\[(MSN-\d{4})\]/;

const lines = (root: string, args: string[]): Release<string[]> => Effect.map(gitOutput(root, ["-c", "core.quotePath=false", ...args]), (out) => (args.includes("-z") ? out.split("\0") : out.split("\n").map((l) => l.trim())).filter(Boolean));
const read = (root: string, args: string[]) => Effect.map(gitRunOk(root, args), (r) => (r.ok ? r.stdout.trim() : null));

/** A merge against git's automatic merge of its parents; `clean`: git merged without a conflict, to the same tree. */
export function compareMerge(root: string, merge: string): Release<{ clean: boolean; compared: boolean; line: string }> {
  return Effect.gen(function* () {
    const [, ...parents] = (yield* lines(root, ["rev-list", "--parents", "-n", "1", merge]))[0]!.split(" ");
    const short = merge.slice(0, 12);
    if (parents.length !== 2) return { clean: false, compared: false, line: `  merge ${short} has ${parents.length} parents; not compared` };
    const auto = yield* gitRunOk(root, ["-c", "core.quotePath=false", "merge-tree", "--write-tree", "--no-messages", "--name-only", parents[0]!, parents[1]!]);
    const [tree = "", ...conflicted] = auto.stdout.split("\n").filter(Boolean);
    if (!/^[0-9a-f]{40,64}$/.test(tree)) return { clean: false, compared: false, line: `  merge ${short} could not be recomputed by git; not compared` };
    const differ = yield* lines(root, ["diff-tree", "-r", "--name-only", "--no-renames", tree, merge]);
    const conflicts = auto.ok ? "" : `; git's merge conflicted in: ${conflicted.join(", ") || "(paths not listed)"}`;
    const verdict = differ.length === 0 ? "equals git's automatic merge of its parents" : `differs from git's automatic merge in: ${differ.join(", ")}`;
    return { clean: auto.ok && differ.length === 0, compared: true, line: `  merge ${short} ${verdict}${conflicts}` };
  });
}

/** Why `msn`'s run record in `merge` does not stand for what the merge brought in, or null when it does. */
function recordProblem(root: string, msn: string, mission: string, merge: string, base: string, head: string): Release<string | null> {
  return Effect.gen(function* () {
    const rel = `.gitagent/runs/${msn}.json`;
    const text = yield* read(root, ["show", `${merge}:${rel}`]);
    if (text === null) return `[${msn}] has no run record`;
    let record: { schema?: unknown; msn_id?: unknown; mission_path?: unknown; status?: unknown; head?: unknown; tree?: unknown; checks?: unknown };
    try {
      record = JSON.parse(text) as typeof record;
    } catch {
      return `[${msn}] has an unreadable run record`;
    }
    const recorded = typeof record.head === "string" && /^[0-9a-f]{40,64}$/.test(record.head) ? record.head : null;
    if (record.schema !== RUN_RECORD_SCHEMA || record.msn_id !== msn || record.status !== "PASS" || !checksPassed(record) || recorded === null) return `[${msn}] has no passing run record`;
    if (record.mission_path !== mission) return `[${msn}]'s run record is for ${String(record.mission_path)}, not for ${mission}`;
    if (!(yield* lines(root, ["rev-list", `${base}..${head}`])).includes(recorded)) return `[${msn}]'s run record names a commit outside its pull request`;
    if ((yield* read(root, ["rev-parse", "--verify", `${recorded}^{tree}`])) !== record.tree) return `[${msn}]'s run record names another tree than its commit`;
    // A merge of the base that git made alone brings only what the base holds already; the rest is the pull request's own.
    const after = [`${recorded}..${head}`, `^${base}`];
    for (const m of yield* lines(root, ["rev-list", "--merges", ...after])) if (!(yield* compareMerge(root, m)).clean) return `[${msn}]: merge ${m.slice(0, 12)} after its run record was edited by hand`;
    const later = [...new Set(yield* lines(root, ["log", "--no-merges", "--format=", "--name-only", "--no-renames", "--no-show-signature", ...after]))].filter((f) => f !== rel);
    return later.length === 0 ? null : `[${msn}] changed after its run record: ${later.slice(0, 5).join(", ")}`;
  });
}

/** One merge of the release branch: its mission file, and the merges in it that git alone did not make. */
function judgeMerge(root: string, merge: string, base: string, head: string, known: string, warnings: string[]): Release<{ mission?: string; problem?: string | null; edited?: string[] }> {
  return Effect.gen(function* () {
    const subjects = yield* lines(root, ["log", "--no-merges", "--format=%h %s", `${base}..${merge}`, `^${known}`]);
    const edited: string[] = [];
    // The merge itself when it brings no mission, and in any case the merges inside the pull request.
    for (const m of yield* lines(root, ["rev-list", "--merges", `${base}..${subjects.length === 0 ? merge : head}`, `^${known}`])) {
      const c = yield* compareMerge(root, m);
      if (!c.clean) edited.push(c.compared ? c.line : `${c.line}; it changed: ${(yield* lines(root, ["diff", "--name-only", "--no-renames", `${m}^1`, m])).join(", ")}`);
    }
    if (subjects.length === 0) return { edited };
    const ids = [...new Set(subjects.map((s) => SUBJECT_MSN.exec(s)?.[1] ?? null))];
    const msn = ids[0];
    if (ids.length !== 1 || !msn) return { problem: `carries commits of ${ids.map((id) => (id === null ? "no mission" : `[${id}]`)).join(", ")}` };
    if (!(yield* compareMerge(root, merge)).clean) return { problem: `[${msn}]: the merge was edited by hand, so no run record covers it` };
    const files = (yield* lines(root, ["diff", "--name-only", "-z", "--diff-filter=ACMRT", base, merge])).filter((f) => isVerifiableMissionPath(f) && path.posix.basename(f).startsWith(`${msn}.`));
    const mission = files[0];
    if (mission === undefined) return { problem: `[${msn}] brings no mission file` };
    if (files.length > 1) return { problem: `[${msn}] brings ${files.length} mission files: ${files.join(", ")}` };
    if (extractMsnIdFromMissionBody((yield* read(root, ["show", `${merge}:${mission}`])) ?? "", path.extname(mission)) !== msn) return { problem: `[${msn}]: ${mission} names another mission` };
    if (!(yield* stampedInRange(root, msn, mission, base, head, warnings))) return { mission, problem: `[${msn}]: ${mission} has no Planner stamp among its own commits` };
    return { edited, mission, problem: yield* recordProblem(root, msn, mission, merge, base, head) };
  });
}

/** Null unless `headSha` is the tip of a remote release branch that is merged into the default branch. */
export function releaseRange(root: string, baseSha: string, headSha: string, defaultSha: string | null): Release<ReleaseRange | null> {
  return Effect.gen(function* () {
    if (defaultSha === null || !(yield* gitRunOk(root, ["merge-base", "--is-ancestor", baseSha, defaultSha])).ok) return null;
    const branch = (yield* lines(root, ["for-each-ref", "--points-at", headSha, "--format=%(refname)", RELEASE_REFS]))[0];
    if (branch === undefined) return null;
    // Once the default branch holds the release (a rerun after the merge), what it held before: the first parent of the
    // commit on it that brought the release in, or the base when no such merge exists (a fast-forward).
    const after = (yield* gitRunOk(root, ["merge-base", "--is-ancestor", headSha, defaultSha])).ok;
    const brought = after ? (yield* lines(root, ["rev-list", "--first-parent", "--ancestry-path", "--parents", `${headSha}..${defaultSha}`])).at(-1)?.split(" ")[1] : defaultSha;
    const known = brought === undefined || brought === headSha ? baseSha : brought;
    const steps = yield* lines(root, ["rev-list", "--first-parent", "--parents", `${baseSha}..${headSha}`, `^${known}`]);
    const problems: string[] = [];
    const edited: string[] = [];
    const warnings: string[] = [];
    const missions: string[] = [];
    for (const step of steps) {
      const [merge = "", base, head, ...more] = step.split(" ");
      const at = merge.slice(0, 12);
      if (base === undefined || head === undefined || more.length > 0) {
        problems.push(`${at} is on the release branch without a pull request's merge`);
        continue;
      }
      const judged = yield* judgeMerge(root, merge, base, head, known, warnings);
      if (judged.problem) problems.push(`merge ${at} ${judged.problem}`);
      if (judged.mission !== undefined) missions.push(judged.mission);
      edited.push(...(judged.edited ?? []));
    }
    return { branch: branch.slice("refs/remotes/".length), merges: steps.length, carried: missions.length, missions: missions.slice(0, 1), problems, edited, warnings };
  });
}
