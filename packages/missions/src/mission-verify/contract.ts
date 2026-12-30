// MSN-0451 (#400 S3.3a): the contract phase on Effect; git is read through GitService.
import { Effect } from "effect";
import YAML from "yaml";
import { canonicalJson } from "#core/canonical-json.js";
import type { ParsedMission } from "#core/mission-types.js";
import { discoverChangedMissions, integrationDefault, ownRange } from "../mission-changed.js";
import { parseMissionBody } from "../mission/parser.js";
import { contractSha256, normalizeContract } from "../contract/contract-hash.js";
import { contractViolationCode, formatContractViolation, scanContractImports } from "../contract/contract-scan.js";
import type { ContractImportViolation, EffectiveScope, MissionContract } from "#core/contract-types.js";
import { resolveEffectiveScopeForMission } from "../contract/effective-scope.js";
import { GXT_ERROR, type GxtErrorCode } from "#core/error-codes.js";
import { judgePath } from "#core/path-law.js";
import type { FsService, GitService } from "#git/services.js";
import { SHALLOW_HISTORY_HINT } from "../perimeter.js";
import type { CodedFailure } from "./failure.js";
import { verifyFinding, type VerifyFinding } from "./finding.js";
import { readMissionAtCommit, resolvePlannerStampHash } from "./interrogation.js";
import { gitRun, revParse } from "../git-io.js";
import { type MissionVerifyRefusal } from "./io.js";
import type { PhaseContext } from "./phase-steps.js";
import { missionRunRecord, missionOwnPaths } from "./run-record.js";

type ContractPhaseOutcome = { kind: "ok"; skipped: boolean; warnings?: string[] } | { kind: "fail"; failure: CodedFailure<"contract"> };

interface ContractPhaseInput extends PhaseContext {
  proofMsnId: string;
  missionRel: string;
}

/** Contract digest as sealed in a mission blob: null = no contract, undefined = unparseable. */
export function stampedContractDigest(body: string): string | null | undefined {
  try {
    const doc = YAML.parse(body) as { contract?: unknown; contract_sha256?: unknown };
    if (doc.contract === undefined || doc.contract === null) return null;
    if (typeof doc.contract !== "object") return undefined;
    return contractSha256(normalizeContract(doc.contract as MissionContract));
  } catch {
    return undefined;
  }
}

function contractFailure(input: ContractPhaseInput, code: GxtErrorCode, message: string, findings: VerifyFinding[] = []): ContractPhaseOutcome {
  return {
    kind: "fail",
    failure: {
      ok: false,
      phase: "contract",
      message: `${code}: ${message}`,
      exitCode: 1,
      executorLogPath: input.executorLogPath,
      code,
      findings:
        findings.length > 0
          ? findings
          : [verifyFinding("contract", message, { offending_file: input.missionRel, rule_id: code })],
    },
  };
}

/** What the Planner decided, apart from the contract: anything else in the file (trace rows, comments) may change. */
const plannerLaw = (m: ParsedMission) => canonicalJson([m.skillKey, m.gate, m.interrogation, m.interrogationSha256, m.declaredPaths, m.dependsOn, m.virtualCapture]);

/** Compare the working-tree mission law and contract digest with those at the Planner stamp. */
function checkSeal(input: ContractPhaseInput, stampHash: string): Effect.Effect<ContractPhaseOutcome | null, MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
    const body = yield* readMissionAtCommit(input.root, stampHash, input.missionRel);
    const outcome = sealOutcome(input, stampHash, body);
    if (outcome !== null || body === null) return outcome;
    const stamped = yield* parseMissionBody(input.root, input.mission.rawPath, body);
    if (stamped.traceRows.length === 0 && input.mission.traceRows.length > 0) return contractFailure(input, GXT_ERROR.CONTRACT_TAMPERED, `trace rows added after Planner stamp ${stampHash}: a mission approved without them is judged by its run record (gantry verify --record)`);
    if (plannerLaw(stamped) === plannerLaw(input.mission)) return null;
    return contractFailure(input, GXT_ERROR.CONTRACT_TAMPERED, `skill, gate, interrogation, declared paths or dependencies changed after Planner stamp ${stampHash}`);
  });
}

