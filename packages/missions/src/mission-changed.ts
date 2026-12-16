import fs from "node:fs";
import path from "node:path";
import { CLI_NAME } from "#core/constants.js";
import { isVerifiableMissionPath } from "./dirty-missions.js";
import { GantryUserError } from "#core/user-error.js";
import { gitOutput, gitRevParse, gitRunOk } from "#git/git.js";

const MSN_TAG_RE = /\[(MSN-\d{4})\]/g;

export function resolveDefaultChangedBaseRef(repoRoot: string): string {
  for (const candidate of ["origin/main", "origin/master", "main", "master"] as const) {
    if (gitRevParse(repoRoot, candidate)) return candidate;
  }
  return "HEAD~1";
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
    }
  | { kind: "contamination"; uniqueMsns: string[]; baseSha: string; headSha: string }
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
function remoteDefaultBranch(repoRoot: string): string | null {
  for (const ref of ["refs/remotes/origin/HEAD", "refs/remotes/origin/main", "refs/remotes/origin/master"]) {
    const sha = gitRevParse(repoRoot, ref);
    if (sha) return sha;
  }
  return null;
}

/**
 * The default branch to leave out of a range whose base is not on it (a range into release/5.0), else null: a range
 * into main, also one whose head main has since reached, is judged as before MSN-0432.
 */
export function integrationDefault(repoRoot: string, baseSha: string): string | null {
  const defaultSha = remoteDefaultBranch(repoRoot);
  if (!defaultSha || gitRunOk(repoRoot, ["merge-base", "--is-ancestor", baseSha, defaultSha]).ok) return null;
  return defaultSha;
}

/**
 * The range's own commits: `base..head` without what the default branch holds (MSN-0432). A merge that brings the default
 * branch into an integration branch carries commits that were verified there; they are not part of the range.
 */
export function ownRange(baseSha: string, headSha: string, defaultSha: string | null): string[] {
  return defaultSha ? [`${baseSha}..${headSha}`, `^${defaultSha}`] : [`${baseSha}..${headSha}`];
}

function listUniqueMsnIds(repoRoot: string, baseSha: string, headSha: string, defaultSha: string | null): string[] {
  // A failed or cut-short read throws: "no missions changed" would skip their verification (MSN-0389).
  const ids = new Set<string>();
  for (const line of gitOutput(repoRoot, ["log", "--no-merges", "--format=%s", ...ownRange(baseSha, headSha, defaultSha)]).split("\n")) {
    MSN_TAG_RE.lastIndex = 0;
    let match: RegExpExecArray | null = MSN_TAG_RE.exec(line);
    while (match !== null) {
      ids.add(match[1]!);
      match = MSN_TAG_RE.exec(line);
    }
  }
  return [...ids].sort();
}

/** True when `rel` has the same blob at `headSha` as on the default branch: it was verified there (MSN-0432). */
function sameAsDefault(repoRoot: string, headSha: string, defaultSha: string | null, rel: string): boolean {
  if (!defaultSha) return false;
  const blob = (rev: string) => gitRunOk(repoRoot, ["rev-parse", "--verify", "-q", `${rev}:${rel}`]);
  const head = blob(headSha);
  const main = blob(defaultSha);
  return head.ok && main.ok && head.stdout.trim() !== "" && head.stdout.trim() === main.stdout.trim();
}

function listChangedMissionFiles(repoRoot: string, baseSha: string, headSha: string, defaultSha: string | null): string[] {
  const out: string[] = [];
  for (const line of gitOutput(repoRoot, ["diff", "--name-only", "--diff-filter=ACMRT", `${baseSha}...${headSha}`]).split("\n")) {
    const rel = line.trim().replace(/\\/g, "/");
    if (!rel || !isVerifiableMissionPath(rel)) continue;
    if (!fs.existsSync(path.join(repoRoot, rel))) continue;
    if (sameAsDefault(repoRoot, headSha, defaultSha, rel)) continue;
    out.push(rel);
  }
  return [...new Set(out)].sort();
}

function filterByPurityMsn(missions: string[], purityMsn: string): string[] {
  const prefix = `${purityMsn}.`;
  return missions.filter((rel) => path.posix.basename(rel).startsWith(prefix));
}

export function discoverChangedMissions(
  repoRoot: string,
  options: { baseRef?: string; headRef?: string } = {},
): ChangedMissionsDiscovery {
  const baseRef = options.baseRef?.trim() || resolveDefaultChangedBaseRef(repoRoot);
  const headRef = options.headRef?.trim() || "HEAD";
  const baseSha = gitRevParse(repoRoot, baseRef);
  if (!baseSha) {
    throw new GantryUserError(
      "INVALID_ARGUMENT",
      `${CLI_NAME} mission changed: invalid base ref: ${baseRef}`,
      undefined,
      2,
    );
  }
  const headSha = gitRevParse(repoRoot, headRef);
  if (!headSha) {
    throw new GantryUserError(
      "INVALID_ARGUMENT",
      `${CLI_NAME} mission changed: invalid head ref: ${headRef}`,
      undefined,
      2,
    );
  }

  const defaultSha = integrationDefault(repoRoot, baseSha);
  const uniqueMsns = listUniqueMsnIds(repoRoot, baseSha, headSha, defaultSha);
  if (uniqueMsns.length > 1) {
    return { kind: "contamination", uniqueMsns, baseSha, headSha };
  }

  const missions = listChangedMissionFiles(repoRoot, baseSha, headSha, defaultSha);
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
}
