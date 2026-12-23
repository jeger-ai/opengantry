/**
 * The structured mission file (ADR-0052 A6 as amended by ADR-0064: one schema library, Effect Schema).
 * `MISSION.schema.yaml` is generated from this module for editors and docs; the CLI validates with this schema
 * (decode it through `schemaProblems`, which rejects unknown keys). Cross-field rules live in the filter.
 */
import { Effect, Schema } from "effect";

const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const msnId = Schema.String.check(Schema.isPattern(/^MSN-[0-9]{4}$/u));
const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const described = <S extends Schema.Top>(schema: S, description: string) => schema.annotate({ description });
/** A default, applied when the key is absent (as zod's .default was) and shown to editors as the JSON Schema `default`. */
const withDefault =
  <S extends Schema.Top>(value: S["Encoded"]) =>
  (schema: S) =>
    Schema.withDecodingDefaultKey<S>(Effect.succeed(value))(schema.annotate({ default: value }) as S);

export const missionContractSchema = described(
  Schema.Struct({
    tmvc_roots: Schema.optionalKey(Schema.Array(nonEmpty)),
    forbidden_zones: Schema.optionalKey(Schema.Array(nonEmpty)),
    allowed_imports: Schema.optionalKey(Schema.Array(nonEmpty)),
    banned_imports: Schema.optionalKey(Schema.Array(nonEmpty)),
    allow_dynamic_specifiers: described(
      Schema.Boolean,
      "When false, import(expr) / require(expr) with a non-literal argument under effective TMVC roots fails GXT_CONTRACT_IMPORT_DYNAMIC.",
    ).pipe(withDefault(false)),
    strict_relative_imports: described(
      Schema.Boolean,
      "When true, relative or alias imports resolving outside effective TMVC roots fail GXT_CONTRACT_SCOPE_ESCAPE (forbidden zones always fail).",
    ).pipe(withDefault(false)),
  }),
  "Planner-sealed mission cage (ADR-0045). Tighten-only: tmvc_roots must be a subset of the skill's manifest roots; forbidden_zones and banned_imports are unioned with skill and org-policy sets. gantry verify re-reads this block from the Planner stamp commit and fails GXT_CONTRACT_TAMPERED on drift.",
);

export const traceRowSchema = Schema.Struct({
  dod_id: Schema.String,
  trace_quote: Schema.String,
  anchor: Schema.String,
  status: Schema.String.check(Schema.isPattern(/^(PASS|FAIL|PENDING|pass|fail|pending)$/u)),
});

export const interrogationRowSchema = Schema.Struct({
  finding_id: Schema.String.check(Schema.isMinLength(8, { toJsonSchema: () => ({ minLength: 8 }) })), // not effect's ceil(8/2) (MSN-0435)
  kind: Schema.Literals(["risk_escalation", "forbidden_zone", "undefined_boundary", "missing_test_criteria", "adr_conflict"]),
  question: nonEmpty,
  hypothesis: nonEmpty,
  operator_answer: nonEmpty,
  adr_refs: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isPattern(/^ADR-[0-9]{4}$/u)))),
});

export const missionDependencySchema = Schema.Struct({
  repo: described(nonEmpty, "Canonical host/owner/repo or git URL."),
  ref: Schema.String.pipe(withDefault("refs/gxt/ledger")),
  msn_id: msnId,
  require: Schema.optionalKey(
    Schema.Struct({
      verify_status: Schema.Literals(["passed"]).pipe(withDefault("passed" as const)),
      signed: Schema.Boolean.pipe(withDefault(false)),
      max_age_days: Schema.optionalKey(Schema.Number.check(Schema.isGreaterThan(0))),
    }),
  ),
});

/** The three rules zod's superRefine carried, reported at the root as before (MSN-0433). */
const missionRules = Schema.makeFilter(
  (m: { msn_id?: string; msnId?: string; interrogation?: readonly unknown[]; interrogation_sha256?: string; contract?: unknown; contract_sha256?: string }) => {
    const issues: Schema.FilterIssue[] = [];
    if (m.msn_id === undefined && m.msnId === undefined) issues.push({ path: [], issue: "must have required property 'msn_id' (or 'msnId')" });
    if ((m.interrogation?.length ?? 0) > 0 && m.interrogation_sha256 === undefined) {
      issues.push({ path: [], issue: "must have required property 'interrogation_sha256' when interrogation is not empty" });
    }
    if (m.contract !== undefined && m.contract_sha256 === undefined) {
      issues.push({ path: [], issue: "must have required property 'contract_sha256' when contract is present" });
    }
    return issues;
  },
);

export const missionSchema = Schema.Struct({
  contract: Schema.optionalKey(missionContractSchema),
  contract_sha256: Schema.optionalKey(described(sha256, "SHA-256 of the canonical (normalized, sorted) contract block.")),
  msn_id: Schema.optionalKey(msnId),
  msnId: Schema.optionalKey(msnId),
  skill_key: nonEmpty,
  gate_command: nonEmpty,
  gate_success_substring: Schema.optionalKey(Schema.NullOr(Schema.String)),
  gate_adapter: described(
    Schema.Literals(["generic", "eslint", "tsc"]),
    "Explicit gate output parser (ADR-0041). generic: exit code + optional success substring only. eslint: gate_command must emit `eslint --format json`; tsc: gate_command must emit plain tsc diagnostics. Routing is never inferred from gate_command text.",
  ).pipe(withDefault("generic" as const)),
  virtual_capture: described(
    Schema.Boolean,
    "Ignored since 4.0 (ADR-0052 A10 parked the virtual scratch store; see examples/virtual-scratch/ at the tag v4.1.1). Still accepted, so v3 missions keep validating.",
  ).pipe(withDefault(false)),
  upgrade_payload: Schema.optionalKey(
    Schema.Struct({
      from_version: Schema.String,
      to_version: Schema.String,
      staged_root: Schema.optionalKey(Schema.Literal(".gitagent/.upgrade-tmp")),
      planned_writes: Schema.Array(Schema.String),
      skipped_scaffold_only: Schema.optionalKey(Schema.Array(Schema.String)),
      staged_hashes: Schema.Record(Schema.String, Schema.String),
      created_at: Schema.optionalKey(Schema.String),
    }),
  ),
  trace_rows: Schema.Array(traceRowSchema).pipe(withDefault([])),
  interrogation: Schema.Array(interrogationRowSchema).pipe(withDefault([])),
  interrogation_sha256: Schema.optionalKey(sha256),
  declared_paths: Schema.optionalKey(Schema.Array(nonEmpty)),
  depends_on: described(
    Schema.Array(missionDependencySchema),
    "Cross-repo mission dependencies (ADR-0044). Resolved offline from fetched refs/gxt/deps/<slug> ledger chains. gantry deps fetch is the only network path; verify/doctor/check read local refs only.",
  ).pipe(withDefault([])),
})
  .check(missionRules)
  .annotate({ description: "OpenGantryMission" });

export type MissionDocument = typeof missionSchema.Encoded;
