// MSN-0414 (#400 S1.3, ADR-0064): refusals as Effect errors. A refusal is an expected "no" that carries the fields
// GantryUserError has today (gxtCode, message, hint?, exitCode). Each GXT_* code belongs to exactly one family; the
// family is the `_tag`. Consumers switch on `_tag` or `gxtCode`. Defects are bugs, never refusals.
import { Data } from "effect";
import { GXT_ERROR, type GxtErrorCode } from "./error-codes.js";
import { EXIT_CODE } from "./exit-codes.js";
import { GantryUserError } from "./user-error.js";

const E = GXT_ERROR;

/** The family of every GXT_* code. `satisfies` makes a new code without a family a compile error (A1.6). */
export const REFUSAL_FAMILY = {
  [E.MISSION_UNSTAMPED]: "MissionRefusal",
  [E.MISSION_SCHEMA_INVALID]: "MissionRefusal",
  [E.PLANNER_STAMP_UNSIGNED]: "MissionRefusal",
  [E.INTERROGATION_STUB]: "MissionRefusal",
  [E.INTERROGATION_MISMATCH]: "MissionRefusal",
  [E.INTERROGATION_PATH_DRIFT]: "MissionRefusal",
  [E.INTERROGATION_REQUIRED]: "MissionRefusal",
  [E.INTERROGATION_SHALLOW_HISTORY]: "MissionRefusal",
  [E.FINDINGS_RECURRED]: "MissionRefusal",
  [E.TRACE_MISSING]: "TraceRefusal",
  [E.TRACE_AMBIGUOUS]: "TraceRefusal",
  [E.TRACE_PENDING]: "TraceRefusal",
  [E.TRACE_STALE]: "TraceRefusal",
  [E.RUN_RECORD_MISSING]: "TraceRefusal",
  [E.RUN_RECORD_STALE]: "TraceRefusal",
  [E.RUN_RECORD_MISMATCH]: "TraceRefusal",
  [E.IMPORT_LAYER_VIOLATION]: "LawRefusal",
  [E.ARCH_BOUNDARY_VIOLATION]: "LawRefusal",
  [E.PERIMETER_VIOLATION]: "LawRefusal",
  [E.PERIMETER_SHALLOW_HISTORY]: "LawRefusal",
  [E.DEFENSIVE_GUARD_FAILED]: "LawRefusal",
  [E.LAW_FILE_AMBIGUOUS]: "LawRefusal",
  [E.FORBIDDEN_ZONE]: "LawRefusal",
  [E.MCP_WRITE_DENIED]: "LawRefusal",
  [E.GATE_FAILED]: "GateRefusal",
  [E.GATE_ADAPTER_MISCONFIG]: "GateRefusal",
  [E.RUNTIME_EXEC_FAILED]: "GateRefusal",
  [E.VERIFY_FAILED]: "GateRefusal",
  [E.PARSE_ERROR]: "InputRefusal",
  [E.INVALID_ARGUMENT]: "InputRefusal",
  [E.POLICY_UNPINNED]: "PolicyRefusal",
  [E.POLICY_DRIFT]: "PolicyRefusal",
  [E.POLICY_SIGNATURE_INVALID]: "PolicyRefusal",
  [E.POLICY_FLOOR_VIOLATION]: "PolicyRefusal",
  [E.LEDGER_CAS_EXHAUSTED]: "PolicyRefusal",
  [E.LEDGER_CHAIN_BROKEN]: "PolicyRefusal",
  [E.LEDGER_UNSIGNED]: "PolicyRefusal",
  [E.DEPENDENCY_UNFETCHED]: "DependencyRefusal",
  [E.DEPENDENCY_UNSATISFIED]: "DependencyRefusal",
  [E.DEPENDENCY_UNSIGNED]: "DependencyRefusal",
  [E.DEPENDENCY_STALE]: "DependencyRefusal",
  [E.CONTRACT_TAMPERED]: "ScopeRefusal",
  [E.CONTRACT_SCOPE_ESCAPE]: "ScopeRefusal",
  [E.CONTRACT_IMPORT_BANNED]: "ScopeRefusal",
  [E.CONTRACT_IMPORT_UNLISTED]: "ScopeRefusal",
  [E.CONTRACT_IMPORT_DYNAMIC]: "ScopeRefusal",
  [E.UPGRADE_MISSION_REQUIRED]: "UpgradeRefusal",
  [E.UPGRADE_INVALID_MISSION]: "UpgradeRefusal",
  [E.UPGRADE_STAGING_MISSING]: "UpgradeRefusal",
  [E.UPGRADE_STAGING_DRIFT]: "UpgradeRefusal",
  [E.UPGRADE_HASH_MISMATCH]: "UpgradeRefusal",
  [E.UPGRADE_EMPTY_MANIFEST]: "UpgradeRefusal",
  [E.ADMISSION_BROKER_CONFIG_INVALID]: "InputRefusal",
  [E.ADMISSION_BROKER_UNSUPPORTED]: "InputRefusal",
  [E.ADMISSION_BROKER_LOCKED]: "GateRefusal",
  [E.ADMISSION_BROKER_NOT_RUNNING]: "GateRefusal",
  [E.ADMISSION_JOURNAL_INVALID]: "TraceRefusal",
  [E.ADMISSION_JOURNAL_BROKEN]: "TraceRefusal",
  [E.ADMISSION_JOURNAL_CHANGED]: "TraceRefusal",
  [E.ADMISSION_JOURNAL_IO]: "GateRefusal",
  [E.ADMISSION_JOURNAL_LOCKED]: "GateRefusal",
  [E.ADMISSION_JOURNAL_FULL]: "GateRefusal",
  [E.ADMISSION_JOURNAL_DENIAL_FULL]: "GateRefusal",
  [E.ADMISSION_HOST_KEY_FILE]: "GateRefusal",
  [E.ADMISSION_HOST_EXCHANGE]: "GateRefusal",
  [E.ADMISSION_HOST_SCOPE]: "GateRefusal",
  [E.ADMISSION_HOST_NOT_IMPLEMENTED]: "GateRefusal",
  [E.ADMISSION_CANDIDATE_REPO]: "GateRefusal",
  [E.VERIFY_GIT_FAILED]: "InputRefusal",
  [E.VERIFY_NOT_GIT]: "InputRefusal",
  [E.VERIFY_NO_HEAD]: "InputRefusal",
  [E.VERIFY_BASE_REQUIRED]: "InputRefusal",
  [E.VERIFY_BASE_MISSING]: "InputRefusal",
  [E.VERIFY_BASE_INVALID]: "InputRefusal",
  [E.VERIFY_BASELINE_INVALID]: "InputRefusal",
  [E.VERIFY_BASELINE_STALE]: "InputRefusal",
  [E.VERIFY_BASELINE_DIRTY]: "InputRefusal",
  [E.VERIFY_BASELINE_NOT_AT_BASE]: "InputRefusal",
  [E.VERIFY_RESULT_UNREADABLE]: "InputRefusal",
  [E.VERIFY_SIGN_NO_KEY]: "InputRefusal",
  [E.VERIFY_CONTRACT_INVALID]: "InputRefusal",
  [E.VERIFY_CONTRACT_NOT_AT_BASE]: "InputRefusal",
  [E.VERIFY_SIGN_NO_IDENTITY]: "InputRefusal",
  [E.VERIFY_SIGN_FAILED]: "InputRefusal",
  [E.VERIFY_INPUT_INVALID]: "InputRefusal",
  [E.ADAPT_PLAN_INVALID]: "InputRefusal",
  [E.ARCH_SPEC_INVALID]: "LawRefusal",
  [E.ARCH_POINTER_INVALID]: "LawRefusal",
  [E.ARCH_CREDENTIAL_INVALID]: "InputRefusal",
  [E.TEMPLATES_MISSING]: "InputRefusal",
  [E.MANIFEST_MISSING]: "LawRefusal",
  [E.MSN_BAND_FULL]: "MissionRefusal",
  [E.BREAK_GLASS_REFUSED]: "PolicyRefusal",
} as const satisfies Record<GxtErrorCode, string>;

