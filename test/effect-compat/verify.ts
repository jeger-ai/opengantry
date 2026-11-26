// MSN-0411 probe (verify): the public input becomes an Effect Schema with generated JSON Schema, and the main entry
// re-exports the runtime namespaces so a vendored bundle runs with only node and git (spec §3, §5).
import { Effect, Schema } from "effect";

export { Cause, Effect, Exit, Layer } from "effect";

export const verifyInput = Schema.Struct({
  root: Schema.String,
  baseRef: Schema.String,
  headRef: Schema.String,
  checks: Schema.optional(Schema.Array(Schema.Literals(["scope", "gate", "trace"]))),
});
export type VerifyInput = typeof verifyInput.Type;

export const verifyInputJsonSchema = Schema.toJsonSchemaDocument(verifyInput);

export const parseVerifyInput = (raw: unknown): Effect.Effect<VerifyInput, Schema.SchemaError> =>
  Schema.decodeUnknownEffect(verifyInput)(raw);
