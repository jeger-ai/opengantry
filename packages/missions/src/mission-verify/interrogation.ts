import { normalizeRepoRelativePath } from "#core/posix-path.js";
import YAML from "yaml";
import { GXT_ERROR } from "#core/error-codes.js";
import type { GxtErrorCode } from "#core/error-codes.js";
import { Effect } from "effect";
import type { FsService, GitService } from "#git/services.js";
import { listCommitChangedPaths, findPlannerStamp } from "../git/git-proof.js";
import { listMsnSubjectCommitsEffect, resolveMsnScanDepth } from "#git/msn-commits.js";
import { resolvePlannerEmails } from "../planner-identity.js";
import { isStubOperatorAnswer } from "../interrogate/answers.js";
import { interrogationSha256 } from "#core/interrogation.js";
import { isLegislativeStub } from "../mission/formatter.js";
import { missionRunRecord } from "./run-record.js";
import type { Manifest } from "#core/manifest.js";
import type { ParsedMission } from "#core/mission-types.js";
import { pathRiskTier } from "../tmvc-path.js";
import type { VerifyEvaluation } from "./options.js";
import { SHALLOW_HISTORY_HINT } from "../perimeter.js";
import type { CodedFailure } from "./failure.js";
import { gitRun, revParse } from "../git-io.js";
import { type MissionVerifyRefusal } from "./io.js";

type InterrogationFailure = CodedFailure<"interrogation">;

interface InterrogationPhaseOutcome {
  failure: InterrogationFailure | null;
  warnings: string[];
}

function interrogationFailure(
  executorLogPath: string,
  code: GxtErrorCode,
  message: string,
  warnings: string[] = [],
): InterrogationFailure {
  return {
    ok: false,
    phase: "interrogation",
    message,
    exitCode: 1,
    executorLogPath,
    code,
    ...(warnings.length > 0 ? { warnings } : {}),
  };
}

export function readMissionAtCommit(root: string, commit: string, missionRel: string): Effect.Effect<string | null, never, GitService> {
  return Effect.gen(function* () {
    if (!(yield* revParse(root, commit))) return null;
    const r = yield* gitRun(root, ["show", `${commit}:${missionRel}`]);
    return r.ok ? r.stdout : null;
  });
}

function stampedInterrogationDigest(body: string): string | null | undefined {
  try {
    const doc = YAML.parse(body) as { interrogation_sha256?: unknown };
    if (doc.interrogation_sha256 === undefined || doc.interrogation_sha256 === null) {
      return null;
    }
    if (typeof doc.interrogation_sha256 === "string") {
      return doc.interrogation_sha256;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function compareStampedDigest(
  stamped: string | null | undefined,
  current: string | null,
): InterrogationFailure | null {
  if (stamped === undefined) {
    return interrogationFailure(
      "",
      GXT_ERROR.INTERROGATION_MISMATCH,
      "cannot parse interrogation_sha256 from Planner stamp blob",
    );
  }
  if (stamped === null && current === null) return null;
  if (stamped === null && current !== null) {
    return interrogationFailure(
      "",
      GXT_ERROR.INTERROGATION_MISMATCH,
      "interrogation block added after Planner stamp",
    );
  }
  if (stamped !== null && current === null) {
    return interrogationFailure(
      "",
      GXT_ERROR.INTERROGATION_MISMATCH,
      "interrogation block removed after Planner stamp",
    );
  }
  if (stamped !== current) {
    return interrogationFailure(
      "",
      GXT_ERROR.INTERROGATION_MISMATCH,
      "interrogation_sha256 changed after Planner stamp",
    );
  }
  return null;
}

/**
 * The Planner stamp hash (RULES §6.1): the newest Planner-email [MSN] commit that modifies the mission file. Without a
 * mission path the newest Planner-email [MSN] commit is taken, which is the pre-ADR-0052 reading.
 */
export function resolvePlannerStampHash(
  root: string,
  proofMsnId: string,
  scanDepth?: number,
  missionRel?: string,
): Effect.Effect<string | null, MissionVerifyRefusal, GitService | FsService> {
  if (missionRel) return Effect.map(findPlannerStamp(root, proofMsnId, missionRel, scanDepth), (stamp) => stamp?.hash ?? null);
  return Effect.gen(function* () {
    const plannerEmails = (yield* resolvePlannerEmails(root)).emails;
    if (plannerEmails.length === 0) return null;
    const stampRows = yield* listMsnSubjectCommitsEffect(root, proofMsnId, resolveMsnScanDepth(scanDepth));
    const stamp = stampRows.find((r) => plannerEmails.includes(r.authorEmail.trim().toLowerCase()));
    return stamp?.hash ?? null;
  });
}

interface PathDriftInput {
  root: string;
  manifest: Manifest;
  mission: ParsedMission;
  missionRel: string;
  msnId: string;
  scanDepth?: number;
}

function evaluatePathDrift(input: PathDriftInput): Effect.Effect<{ failures: string[]; warnings: string[] }, MissionVerifyRefusal, GitService | FsService> {
  const { root, manifest, mission, missionRel, msnId, scanDepth } = input;
  return Effect.gen(function* () {
    const stampHash = yield* resolvePlannerStampHash(root, msnId, scanDepth, missionRel);
    // Shallow clones may yield no MSN commits; drift passes vacuously (GXT_PERIMETER_SHALLOW_HISTORY posture).
    const changed = yield* changedByMsnCommits(root, msnId, normalizeRepoRelativePath(missionRel), stampHash, scanDepth);
    return driftOf(manifest, mission, changed);
  });
}

/** Paths the mission's [MSN] commits changed, without the stamp's own edit of the mission file. */
function changedByMsnCommits(root: string, msnId: string, normMissionRel: string, stampHash: string | null, scanDepth?: number): Effect.Effect<Set<string>, MissionVerifyRefusal, GitService> {
  return Effect.gen(function* () {
    const changed = new Set<string>();
    for (const row of yield* listMsnSubjectCommitsEffect(root, msnId, resolveMsnScanDepth(scanDepth))) {
      for (const p of yield* listCommitChangedPaths(root, row.hash)) {
        const norm = normalizeRepoRelativePath(p);
        // With a stamp, only its own edit of the mission file is skipped; without one, every edit of it is.
        if (norm === normMissionRel && (!stampHash || row.hash === stampHash)) continue;
        changed.add(norm);
      }
    }
    return changed;
  });
}

function driftOf(manifest: Manifest, mission: ParsedMission, changed: Set<string>): { failures: string[]; warnings: string[] } {
  const failures: string[] = [];
  const warnings: string[] = [];
  const declared = new Set(mission.declaredPaths.map((p) => normalizeRepoRelativePath(p)));

  for (const p of changed) {
    if (declared.has(p)) continue;
    const tier = pathRiskTier(manifest, p);
    if (tier === "Tier-3") {
      failures.push(`${GXT_ERROR.INTERROGATION_PATH_DRIFT}: undeclared Tier-3 path touched: ${p}`);
    } else if (tier === "Tier-2") {
      warnings.push(`undeclared Tier-2 path touched: ${p}`);
    }
  }
  return { failures, warnings };
}

interface StampDigestInput {
  root: string;
  proofMsnId: string;
  missionRel: string;
  mission: ParsedMission;
  options: VerifyEvaluation;
  executorLogPath: string;
  warnings: string[];
}

function validateStampedInterrogationDigest(
  input: StampDigestInput,
): Effect.Effect<InterrogationPhaseOutcome | null, MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
    const { root, proofMsnId, missionRel, mission, options, executorLogPath, warnings } = input;
    if (isLegislativeStub(mission) && !(yield* missionRunRecord(root, proofMsnId))) return null;
    const stampHash = yield* resolvePlannerStampHash(root, proofMsnId, options.scanDepth, missionRel);
    if (!stampHash) return null;
    const body = yield* readMissionAtCommit(root, stampHash, missionRel);
    if (body === null) {
      return {
        failure: interrogationFailure(
          executorLogPath,
          GXT_ERROR.INTERROGATION_SHALLOW_HISTORY,
          `${GXT_ERROR.INTERROGATION_SHALLOW_HISTORY}: cannot read mission at Planner stamp ${stampHash} — ${SHALLOW_HISTORY_HINT}`,
        ),
        warnings,
      };
    }
    const stampedDigest = stampedInterrogationDigest(body);
    const digestFailure = compareStampedDigest(stampedDigest, mission.interrogationSha256);
    if (digestFailure) {
      return {
        failure: { ...digestFailure, executorLogPath },
        warnings,
      };
    }
    return null;
  });
}