type Family = typeof REFUSAL_FAMILY;
export type RefusalTag = Family[GxtErrorCode];
/** The GXT_* codes of one family. */
export type CodesOf<T extends RefusalTag> = { [C in GxtErrorCode]: Family[C] extends T ? C : never }[GxtErrorCode];

/** The fields every refusal carries; `exitCode` is an EXIT_CODE value or a passed-through child exit code. */
export interface RefusalFields<C extends GxtErrorCode = GxtErrorCode> {
  readonly gxtCode: C;
  readonly message: string;
  readonly hint?: string;
  readonly exitCode: number;
}

export class MissionRefusal extends Data.TaggedError("MissionRefusal")<RefusalFields<CodesOf<"MissionRefusal">>> {}
export class TraceRefusal extends Data.TaggedError("TraceRefusal")<RefusalFields<CodesOf<"TraceRefusal">>> {}
export class LawRefusal extends Data.TaggedError("LawRefusal")<RefusalFields<CodesOf<"LawRefusal">>> {}
export class GateRefusal extends Data.TaggedError("GateRefusal")<RefusalFields<CodesOf<"GateRefusal">>> {}
export class InputRefusal extends Data.TaggedError("InputRefusal")<RefusalFields<CodesOf<"InputRefusal">>> {}
export class PolicyRefusal extends Data.TaggedError("PolicyRefusal")<RefusalFields<CodesOf<"PolicyRefusal">>> {}
export class DependencyRefusal extends Data.TaggedError("DependencyRefusal")<RefusalFields<CodesOf<"DependencyRefusal">>> {}
export class ScopeRefusal extends Data.TaggedError("ScopeRefusal")<RefusalFields<CodesOf<"ScopeRefusal">>> {}
export class UpgradeRefusal extends Data.TaggedError("UpgradeRefusal")<RefusalFields<CodesOf<"UpgradeRefusal">>> {}

