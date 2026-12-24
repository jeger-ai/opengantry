/**
 * The library API of the slim `@jeger-ai/opengantry-verify` package (ADR-0051): the contract engine, its result
 * projections and its signatures. The package bundles this entry; its declarations ship as `dist/index.d.ts`.
 */
export {
  verifyInput,
  decodeVerifyInput as decodeVerifyInputEffect,
  verifyFactoryCandidate as verifyFactoryCandidateEffect,
  type VerifyInput,
  runVerifyContract as runVerifyContractEffect,
  checkVerifyResult as checkVerifyResultEffect,
  writeVerifyBaseline as writeVerifyBaselineEffect,
  VERIFY_RESULT_SCHEMA,
  VERIFY_RESULT_SCHEMA_V2,
  VERIFY_BASELINE_SCHEMA,
  DEFAULT_VERIFY_CONTRACT,
  DEFAULT_VERIFY_BASELINE,
  type VerifyContractResult,
  type VerifyContractOptions,
  type VerifyBaselineReport,
  type VerifyRefusal,
  type VerifyEnv,
} from "#verify/run.js";
export type { VerifyInputRefusal } from "#verify/factory-verify.js";
// Every exported function that returns an Effect ends in `Effect` (MSN-0511): code written for 4.x, which would take the
// Effect for a result, stops at the import instead. A consumer runs one with
// `Effect.runPromise(op.pipe(Effect.provide(VerifyLive)))`, using this package's Effect (the runtime it bundles), never
// another copy of effect.
export { VerifyLive } from "#verify/live.js";
export { GitService, FsService, ProcService, type FsError } from "#git/services.js";
export {
  isRefusal,
  type Refusal,
  MissionRefusal,
  TraceRefusal,
  LawRefusal,
  GateRefusal,
  InputRefusal,
  PolicyRefusal,
  DependencyRefusal,
  ScopeRefusal,
  UpgradeRefusal,
} from "#core/refusal.js";
export { Effect, Exit, Layer, Cause } from "effect";
export {
  parseVerifyContract as parseVerifyContractEffect,
  type ContractRefusal,
  VERIFY_CONTRACT_SCHEMA,
  GATE_SCHEMA,
  type VerifyContract,
  type LoadedVerifyContract,
  type VerifyRule,
  type VerifyCheck,
  type VerifyImportRule,
  type VerifyLayer,
} from "#verify/contract.js";
export type { VerifyMode, VerifyCheckResult, CheckRun } from "#verify/checks.js";
export type { CriticalityLevel, CriticalityVerdict } from "#verify/criticality.js";
export type { VerifyTestsRule, TestFileCounts, TestMetric } from "#verify/test-integrity.js";
export { verifyResultSarif, verifyResultJUnit } from "#verify/export.js";
export { contentDigestAt as contentDigestAtEffect, VERIFY_DEPENDENCIES_SCHEMA, verifyDependenciesProblem, type VerifyDependencies } from "#verify/dependencies.js";
export { adaptPlan as adaptPlanEffect, type AdaptOptions, type AdaptRefusal, type PlanScope } from "#verify/plan-adapters.js";
export {
  signVerifyResultKeyless as signVerifyResultKeylessEffect,
  checkKeylessSignature as checkKeylessSignatureEffect,
  GITHUB_ACTIONS_ISSUER,
  SigstoreApi,
  SigstoreLive,
  type KeylessRefusal,
  type KeylessSignature,
  type SigstoreBundle,
  type KeylessCheck,
} from "#verify/keyless.js";
