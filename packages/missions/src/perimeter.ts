import { REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import path from "node:path";
import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import type { FsError, FsService, GitService } from "#git/services.js";
import { gitRun, gitRunOk, trimmedOrNull } from "./git-io.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { toPosixRel } from "#core/posix-path.js";
import { commitSubjectHasMsnPrefix, listMsnSubjectCommitsEffect, type MsnCommitRow } from "#git/msn-commits.js";
import { listCommitChangedPaths } from "./git/git-proof.js";
import { compareMerge } from "./release-range.js";
import { resolvePlannerEmails } from "./planner-identity.js";
import { plannerSignerArgs } from "./planner-signature.js";
import type { Manifest } from "#core/manifest.js";
import { judgePath, type PathLaw } from "#core/path-law.js";
import { perimeterLaw } from "./scope-law.js";
import { resolveOrgPolicy } from "#plane/policy-resolve.js";
export interface PerimeterViolation {
  path: string;
  commit: string;
  reason: string;
  advisoryOnly: boolean;
}

interface PerimeterCheckResult {
  ok: boolean;
  violations: PerimeterViolation[];
  advisories: string[];
}

type ChangedPathsResult =
  | { ok: true; paths: string[] }
  | { ok: false; code: string; reason: string };

export const SHALLOW_HISTORY_HINT =
  "Configure CI checkout with fetch-depth: 0 or fetch the base ref explicitly before running gantry perimeter --ci.";

/** The perimeter law from the manifest and the org floor; an unreadable floor is an error, so callers fail closed. */
export function perimeterLawFor(repoRoot: string, manifest: Manifest): Effect.Effect<{ law: PathLaw; error: string | null }, never, FsService> {
  return Effect.map(resolveOrgPolicy(repoRoot), (org) =>
    org.ok ? { law: perimeterLaw(manifest, org.bundle), error: null } : { law: perimeterLaw(manifest, null), error: `org policy floor unreadable: ${org.message}` },
  );
}

/** The perimeter reads (MSN-0463). */
type Perimeter<A> = Effect.Effect<A, Refusal | FsError, GitService | FsService>;

const resolves = (repoRoot: string, ref: string): Effect.Effect<boolean, never, GitService> =>
  Effect.map(gitRunOk(repoRoot, ["rev-parse", "--verify", `${ref}^{commit}`]), (r) => trimmedOrNull(r) !== null);

export function isPerimeterProtectedPath(law: PathLaw, repoRelPath: string): boolean {
  return judgePath(law, repoRelPath)?.effect === "planner";
}

function shallowHistoryReason(baseRef: string, detail: string): string {
  return (
    `${GXT_ERROR.PERIMETER_SHALLOW_HISTORY}: cannot evaluate protected-path history for ${baseRef}..HEAD — ${detail}. ` +
    SHALLOW_HISTORY_HINT
  );
}

function listChangedPathsSinceBase(repoRoot: string, baseRef: string): Effect.Effect<ChangedPathsResult, never, GitService> {
  return Effect.gen(function* () {
  if (!(yield* resolves(repoRoot, baseRef))) {
    return {
      ok: false,
      code: GXT_ERROR.PERIMETER_SHALLOW_HISTORY,
      reason: shallowHistoryReason(baseRef, `base ref "${baseRef}" is missing or unreachable`),
    };
  }
  const r = yield* gitRun(repoRoot, ["diff", "--name-only", "-z", "--no-renames", `${baseRef}...HEAD`]);
  if (!r.ok) {
    return {
      ok: false,
      code: GXT_ERROR.PERIMETER_SHALLOW_HISTORY,
      reason: shallowHistoryReason(baseRef, r.stderr.trim() || "git diff failed"),
    };
  }
  const paths = r.stdout
    .split("\0")
    .filter((line) => line.length > 0)
    .map((rel) => toPosixRel(repoRoot, path.join(repoRoot, rel)));
  return { ok: true, paths } satisfies ChangedPathsResult;
  });
}

type CommitsInRangeResult =
  | { ok: true; commits: string[] }
  | { ok: false; code: string; reason: string };

/** All commits in baseRef..HEAD that touched repoRelPath (newest first). */
export function listCommitsTouchingPathInRange(repoRoot: string, baseRef: string, repoRelPath: string): Effect.Effect<CommitsInRangeResult, never, GitService> {
  return Effect.gen(function* () {
  if (!(yield* resolves(repoRoot, baseRef))) {
    return {
      ok: false,
      code: GXT_ERROR.PERIMETER_SHALLOW_HISTORY,
      reason: shallowHistoryReason(baseRef, `base ref "${baseRef}" is missing or unreachable`),
    };
  }
  const r = yield* gitRun(repoRoot, ["--literal-pathspecs", "log", "--format=%H", `${baseRef}..HEAD`, "--", repoRelPath]);
  if (!r.ok) {
    return {
      ok: false,
      code: GXT_ERROR.PERIMETER_SHALLOW_HISTORY,
      reason: shallowHistoryReason(baseRef, r.stderr.trim() || "git log failed"),
    };
  }
  const commits = r.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  return { ok: true, commits } satisfies CommitsInRangeResult;
  });
}

function lastCommitTouchingPath(repoRoot: string, repoRelPath: string): Effect.Effect<string | null, never, GitService> {
  return Effect.map(gitRunOk(repoRoot, ["log", "-1", "--format=%H", "HEAD", "--", repoRelPath]), trimmedOrNull);
}

function commitRow(repoRoot: string, hash: string): Effect.Effect<MsnCommitRow | null, never, GitService> {
  return Effect.map(gitRunOk(repoRoot, ["log", "-1", "--format=%H%x1f%s%x1f%ae", hash]), (r) => {
    if (!r.ok) return null;
    const parts = r.stdout.trim().split("\x1f");
    if (parts.length < 3) return null;
    return { hash: parts[0]!, subject: parts[1]!, authorEmail: parts[2]! };
  });
}

function signatureStatus(repoRoot: string, hash: string, signers: readonly string[]): Effect.Effect<string, never, GitService> {
  return Effect.map(gitRunOk(repoRoot, [...signers, "log", "-1", "--format=%G?%GS", hash]), (r) => (r.ok ? (r.stdout.trim() === "U" ? "unlisted" : r.stdout.charAt(0)) : "E"));
}

function isGoodSignature(status: string): boolean {
  return status === "G" || status === "U";
}

function findTeacherStampForPath(
  repoRoot: string,
  msnId: string,
  repoRelPath: string,
  plannerEmails: string[],
): Perimeter<MsnCommitRow | null> {
  return Effect.gen(function* () {
    const rows = yield* listMsnSubjectCommitsEffect(repoRoot, msnId);
    for (const row of rows) {
      if (!plannerEmails.includes(row.authorEmail.trim().toLowerCase())) continue;
      const changed = yield* listCommitChangedPaths(repoRoot, row.hash);
      if (changed.some((p) => p.replace(/\\/g, "/") === repoRelPath.replace(/\\/g, "/"))) return row;
    }
    return null;
  });
}

const msnOfSubject = (row: MsnCommitRow | null): string | null => row?.subject.match(/\[(MSN-\d{4})\]/)?.[1] ?? null;

interface PerimeterCheckOptions {
  baseRef: string;
  /** Authoritative CI mode: require verified cryptographic signature. */
  ci?: boolean;
}

function checkProtectedPathCi(
  repoRoot: string,
  baseRef: string,
  filePath: string,
  violations: PerimeterViolation[],
  advisories: string[],
  signers: readonly string[],
): Perimeter<void> {
  return Effect.gen(function* () {
  const range = yield* listCommitsTouchingPathInRange(repoRoot, baseRef, filePath);
  if (!range.ok) {
    violations.push({
      path: filePath,
      commit: "unknown",
      reason: range.reason,
      advisoryOnly: false,
    });
    return;
  }
  if (range.commits.length === 0) {
    violations.push({
      path: filePath,
      commit: "unknown",
      reason: `no commits in ${baseRef}..HEAD found for protected path ${filePath}`,
      advisoryOnly: false,
    });
    return;
  }
  // A merge that git made itself adds nothing; the commits it joins are judged.
  const toSign = yield* Effect.filter(range.commits, (c) => Effect.map(compareMerge(repoRoot, c), (m) => !m.clean));
  const merges = range.commits.length - toSign.length;
  for (const commit of toSign) {
    const sig = yield* signatureStatus(repoRoot, commit, signers);
    if (!isGoodSignature(sig)) {
      violations.push({
        path: filePath,
        commit,
        reason: `${GXT_ERROR.PERIMETER_VIOLATION}: protected file ${filePath} modified in ${sig === "unlisted" ? `commit ${commit.slice(0, 7)}, signed by an SSH key that ${REL_PLANNER_SIGNING_PUB} on the base branch does not list (a first key file comes in with a pull request that changes no other protected file)` : `unsigned commit ${commit.slice(0, 7)} (signature status: ${sig})`}. CI requires verified SSH/GPG signature.`,
        advisoryOnly: false,
      });
    }
  }
  const unsignedForPath = violations.filter((v) => v.path === filePath && !v.advisoryOnly);
  if (unsignedForPath.length === 0) {
    advisories.push(
      `perimeter: ${filePath} — all ${String(toSign.length)} commit(s) in range are signed${merges > 0 ? `; ${String(merges)} merge(s) that git made without a conflict need no signature` : ""}`,
    );
  }
  });
}

function checkProtectedPathLocal(
  repoRoot: string,
  filePath: string,
  plannerEmails: string[],
  violations: PerimeterViolation[],
  advisories: string[],
): Perimeter<void> {
  return Effect.gen(function* () {
  const commit = yield* lastCommitTouchingPath(repoRoot, filePath);
  if (!commit) {
    violations.push({
      path: filePath,
      commit: "unknown",
      reason: `no commit found for protected path ${filePath}`,
      advisoryOnly: true,
    });
    return;
  }

  const row = yield* commitRow(repoRoot, commit);
  if (!row) {
    violations.push({
      path: filePath,
      commit,
      reason: `cannot read commit metadata for ${commit}`,
      advisoryOnly: true,
    });
    return;
  }

  const msnId = msnOfSubject(yield* commitRow(repoRoot, commit));
  const emailMatch =
    row.authorEmail.trim().toLowerCase() &&
    plannerEmails.includes(row.authorEmail.trim().toLowerCase());
  const subjectMatch = msnId !== null && commitSubjectHasMsnPrefix(row.subject, msnId);
  const stamp =
    msnId !== null ? yield* findTeacherStampForPath(repoRoot, msnId, filePath, plannerEmails) : null;

  if (stamp) {
    advisories.push(
      `perimeter (advisory): ${filePath} — Planner email + MSN stamp hint matched ${stamp.hash.slice(0, 7)} (forgeable locally; CI verifies signature)`,
    );
    return;
  }
  advisories.push(
    `perimeter (advisory): ${filePath} modified in ${commit.slice(0, 7)} — ` +
      `email match=${String(emailMatch)}, subject MSN match=${String(subjectMatch)}. ` +
      `Local checks are forgeable; push triggers CI signature enforcement.`,
  );
  });
}

/** A check that cannot run: CI fails closed, a local run reports it as an advisory. */
function preconditionFailed(subject: string, reason: string, ci: boolean | undefined): PerimeterCheckResult {
  if (ci !== true) return { ok: true, violations: [], advisories: [reason] };
  return { ok: false, violations: [{ path: subject, commit: "unknown", reason, advisoryOnly: false }], advisories: [] };
}

export function checkPerimeter(
  repoRoot: string,
  manifest: Manifest,
  options: PerimeterCheckOptions,
): Perimeter<PerimeterCheckResult> {
  return Effect.gen(function* () {
  const changedResult = yield* listChangedPathsSinceBase(repoRoot, options.baseRef);
  if (!changedResult.ok) return preconditionFailed("(range)", changedResult.reason, options.ci);
  const perimeter = yield* perimeterLawFor(repoRoot, manifest);
  if (perimeter.error !== null) return preconditionFailed("(org policy)", perimeter.error, options.ci);
  const protectedChanged = changedResult.paths.filter((p) => isPerimeterProtectedPath(perimeter.law, p));
  if (protectedChanged.length === 0) {
    return { ok: true, violations: [], advisories: [] };
  }

  const plannerEmails = (yield* resolvePlannerEmails(repoRoot)).emails;
  const violations: PerimeterViolation[] = [];
  const advisories: string[] = [];

  // The base's keys decide. A repository without a key file takes its first one from a range that changes nothing else
  // protected; otherwise that range would bring the key and the law it is judged by.
  const first = protectedChanged.every((p) => p === REL_PLANNER_SIGNING_PUB);
  const signers = options.ci === true ? yield* plannerSignerArgs(repoRoot, first ? [options.baseRef, "HEAD"] : [options.baseRef]) : [];
  for (const filePath of protectedChanged) {
    if (options.ci === true) {
      yield* checkProtectedPathCi(repoRoot, options.baseRef, filePath, violations, advisories, signers);
    } else {
      yield* checkProtectedPathLocal(repoRoot, filePath, plannerEmails, violations, advisories);
    }
  }

  const hardFailures = violations.filter((v) => !v.advisoryOnly);
  return {
    ok: hardFailures.length === 0,
    violations,
    advisories,
  } satisfies PerimeterCheckResult;
  });
}
