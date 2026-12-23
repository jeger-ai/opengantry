// MSN-0440 (#400 S2.8, spec §5): the factory verify input as an Effect Schema. `decodeVerifyInput`
// (factory-verify.ts) decodes it strictly; the verdicts and issue paths are zod's, frozen before the port
// (src/cli/tests/edge-schema-equivalence.test.ts). MSN-0442 (S2.8c, spec v5.4 C2, ADR-0065): structured test evidence.
import { Schema, type Types } from "effect";
import { taggedUnion } from "#core/schemas/issues.js";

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
const count = Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0));

/** A test run's counts, normalized by the runner from JUnit or its own summary (OpenGantry parses no XML). */
const report = Schema.Struct({ collected: count, executed: count, passed: count, failed: count, skipped: count }).check(
  Schema.makeFilter((r: { collected: number; executed: number; passed: number; failed: number; skipped: number }) =>
    (r.executed === r.passed + r.failed && r.collected >= r.executed + r.skipped) || "executed must be passed + failed, and collected at least executed + skipped"),
);
const literalAmendment = Schema.Struct({
  record: name, approver: name, path, baseBlob: sha,
  offset: Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(0)), oldLiteral: Schema.String, newLiteral: Schema.String,
});
/** An approved lower floor for one test gate's executed count (rule R2). */
const testCountAmendment = Schema.Struct({ kind: Schema.Literal("testCount"), record: name, approver: name, gate, floor: count });

/** Controller/runner boundary; serialize this same schema for every CI adapter. */
export const verifyInput = Schema.Struct({
  schema: Schema.Literal("opengantry.factory.verify.v1"),
  job: Schema.Struct(jobFields),
  authorization: Schema.Struct({
    ...jobFields, allowed: paths, gates: Schema.Array(gate).check(Schema.isMinLength(1)),
    /** The gates whose evidence must carry a report (rules R1 and R2); a subset of gates. */
    testGates: Schema.optionalKey(Schema.Array(gate)),
  }).check(Schema.makeFilter((a: { gates: readonly string[]; testGates?: readonly string[] }) =>
    (a.testGates ?? []).every(g => a.gates.includes(g)) || "every test gate must be one of gates")),
  candidate: sha,
  policy: Schema.Struct({ base: sha, forbidden: paths, tier2: paths, tier3: paths, protectedChecks: paths, executableChanges: paths }),
  inventory: Schema.Struct({ candidate: sha, dirty: paths }),
  evidence: Schema.Array(Schema.Struct({ gate, candidate: sha, record: name, passed: Schema.Boolean, report: Schema.optionalKey(report) })),
  /** The test gates' reports at policy.base, from the same trusted runner; a row counts only for candidate === policy.base. */
  baseEvidence: Schema.optionalKey(Schema.Array(Schema.Struct({ gate, candidate: sha, report }))),
  amendments: Schema.Array(taggedUnion("kind", [literalAmendment, testCountAmendment])),
});
/** Mutable, as in 4.x: callers build it step by step, and `decodeVerifyInput` returns it. */
export type VerifyInput = Types.DeepMutable<typeof verifyInput.Type>;