const CLASSES = {
  MissionRefusal,
  TraceRefusal,
  LawRefusal,
  GateRefusal,
  InputRefusal,
  PolicyRefusal,
  DependencyRefusal,
  ScopeRefusal,
  UpgradeRefusal,
} as const satisfies Record<RefusalTag, unknown>;

type Classes = typeof CLASSES;
export type Refusal = InstanceType<Classes[RefusalTag]>;
/** The refusal class a code belongs to. */
export type RefusalOf<C extends GxtErrorCode> = InstanceType<Classes[Family[C]]>;

/** Build the refusal for `code`; `exitCode` defaults to EXIT_CODE.FAILURE, as GantryUserError's does. */
export function refusal<C extends GxtErrorCode>(code: C, message: string, opts: { hint?: string; exitCode?: number } = {}): RefusalOf<C> {
  const Class = CLASSES[REFUSAL_FAMILY[code]] as unknown as new (fields: RefusalFields) => RefusalOf<C>;
  const fields: RefusalFields = { gxtCode: code, message, exitCode: opts.exitCode ?? EXIT_CODE.FAILURE };
  return new Class(opts.hint === undefined ? fields : { ...fields, hint: opts.hint });
}

/** True when `code` is a GXT_ERROR code, and so has a refusal family. */
export function hasRefusalFamily(code: string): code is GxtErrorCode {
  return Object.hasOwn(REFUSAL_FAMILY, code);
}

/**
 * The refusal with the same GXT code, message, hint and exit code as a thrown GantryUserError (for porting slices).
 * Some thrown codes are not in GXT_ERROR yet (GXT_VERIFY_*, GXT_CAGE_*, GXT_ADMISSION_*, …); the slice that ports
 * their thrower adds them to GXT_ERROR and REFUSAL_FAMILY (ADR-0064). Until then this throws, naming the code.
 */
export function fromGantryUserError(e: GantryUserError): Refusal {
  const code = e.gxtCode;
  if (!hasRefusalFamily(code)) {
    throw new Error(`${code} has no refusal family: add it to GXT_ERROR and REFUSAL_FAMILY in the slice that ports its thrower (ADR-0064)`);
  }
  return refusal(code, e.message, { hint: e.hint, exitCode: e.exitCode });
}

const CLASS_LIST: ReadonlyArray<Classes[RefusalTag]> = Object.values(CLASSES);

/** True for an instance of any refusal family. */
export function isRefusal(u: unknown): u is Refusal {
  return CLASS_LIST.some((C) => u instanceof C);
}

/**
 * A refusal that crossed a bridge (ADR-0064 §4a) as the GantryUserError it replaced: the same GXT code, message, hint
 * and exit code. The boundaries that still test for GantryUserError report refusals through it (MSN-0446); anything
 * else is returned unchanged. S3.8 makes GantryUserError an alias over Refusal and deletes this.
 */
export function asGantryUserError(e: unknown): unknown {
  return isRefusal(e) ? new GantryUserError(e.gxtCode, e.message, e.hint, e.exitCode) : e;
}
