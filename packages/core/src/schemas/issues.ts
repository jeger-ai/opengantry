import { Result, Schema, SchemaIssue } from "effect";
import type { ZodError } from "zod";

/** One schema problem: where it is (object keys and array indices from the root) and what is wrong. */
export interface SchemaProblem {
  readonly path: readonly PropertyKey[];
  readonly message: string;
}

/** `/a/b/0: message; /c: message` (root problems as `(root)`), the shape the Ajv-era validators printed. */
export function formatSchemaProblems(problems: readonly SchemaProblem[]): string {
  return problems
    .map((problem) => {
      const at = problem.path.length === 0 ? "(root)" : `/${problem.path.map(String).join("/")}`;
      return `${at}: ${problem.message}`;
    })
    .join("; ");
}

/** The same shape for a zod error; the admission schemas use it until S2.5c ports them. */
export function formatSchemaIssues(error: ZodError): string {
  return formatSchemaProblems(error.issues);
}

const UNEXPECTED_KEY = "\u0000unexpected-key";
const standardIssues = SchemaIssue.makeFormatterStandardSchemaV1({
  leafHook: (issue) => (issue._tag === "UnexpectedKey" ? UNEXPECTED_KEY : SchemaIssue.defaultLeafHook(issue)),
});

/**
 * An object key holding `undefined` is an absent key, as it was for zod's `.optional()`. Parsed JSON and YAML never hold
 * `undefined`; dropping it here keeps the schemas on `optionalKey`, so the generated JSON Schema does not admit `null`.
 */
function withoutUndefinedKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(withoutUndefinedKeys);
  if (value === null || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return value;
  return Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined).map(([k, v]) => [k, withoutUndefinedKeys(v)]));
}

/**
 * Decode `value` with every problem reported and unknown keys rejected (the zod schemas were strict); null when it is
 * valid. An unknown key is reported at the object that holds it, as zod did, with the key named in the message, so the
 * frozen issue paths of S2.4 hold (MSN-0433).
 */
export function schemaProblems(schema: Schema.ConstraintDecoder<unknown>, value: unknown): SchemaProblem[] | null {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the problems are the report; callers raise them with their GXT code
  const result = Schema.decodeUnknownResult(schema)(withoutUndefinedKeys(value), { errors: "all", onExcessProperty: "error" });
  if (Result.isSuccess(result)) return null;
  return standardIssues(result.failure.issue).issues.map((issue) => {
    const path = (issue.path ?? []).map((p) => (typeof p === "object" && p !== null && "key" in p ? p.key : p));
    if (issue.message !== UNEXPECTED_KEY) return { path, message: issue.message };
    return { path: path.slice(0, -1), message: `Unrecognized key: ${JSON.stringify(String(path.at(-1)))}` };
  });
}
