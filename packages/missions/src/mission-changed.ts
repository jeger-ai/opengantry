import path from "node:path";
import { Effect } from "effect";
import { CLI_NAME } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import { isVerifiableMissionPath } from "./dirty-missions.js";
import { exists, gitOutput, gitRunOk, trimmedOrNull } from "./git-io.js";
import { releaseRange, type ReleaseRange } from "./release-range.js";

const MSN_TAG_RE = /\[(MSN-\d{4})\]/g;

/** The changed-missions reads (MSN-0463): a failed git read refuses GXT_VERIFY_GIT_FAILED at exit 1, as the callers gave. */
type Changed<A> = Effect.Effect<A, Refusal | FsError, GitService | FsService>;

const revParse = (repoRoot: string, ref: string): Effect.Effect<string | null, never, GitService> =>
  Effect.map(gitRunOk(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]), trimmedOrNull);

export function resolveDefaultChangedBaseRef(repoRoot: string): Effect.Effect<string, never, GitService> {
  return Effect.gen(function* () {
    for (const candidate of ["origin/main", "origin/master", "main", "master"] as const) {
      if (yield* revParse(repoRoot, candidate)) return candidate;
    }
    return "HEAD~1";
  });
}

type ChangedMissionsDiscovery =
  | {
      kind: "ok";
      missions: string[];
      uniqueMsns: string[];
      purityMsn: string | null;
      companionCount: number;
      baseSha: string;
      headSha: string;
      /** A release branch into the default one: `missions` is its newest (MSN-0494). */
      release?: ReleaseRange;
    }
  | { kind: "contamination"; uniqueMsns: string[]; baseSha: string; headSha: string; release?: ReleaseRange }
  | {
      kind: "purity_mismatch";
      purityMsn: string;
      missions: string[];
      uniqueMsns: string[];
      baseSha: string;
      headSha: string;
    };

/**
 * The remote-tracking default branch (`origin/HEAD`, `origin/main`, `origin/master`), never a local branch: it is the
 * copy fetched from the remote, which the branch under review cannot move. Null when there is none, and then every
 * range is judged as it was before MSN-0432.
 */
function remoteDefaultBranch(repoRoot: string): Effect.Effect<string | null, never, GitService> {
  return Effect.gen(function* () {
    for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
      const sha = yield* revParse(repoRoot, ref);
      if (sha) return sha;
    }
    return null;
  });
}

/**
 * The default branch to leave out of a range whose base is not on it (a range into release/5.0), else null: a range
 * into main, also one whose head main has since reached, is judged as before MSN-0432.
 */
export function integrationDefault(repoRoot: string, baseSha: string): Effect.Effect<string | null, never, GitService> {
  return Effect.gen(function* () {
    const defaultSha = yield* remoteDefaultBranch(repoRoot);
    if (!defaultSha || (yield* gitRunOk(repoRoot, ["merge-base", "--is-ancestor", baseSha, defaultSha])).ok) return null;
    return defaultSha;
  });
}

/**
 * The range's own commits: `base..head` without what the default branch holds (MSN-0432). A merge that brings the default
 * branch into an integration branch carries commits that were verified there; they are not part of the range.
 */
export function ownRange(baseSha: string, headSha: string, defaultSha: string | null): string[] {
  return defaultSha ? [`${baseSha}..${headSha}`, `^${defaultSha}`] : [`${baseSha}..${headSha}`];
}

function listUniqueMsnIds(repoRoot: string, baseSha: string, headSha: string, defaultSha: string | null): Changed<string[]> {
  // A failed or cut-short read refuses: "no missions changed" would skip their verification (MSN-0389).
  return Effect.map(gitOutput(repoRoot, ["log", "--no-merges", "--format=%s", ...ownRange(baseSha, headSha, defaultSha)]), (out) => {
    const ids = new Set<string>();
    for (const line of out.split("\n")) {
      MSN_TAG_RE.lastIndex = 0;
      let match: RegExpExecArray | null = MSN_TAG_RE.exec(line);
      while (match !== null) {
        ids.add(match[1]!);
        match = MSN_TAG_RE.exec(line);
      }
    }
    return [...ids].sort();
  });
}

