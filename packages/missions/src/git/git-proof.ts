import path from "node:path";
import { Effect } from "effect";
import { GXT_ERROR, mapGitProofCodeToGxt } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { type FsError, type FsService, GitService } from "#git/services.js";
import { GIT_CONFIG_PLANNER_EMAILS } from "../config-namespace.js";
import { CLI_NAME, MSN_ID_PATTERN } from "#core/constants.js";
import { toPosixRel } from "#core/posix-path.js";
import { listMsnSubjectCommitsEffect, resolveMsnScanDepth, type MsnCommitRow } from "#git/msn-commits.js";
import { hintGitProof, type GitProofHintContext } from "../fix-hints.js";
import { extractMsnIdFromMissionPath } from "../mission/parser.js";
import { resolvePlannerEmails } from "../planner-identity.js";
import { loadGxtConfigEffect } from "../gxt-config.js";
import { resolvePlannerSignatureTier } from "#core/config.js";
import { checkPlannerStampSignature } from "../planner-signature.js";
import { archOverrideAdvisoryMessage, commitSubjectHasArchOverride } from "../arch-override.js";

type Proof<A> = Effect.Effect<A, Refusal | FsError, GitService | FsService>;

/** A git-proof refusal: the code its legacy name maps to; the message keeps that name, which verify's hints read. */
function gitProofRefusal(code: string, detail: string, ctx: GitProofHintContext = {}): Effect.Effect<never, Refusal> {
  return Effect.fail(refusal(mapGitProofCodeToGxt(code), `${CLI_NAME} verify: git-proof: ${code} — ${detail}`, { hint: hintGitProof(code, ctx) }));
}

/** Missions verified by `gantry verify` must live under this repo-relative prefix. */
export const REL_MISSIONS_PREFIX = ".gitagent/missions/" as const;