function sealOutcome(input: ContractPhaseInput, stampHash: string, body: string | null): ContractPhaseOutcome | null {
  if (body === null) {
    return contractFailure(input, GXT_ERROR.CONTRACT_TAMPERED, `cannot read the mission at Planner stamp ${stampHash}: it was withdrawn there, or ${SHALLOW_HISTORY_HINT}`);
  }
  const stamped = stampedContractDigest(body);
  const current = input.mission.contractSha256;
  if (stamped === undefined) {
    return contractFailure(input, GXT_ERROR.CONTRACT_TAMPERED, "cannot parse contract block from Planner stamp blob");
  }
  if (stamped === null && current === null) return null;
  if (stamped === null) {
    return contractFailure(input, GXT_ERROR.CONTRACT_TAMPERED, "contract block added after Planner stamp");
  }
  if (current === null || input.mission.contract === null) {
    return contractFailure(input, GXT_ERROR.CONTRACT_TAMPERED, "contract block removed after Planner stamp");
  }
  if (stamped !== current) {
    return contractFailure(input, GXT_ERROR.CONTRACT_TAMPERED, `contract changed after Planner stamp ${stampHash}`);
  }
  return null;
}

/** Paths changed from the Planner stamp to the head the evidence binds to (the run record's; HEAD for trace rows and `--record`). */
function changedSinceStamp(input: ContractPhaseInput, stampHash: string): Effect.Effect<string[] | null, never, GitService | FsService> {
  return Effect.gen(function* () {
    const recorded = input.mission.traceRows.length > 0 || input.options.record === true ? undefined : (yield* missionRunRecord(input.root, input.proofMsnId))?.head;
    const head = yield* revParse(input.root, typeof recorded === "string" ? recorded : "HEAD");
    const diff = head ? yield* gitRun(input.root, ["diff", "--name-only", "-z", "--no-renames", `${stampHash}..${head}`]) : null;
    return diff?.ok ? diff.stdout.split("\0").filter((l) => l.length > 0) : null;
  });
}

/** The mission's commits under its law (RULES §4): a forbidden zone fails; outside the roots warns, except under `.gitagent/`. */
function judgeChangedPaths(input: ContractPhaseInput, scope: EffectiveScope, stampHash: string): Effect.Effect<ContractPhaseOutcome, MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
    const changed = yield* changedSinceStamp(input, stampHash);
    const { baseRef } = input.options;
    const known = yield* integrationDefault(input.root, baseRef ?? stampHash);
    const upstream = [baseRef, known].filter((r) => typeof r === "string");
    const names = (args: string[]) => Effect.map(gitRun(input.root, args), (r) => (r.ok ? new Set(r.stdout.split("\0").filter(Boolean)) : null));
    const touched = (from: string, without: string[]) => names(["log", "--format=", "--name-only", "-z", "--no-renames", "--cc", "--no-show-signature", ...ownRange(from, "HEAD", null), ...without.map((r) => `^${r}`)]);
    const since = yield* touched(stampHash, upstream);
    const ahead = yield* Effect.forEach(upstream, (r) => names(["diff", "--name-only", "-z", "--no-renames", `${r}...HEAD`]));
    if (!changed || !since || ahead.includes(null)) return judged(input, scope, stampHash, baseRef ? null : changed);
    // What a sync brought and left as it is upstream is not this mission's; a merge that undoes upstream's change is. With
    // several merge bases git compares with one of them only, so everything is judged; also when git cannot say (not exit 1).
    const several = (yield* Effect.forEach(upstream, (r) => gitRun(input.root, ["merge-base", "--all", r, "HEAD"]))).some((r) => (!r.ok && r.status !== 1) || r.stdout.trim().includes("\n"));
    const mine = changed.filter((p) => several || since.has(p) || ahead.every((d) => d!.has(p)));
    if (!baseRef) return judged(input, scope, stampHash, mine);
    // CI knows the range: a forbidden zone it changed before the stamp or after the record fails too. A release range
    // that passes was judged merge by merge.
    const own = known === null ? ahead[0]! : yield* touched(baseRef, [known]);
    const found = yield* discoverChangedMissions(input.root, { baseRef });
    if (found.kind === "ok" && found.release) return judged(input, scope, stampHash, mine);
    return judged(input, scope, stampHash, own && [...new Set([...mine, ...[...ahead[0]!].filter((p) => own.has(p))])]);
  });
}

