// MSN-0440 (#400 S2.8, spec §5): the factory verify input as an Effect Schema. Decode it with
// `Schema.decodeUnknownSync(verifyInput)`; the verdicts and issue paths are zod's, frozen before the port
// (src/cli/tests/edge-schema-equivalence.test.ts).
import { Schema, type Types } from "effect";

const name = Schema.String.check(Schema.isMinLength(1));
const sha = Schema.String.check(Schema.isPattern(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u));
const path = Schema.String.check(
  Schema.isMinLength(1),
  Schema.makeFilter((value: string) =>
    !/[\\:\p{Cc}\ufffd]/u.test(value) &&
    value.split("/").every(part => part && part !== "." && part !== ".." && part.toLowerCase() !== ".git")),
);
const paths = Schema.Array(path);
const jobFields = { repository: name, workItem: name, attempt: name, record: name, base: sha };
const gate = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/u));

/** Controller/runner boundary; serialize this same schema for every CI adapter. */
export const verifyInput = Schema.Struct({
  schema: Schema.Literal("opengantry.factory.verify.v1"),
  job: Schema.Struct(jobFields),
  authorization: Schema.Struct({ ...jobFields, allowed: paths, gates: Schema.Array(gate).check(Schema.isMinLength(1)) }),
  candidate: sha,
  policy: Schema.Struct({
    base: sha, forbidden: paths, tier2: paths, tier3: paths,
    protectedChecks: paths, executableChanges: paths,
  }),
  inventory: Schema.Struct({ candidate: sha, dirty: paths }),
  evidence: Schema.Array(Schema.Struct({ gate, candidate: sha, record: name, passed: Schema.Boolean })),
  amendments: Schema.Array(Schema.Struct({
    record: name, approver: name, path, baseBlob: sha,
    offset: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)), oldLiteral: Schema.String, newLiteral: Schema.String,
  })),
});
export type VerifyInput = Types.DeepMutable<typeof verifyInput.Type>;