/** True when `rel` has the same blob at `headSha` as on the default branch: it was verified there (MSN-0432). */
function sameAsDefault(repoRoot: string, headSha: string, defaultSha: string | null, rel: string): Effect.Effect<boolean, never, GitService> {
  if (!defaultSha) return Effect.succeed(false);
  const blob = (rev: string) => gitRunOk(repoRoot, ["rev-parse", "--verify", "-q", `${rev}:${rel}`]);
  return Effect.map(Effect.all([blob(headSha), blob(defaultSha)]), ([head, main]) => head.ok && main.ok && head.stdout.trim() !== "" && head.stdout.trim() === main.stdout.trim());
}

function listChangedMissionFiles(repoRoot: string, baseSha: string, headSha: string, defaultSha: string | null): Changed<string[]> {
  return Effect.gen(function* () {
    const out: string[] = [];
    for (const line of (yield* gitOutput(repoRoot, ["diff", "--name-only", "--diff-filter=ACMRT", `${baseSha}...${headSha}`])).split("\n")) {
      const rel = line.trim().replace(/\\/g, "/");
      if (!rel || !isVerifiableMissionPath(rel)) continue;
      if (!(yield* exists(path.join(repoRoot, rel)))) continue;
      if (yield* sameAsDefault(repoRoot, headSha, defaultSha, rel)) continue;
      out.push(rel);
    }
    return [...new Set(out)].sort();
  });
}

/** What the release-branch rule found wrong, as lines after the contamination message; empty when it does not apply. */
export const releaseProblems = (release: ReleaseRange | undefined): string =>
  release ? `\n  ${release.branch} may carry many missions, but not like this:\n${(release.problems.length > 0 ? release.problems : ["it carries no mission"]).map((p) => `    ${p}`).join("\n")}` : "";

function filterByPurityMsn(missions: string[], purityMsn: string): string[] {
  const prefix = `${purityMsn}.`;
  return missions.filter((rel) => path.posix.basename(rel).startsWith(prefix));
}

export function discoverChangedMissions(
  repoRoot: string,
  options: { baseRef?: string; headRef?: string } = {},
): Changed<ChangedMissionsDiscovery> {
  return Effect.gen(function* () {
  const invalidRef = (which: string, ref: string) =>
    Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} mission changed: invalid ${which} ref: ${ref}`, { exitCode: EXIT_CODE.USAGE }));
  const baseRef = options.baseRef?.trim() || (yield* resolveDefaultChangedBaseRef(repoRoot));
  const headRef = options.headRef?.trim() || "HEAD";
  const baseSha = yield* revParse(repoRoot, baseRef);
  if (!baseSha) return yield* invalidRef("base", baseRef);
  const headSha = yield* revParse(repoRoot, headRef);
  if (!headSha) return yield* invalidRef("head", headRef);

  const defaultSha = yield* integrationDefault(repoRoot, baseSha);
  const uniqueMsns = yield* listUniqueMsnIds(repoRoot, baseSha, headSha, defaultSha);
  if (uniqueMsns.length > 1) {
    const release = yield* releaseRange(repoRoot, baseSha, headSha, yield* remoteDefaultBranch(repoRoot));
    if (release === null) return { kind: "contamination", uniqueMsns, baseSha, headSha };
    if (release.problems.length > 0 || release.missions.length === 0) return { kind: "contamination", uniqueMsns, baseSha, headSha, release };
    return { kind: "ok", missions: release.missions, uniqueMsns, purityMsn: null, companionCount: 0, baseSha, headSha, release };
  }

  const missions = yield* listChangedMissionFiles(repoRoot, baseSha, headSha, defaultSha);
  if (uniqueMsns.length === 1) {
    const purityMsn = uniqueMsns[0]!;
    if (missions.length === 0) {
      return {
        kind: "ok",
        missions: [],
        uniqueMsns,
        purityMsn,
        companionCount: 0,
        baseSha,
        headSha,
      };
    }
    const filtered = filterByPurityMsn(missions, purityMsn);
    if (filtered.length === 0) {
      return { kind: "purity_mismatch", purityMsn, missions, uniqueMsns, baseSha, headSha };
    }
    return {
      kind: "ok",
      missions: filtered,
      uniqueMsns,
      purityMsn,
      companionCount: missions.length - filtered.length,
      baseSha,
      headSha,
    };
  }

  return {
    kind: "ok",
    missions,
    uniqueMsns,
    purityMsn: null,
    companionCount: 0,
    baseSha,
    headSha,
  };
  });
}