function judged(input: ContractPhaseInput, scope: EffectiveScope, stampHash: string, changed: string[] | null): ContractPhaseOutcome {
  if (!changed) return contractFailure(input, GXT_ERROR.FORBIDDEN_ZONE, `cannot list the paths changed since Planner stamp ${stampHash}. If a rebase or an amend replaced the commit the run record names, record again (gantry verify --record). Otherwise: ${SHALLOW_HISTORY_HINT}`);
  const transport = new Set([...missionOwnPaths(input.missionRel, input.proofMsnId), "EXECUTOR_LOG.md"]);
  const findings: VerifyFinding[] = [];
  const warnings: string[] = [];
  for (const p of changed.filter((l) => !transport.has(l))) {
    const judged = judgePath(scope.law, p);
    if (judged?.rule === "forbidden_zone") {
      const hint = `${p} is in forbidden zone ${judged.pattern ?? ""} (${judged.source}); take the change out of the branch, or have the Planner legislate it under a skill that may change it`;
      findings.push(verifyFinding("contract", hint, { offending_file: p, rule_id: GXT_ERROR.FORBIDDEN_ZONE }));
    } else if (judged?.rule === "outside_roots" && scope.tmvcRoots.length > 0 && !p.startsWith(".gitagent/")) {
      warnings.push(`path outside the mission's TMVC roots changed since the Planner stamp: ${p}`);
    }
  }
  const message = `${String(findings.length)} path(s) changed since the Planner stamp touch a forbidden zone; first: ${findings[0]?.resolution_hint ?? ""}`;
  return findings.length > 0 ? contractFailure(input, GXT_ERROR.FORBIDDEN_ZONE, message, findings) : { kind: "ok", skipped: false, ...(warnings.length > 0 ? { warnings } : {}) };
}

function violationFindings(violations: readonly ContractImportViolation[]): VerifyFinding[] {
  return violations.map((v) =>
    verifyFinding("contract", v.detail, {
      offending_file: v.file,
      line: v.line,
      start_column: v.column,
      rule_id: contractViolationCode(v.kind),
    }),
  );
}

function scanCage(input: ContractPhaseInput, scope: EffectiveScope): Effect.Effect<ContractPhaseOutcome | null, MissionVerifyRefusal, FsService | GitService> {
  return Effect.map(scanContractImports(input.root, scope), (violations) => cageOutcome(input, violations));
}

function cageOutcome(input: ContractPhaseInput, violations: readonly ContractImportViolation[]): ContractPhaseOutcome | null {
  if (violations.length === 0) return null;
  const first = violations[0]!;
  return contractFailure(
    input,
    contractViolationCode(first.kind),
    `${String(violations.length)} import site(s) violate the mission contract; first: ${formatContractViolation(first)}`,
    violationFindings(violations),
  );
}

/**
 * Verify `contract` phase (after git_proof): the contract block must match the Planner stamp blob, the effective scope
 * must be a tighten-only narrowing, the paths changed since the stamp must stay out of the forbidden zones, and every
 * import site under the cage must respect allowed/banned/dynamic/scope rules. Without a contract, the skill's scope.
 */
export function evaluateContractPhase(input: ContractPhaseInput): Effect.Effect<ContractPhaseOutcome, MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
    const stampHash = yield* resolvePlannerStampHash(input.root, input.proofMsnId, input.options.scanDepth, input.missionRel);
    const { baseRef } = input.options;
    // A squash or rebase merge leaves the stamp commit off the base, but the base's history once held the file it approved.
    const reused = stampHash && baseRef ? (yield* gitRun(input.root, ["log", "-1", "--format=%H", "--full-history", `--find-object=${stampHash}:${input.missionRel}`, baseRef, "--", input.missionRel])).stdout.trim() !== "" : false;
    const older = stampHash && baseRef && !reused ? yield* gitRun(input.root, ["merge-base", "--is-ancestor", stampHash, baseRef]) : null;
    if (older && !older.ok && older.status !== 1) return contractFailure(input, GXT_ERROR.MISSION_UNSTAMPED, `git cannot tell whether the Planner stamp ${stampHash} is older than this pull request. ${SHALLOW_HISTORY_HINT}`);
    if (reused || older?.ok) {
      return contractFailure(input, GXT_ERROR.MISSION_UNSTAMPED, `the Planner stamp ${stampHash} is older than this pull request; an approval covers one pull request, so have the Planner change the mission file (a comment line is enough) and commit it again`);
    }
    const sealFailure = stampHash ? yield* checkSeal(input, stampHash) : null;
    if (sealFailure) return sealFailure;

    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: any scope refusal is the contract phase's finding, as in 4.x
    const scoped = yield* Effect.result(resolveEffectiveScopeForMission(input.root, input.manifest, input.mission));
    if (scoped._tag === "Failure") {
      const e = scoped.failure;
      const code = e.gxtCode.startsWith("GXT_CONTRACT_") ? e.gxtCode : GXT_ERROR.CONTRACT_SCOPE_ESCAPE;
      return contractFailure(input, code, e.message.replace(`${code}: `, ""));
    }
    const scope = scoped.success;
    const changed = stampHash ? yield* judgeChangedPaths(input, scope, stampHash) : { kind: "ok" as const, skipped: false };
    if (changed.kind === "fail") return changed;
    const ok = { ...changed, skipped: input.mission.contract === null };
    return ok.skipped ? ok : ((yield* scanCage(input, scope)) ?? ok);
  });
}