export function missionPathRepoRelative(root: string, missionAbsolutePath: string): Effect.Effect<string, Refusal> {
  const absMission = path.resolve(missionAbsolutePath);
  const absRoot = path.resolve(root);
  const rel = path.relative(absRoot, absMission);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    return Effect.fail(refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} verify: mission file is outside repository root (${missionAbsolutePath})`, { exitCode: EXIT_CODE.USAGE }));
  }
  return Effect.succeed(toPosixRel(absRoot, absMission));
}

function assertMissionUnderMissionsDir(repoRelMissionPath: string): Effect.Effect<void, Refusal> {
  const norm = repoRelMissionPath.replace(/\\/g, "/");
  if (norm.startsWith(REL_MISSIONS_PREFIX)) return Effect.void;
  return gitProofRefusal("MISSION_OUTSIDE_MISSIONS_DIR", `mission must live under ${REL_MISSIONS_PREFIX} (got "${norm}")`, { repoRelMission: norm });
}

function normalizeChangedPath(p: string): string {
  return p.trim().replaceAll(path.sep, "/");
}

/** Paths changed in commit `hash` (repo-relative forward slashes); a failed read refuses GXT_VERIFY_GIT_FAILED (exit 2). */
export function listCommitChangedPaths(root: string, hash: string): Effect.Effect<string[], Refusal, GitService> {
  return Effect.gen(function* () {
    const git = yield* GitService;
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: git that did not run is the same failed read
    const r = yield* Effect.catch(git.run(root, ["show", "--name-only", "-z", "--no-renames", "--pretty=format:", hash]), (e) => Effect.succeed({ ok: false, stdout: "", stderr: e.message }));
    if (!r.ok) {
      return yield* Effect.fail(refusal(GXT_ERROR.VERIFY_GIT_FAILED, `${CLI_NAME} verify: git-proof: git show failed for ${hash}: ${r.stderr.trim() || "unknown"}`, { exitCode: EXIT_CODE.USAGE }));
    }
    return r.stdout.split("\0").map(normalizeChangedPath).filter((l) => l.length > 0);
  });
}

function isPlannerEmail(authorEmail: string, plannerEmails: string[]): boolean {
  return plannerEmails.includes(authorEmail.trim().toLowerCase());
}

function commitTouchesMission(changed: string[], repoRelMission: string): boolean {
  const normMission = repoRelMission.replace(/\\/g, "/");
  return changed.some((p) => p.replace(/\\/g, "/") === normMission);
}

/** The first row (newest first) whose commit modifies the mission file. */
function firstTouching(root: string, rows: readonly MsnCommitRow[], repoRelMission: string): Effect.Effect<MsnCommitRow | null, Refusal, GitService> {
  return Effect.gen(function* () {
    for (const r of rows) if (commitTouchesMission(yield* listCommitChangedPaths(root, r.hash), repoRelMission)) return r;
    return null;
  });
}

/**
 * The Planner stamp commit for an MSN (RULES §6.1): the newest commit whose subject begins with [MSN], whose author is
 * on the Planner allowlist and which modifies the mission file; null when there is none or no allowlist is configured.
 * The planner allowlist and the MSN commit listing port in their own slices and run inside this Effect.
 */
export function findPlannerStamp(root: string, msnId: string, repoRelMission: string, scanDepth?: number, range?: string): Effect.Effect<MsnCommitRow | null, Refusal | FsError, GitService | FsService> {
  return Effect.gen(function* () {
    const plannerEmails = (yield* resolvePlannerEmails(root)).emails;
    if (plannerEmails.length === 0) return null;
    const rows = (yield* listMsnSubjectCommitsEffect(root, msnId, resolveMsnScanDepth(scanDepth), range)).filter((r) => isPlannerEmail(r.authorEmail, plannerEmails));
    return yield* firstTouching(root, rows, repoRelMission);
  });
}

/** Whether the commits `baseRef..head` hold a Planner stamp of the mission, signed as the signature tier asks by a key of `baseRef`. */
export function stampedInRange(root: string, msnId: string, repoRelMission: string, baseRef: string, head: string, warnings: string[]): Effect.Effect<boolean, Refusal | FsError, GitService | FsService> {
  return Effect.gen(function* () {
    const stamp = yield* findPlannerStamp(root, msnId, repoRelMission, 1_000_000, `${baseRef}..${head}`);
    if (stamp === null) return false;
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unsigned stamp under `require` is no stamp
    return (yield* Effect.exit(enforcePlannerStampSignature(root, stamp, { root, missionPath: repoRelMission, msnId, repoRelMission }, { baseRef, warnings })))._tag === "Success";
  });
}

export interface PlannerMissionProofOptions {
  /** Max commits to scan in `git log` (default 200). */
  scanDepth?: number;
  /** When set, must match parser-resolved mission MSN (avoids re-resolving identity from disk). */
  msnId?: string;
  /** The range's base: the Planner's signing keys are read there (default HEAD). */
  baseRef?: string | undefined;
  /** Collects the non-fatal advisories (an unsigned stamp under the warn tier, an arch override); the caller shows them. */
  warnings?: string[];
}

function enforcePlannerStampSignature(root: string, stamp: MsnCommitRow, ctx: GitProofHintContext, options?: PlannerMissionProofOptions): Proof<void> {
  return Effect.gen(function* () {
    const signatureTier = resolvePlannerSignatureTier(yield* loadGxtConfigEffect(root));
    if (signatureTier === "off") return;
    const sig = yield* checkPlannerStampSignature(root, stamp.hash, options?.baseRef);
    if (sig.ok) return;
    const detail = `Planner stamp ${stamp.hash} is unsigned (git %G?=${sig.status})`;
    if (signatureTier === "require") {
      return yield* gitProofRefusal("PLANNER_STAMP_UNSIGNED", detail, { ...ctx, stampHash: stamp.hash, stampSubject: stamp.subject.trim() });
    }
    options?.warnings?.push(`${CLI_NAME} verify: ${detail}`);
  });
}

/**
 * Forensic gate (v0.6.2, rule amended by ADR-0052 step 4): MSN is read from the mission file; the stamp is the most
 * recent Planner-authored commit whose subject starts with `[MSN-XXXX]` and which modifies that mission path. Returns
 * the resolved MSN id. MSN-0460: an Effect; each failed check is its git-proof refusal.
 */
export function assertPlannerMissionProof(root: string, missionAbsolutePath: string, options?: PlannerMissionProofOptions): Proof<string> {
  return Effect.gen(function* () {
    const msnId = options?.msnId && MSN_ID_PATTERN.test(options.msnId) ? options.msnId : yield* extractMsnIdFromMissionPath(missionAbsolutePath);
    const missionPath = missionAbsolutePath;
    if (!msnId || !MSN_ID_PATTERN.test(msnId)) {
      return yield* gitProofRefusal("MISSION_MISSING_MSN", "The mission file is missing a valid [MSN-XXXX] identifier (YAML/frontmatter msn_id or msnId, line-start [MSN-NNNN], or # Mission: line).", { root, missionPath });
    }

    const plannerIdentity = yield* resolvePlannerEmails(root);
    const plannerEmails = plannerIdentity.emails;
    if (plannerEmails.length === 0) {
      return yield* gitProofRefusal("PLANNER_IDENTITY_UNCONFIGURED", "No Planner allowlist configured for this repository.", { root, missionPath, msnId });
    }

    const repoRelMission = yield* missionPathRepoRelative(root, missionAbsolutePath);
    yield* assertMissionUnderMissionsDir(repoRelMission);

    const rows = yield* listMsnSubjectCommitsEffect(root, msnId, resolveMsnScanDepth(options?.scanDepth));
    if (rows.length === 0) {
      return yield* gitProofRefusal("NO_MSN_COMMITS", `No commits found starting with [${msnId}]. Did you commit the mission? The newest ${resolveMsnScanDepth(options?.scanDepth)} commits were searched: after a large merge raise --scan-depth or GANTRY_MSN_SCAN_DEPTH.`, { root, missionPath, msnId, repoRelMission });
    }

    const plannerRows = rows.filter((r) => isPlannerEmail(r.authorEmail, plannerEmails));
    const newestPlanner = plannerRows[0];
    if (!newestPlanner) {
      const latest = rows[0]!;
      return yield* gitProofRefusal("NO_PLANNER_MSN_COMMIT", `The legislation was committed by ${JSON.stringify(latest.authorEmail)}, who is not in the Planner allowlist (${plannerIdentity.detail}). Add that email to .gitagent/foreman/PLANNER.allowlist.local, git config ${GIT_CONFIG_PLANNER_EMAILS}, or run ${CLI_NAME} planner set.`, { root, missionPath, msnId, latestAuthorEmail: latest.authorEmail });
    }

    // RULES §6.1 (ADR-0052 step 4): the stamp is the newest Planner-email [MSN] commit that modifies the mission file.
    // Later Planner-email commits that leave the mission alone (an executor sharing the identity) do not displace it.
    const stamp = yield* firstTouching(root, plannerRows, repoRelMission);
    if (!stamp) {
      return yield* gitProofRefusal("MISSION_FILE_NOT_MODIFIED_BY_PLANNER", `No [${msnId}] commit by a Planner allowlist email (${plannerIdentity.detail}) changes this mission file (${repoRelMission}); the newest is ${newestPlanner.hash}: ${newestPlanner.subject.trim()}. The stamp is the newest commit whose subject begins with [${msnId}], whose author is on the Planner allowlist and which modifies ${repoRelMission}. Add a Planner commit with that subject that includes ${repoRelMission}, or reuse a distinct MSN whose qualifying commits touch this file.`, { root, missionPath, msnId, repoRelMission, stampHash: newestPlanner.hash, stampSubject: newestPlanner.subject.trim() });
    }

    yield* enforcePlannerStampSignature(root, stamp, { root, missionPath, msnId, repoRelMission }, options);
    if (commitSubjectHasArchOverride(stamp.subject)) options?.warnings?.push(archOverrideAdvisoryMessage(msnId, stamp.hash));
    return msnId;
  });
}

/** Non-throwing git-proof check for onboarding/tutorial flows: any failure, refusal or not, is false. */
export function plannerMissionStamped(root: string, missionAbsolutePath: string, options?: PlannerMissionProofOptions): Effect.Effect<boolean, never, GitService | FsService> {
  return assertPlannerMissionProof(root, missionAbsolutePath, options).pipe(
    Effect.as(true),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: every failure is "not stamped", as the catch-all was
    Effect.catchCause(() => Effect.succeed(false)),
  );
}
