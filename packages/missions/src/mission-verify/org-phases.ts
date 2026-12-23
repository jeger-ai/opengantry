// MSN-0451 (#400 S3.3a): the policy and dependency phases run the plane's Effects directly.
import { Effect } from "effect";
import { GXT_ERROR, type GxtErrorCode } from "#core/error-codes.js";
import { lawFileRelAt } from "#git/repo-text.js";
import {
  configFloorViolations,
  resolveOrgPolicy,
  type OrgPolicyResolveResult,
} from "#plane/policy-resolve.js";
import { checkMissionDependencies, type DependencyCheckResult } from "#plane/deps-resolve.js";
import { localConfigFloorEffect } from "../gxt-config.js";
import type { FsService, GitService } from "#git/services.js";
import type { CodedFailure } from "./failure.js";
import { type MissionVerifyRefusal } from "./io.js";
import { verifyFinding } from "./finding.js";
import type { PhaseContext } from "./phase-steps.js";

type PolicyPhaseOutcome = { kind: "ok" } | { kind: "fail"; failure: CodedFailure<"policy"> };

type DependenciesPhaseOutcome =
  | { kind: "ok" }
  | { kind: "fail"; failure: CodedFailure<"dependencies"> };

const policyFailure = (input: PhaseContext, code: GxtErrorCode, message: string) =>
  Effect.map(lawFileRelAt(input.root, "policy-pointer"), (offending_file): CodedFailure<"policy"> => ({
    ok: false,
    phase: "policy",
    message: code === GXT_ERROR.POLICY_FLOOR_VIOLATION ? `${code}: ${message}` : message,
    exitCode: 1,
    executorLogPath: input.executorLogPath,
    code,
    findings: [
      verifyFinding("policy", message, {
        offending_file,
        rule_id: code,
      }),
    ],
  }));

export function evaluatePolicyPhase(
  input: PhaseContext,
  resolve: (root: string) => Effect.Effect<OrgPolicyResolveResult, never, FsService> = resolveOrgPolicy,
): Effect.Effect<PolicyPhaseOutcome, MissionVerifyRefusal, FsService> {
  return Effect.gen(function* () {
    const resolved = yield* resolve(input.root);
    if (!resolved.ok) {
      return { kind: "fail", failure: yield* policyFailure(input, resolved.code, resolved.message) } as const;
    }
    if (!resolved.present || !resolved.bundle) return { kind: "ok" } as const;
    const bundle = resolved.bundle;
    const violations = configFloorViolations(bundle.config_floor ?? {}, yield* localConfigFloorEffect(input.root));
    if (violations.length > 0) {
      return {
        kind: "fail",
        failure: yield* policyFailure(input, GXT_ERROR.POLICY_FLOOR_VIOLATION, violations[0]!),
      } as const;
    }
    return { kind: "ok" } as const;
  });
}

export function evaluateDependenciesPhase(input: PhaseContext): Effect.Effect<DependenciesPhaseOutcome, MissionVerifyRefusal, GitService> {
  return Effect.map(checkMissionDependencies(input.root, input.mission), (results) => dependenciesOutcome(input, results));
}

function dependenciesOutcome(input: PhaseContext, results: DependencyCheckResult[]): DependenciesPhaseOutcome {
  const failed = results.find(
    (r): r is Extract<DependencyCheckResult, { code: Exclude<DependencyCheckResult["code"], "ok"> }> =>
      r.code !== "ok",
  );
  if (!failed) return { kind: "ok" };
  return {
    kind: "fail",
    failure: {
      ok: false,
      phase: "dependencies",
      message: `${failed.code}: ${failed.message}`,
      exitCode: 1,
      executorLogPath: input.executorLogPath,
      code: failed.code,
      findings: [
        verifyFinding("dependencies", failed.message, {
          offending_file: input.mission.rawPath,
          rule_id: failed.code,
        }),
      ],
    },
  };
}
