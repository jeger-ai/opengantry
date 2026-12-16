/**
 * Organization policy bundle (ADR-0042; ADR-0052 A6 as amended by ADR-0064). `ORG-POLICY.schema.yaml` is generated from
 * this module; decode it through `schemaProblems`, which rejects unknown keys.
 */
import { Effect, Schema } from "effect";

const nonEmpty = Schema.String.check(Schema.isMinLength(1));
const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const tier = Schema.Literals(["off", "warn", "require"]);
const described = <S extends Schema.Top>(schema: S, description: string) => schema.annotate({ description });
/** A default, applied when the key is absent (as zod's .default was) and shown to editors as the JSON Schema `default`. */
const withDefault =
  <S extends Schema.Top>(value: S["Encoded"]) =>
  (schema: S) =>
    Schema.withDecodingDefaultKey<S>(Effect.succeed(value))(schema.annotate({ default: value }) as S);

export const orgPolicySchema = Schema.Struct({
  schema_version: Schema.Literal("1.0.0"),
  org_id: nonEmpty,
  policy_id: nonEmpty,
  version: described(nonEmpty, "Semver or monotonic label for the bundle (not the CLI)."),
  signers: Schema.Array(
    Schema.Struct({
      principal: described(nonEmpty, "SSH or GPG principal allowed to sign the policy commit."),
      kind: Schema.optionalKey(Schema.Literals(["ssh", "gpg"])),
    }),
  ).pipe(withDefault([])),
  mandatory_gates: Schema.Array(
    Schema.Struct({
      id: nonEmpty,
      command: nonEmpty,
      adapter: Schema.Literals(["generic", "eslint", "tsc"]).pipe(withDefault("generic" as const)),
      success_substring: Schema.optionalKey(Schema.NullOr(Schema.String)),
    }),
  ).pipe(withDefault([])),
  banned_imports: Schema.Array(
    Schema.Struct({
      specifier: nonEmpty,
      scope: described(Schema.Literals(["changed", "all"]), "changed = files in the mission diff; all = whole tree.").pipe(withDefault("changed" as const)),
    }),
  ).pipe(withDefault([])),
  config_floor: Schema.optionalKey(
    Schema.Struct({
      planner_signature: Schema.optionalKey(tier),
      ledger_signature: Schema.optionalKey(tier),
      ledger_mode: Schema.optionalKey(Schema.Literals(["off", "local"])),
      flight_telemetry: Schema.optionalKey(Schema.Struct({ body_mode: Schema.optionalKey(Schema.Literals(["hash_only", "full"])) })),
      break_glass: Schema.optionalKey(Schema.Struct({ require_ledger_entry: Schema.optionalKey(Schema.Boolean) })),
    }),
  ),
  manifest_constraints: Schema.optionalKey(
    Schema.Struct({
      forbidden_zones_add: Schema.optionalKey(Schema.Array(nonEmpty)),
      path_risks_min: Schema.optionalKey(Schema.Record(Schema.String, Schema.Literals(["Tier-1", "Tier-2", "Tier-3"]))),
      perimeter_protected_add: Schema.optionalKey(Schema.Array(nonEmpty)),
    }),
  ),
  expected_digests: Schema.optionalKey(
    Schema.Struct({
      schema_version: Schema.optionalKey(Schema.Literal("0.1.0")),
      manifest_sha256: Schema.optionalKey(sha256),
      target_architecture_sha256: Schema.optionalKey(Schema.NullOr(sha256)),
      config_sha256: Schema.optionalKey(Schema.NullOr(sha256)),
    }),
  ),
}).annotate({ description: "OpenGantryOrgPolicy" });

export type OrgPolicyDocument = typeof orgPolicySchema.Encoded;