function validateInterrogationRows(
  rows: ParsedMission["interrogation"],
  mission: ParsedMission,
  executorLogPath: string,
  warnings: string[],
): InterrogationPhaseOutcome | null {
  for (const row of rows) {
    if (isStubOperatorAnswer(row.operator_answer)) {
      return {
        failure: interrogationFailure(
          executorLogPath,
          GXT_ERROR.INTERROGATION_STUB,
          `interrogation stub answer on finding ${row.finding_id}`,
        ),
        warnings,
      };
    }
  }

  if (!mission.interrogationSha256) {
    return {
      failure: interrogationFailure(
        executorLogPath,
        GXT_ERROR.INTERROGATION_MISMATCH,
        "mission has interrogation rows but missing interrogation_sha256",
      ),
      warnings,
    };
  }

  const expected = interrogationSha256(rows);
  if (expected !== mission.interrogationSha256) {
    return {
      failure: interrogationFailure(
        executorLogPath,
        GXT_ERROR.INTERROGATION_MISMATCH,
        "interrogation_sha256 does not match interrogation block",
      ),
      warnings,
    };
  }

  return null;
}

interface InterrogationPhaseInput {
  root: string;
  manifest: Manifest;
  mission: ParsedMission;
  missionRel: string;
  options: VerifyEvaluation;
  proofMsnId: string;
  executorLogPath: string;
}

export function evaluateInterrogationPhase(input: InterrogationPhaseInput): Effect.Effect<InterrogationPhaseOutcome, MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
    const { root, manifest, mission, missionRel, options, proofMsnId, executorLogPath } = input;
    const warnings: string[] = [];
    const rows = mission.interrogation;

    if (options.requireInterrogation === true && rows.length === 0) {
      return {
        failure: interrogationFailure(
          executorLogPath,
          GXT_ERROR.INTERROGATION_REQUIRED,
          "mission missing required interrogation block",
        ),
        warnings,
      };
    }

    if (rows.length === 0) {
      return { failure: null, warnings };
    }

    const rowFailure = validateInterrogationRows(rows, mission, executorLogPath, warnings);
    if (rowFailure) return rowFailure;

    const stampOutcome = yield* validateStampedInterrogationDigest({
      root,
      proofMsnId,
      missionRel,
      mission,
      options,
      executorLogPath,
      warnings,
  });
  if (stampOutcome) return stampOutcome;

  const drift = yield* evaluatePathDrift({
    root,
    manifest,
    mission,
    missionRel,
    msnId: proofMsnId,
    scanDepth: options.scanDepth,
  });
  warnings.push(...drift.warnings);
  if (drift.failures.length > 0) {
    return {
      failure: interrogationFailure(
        executorLogPath,
        GXT_ERROR.INTERROGATION_PATH_DRIFT,
        drift.failures[0]!,
        warnings,
      ),
      warnings,
    };
  }

  return { failure: null, warnings };
  });
}
