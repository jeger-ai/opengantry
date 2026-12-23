import { Result, Schema, SchemaAST, SchemaIssue } from "effect";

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

type PassOptions = { readonly errors: "all"; readonly onExcessProperty: "error" | "ignore" };

/** The annotation that names a union's tag; annotations, unlike AST identity, survive effect's derived ASTs. */
const TAG = "opengantry/taggedUnion";

/** The literal each member holds at `tag`, in member order. */
/** Each member's literal at `tag`; null for the one member allowed to have no `tag` field (S2.8c). */
function tagValues(members: readonly SchemaAST.AST[], tag: string): (SchemaAST.LiteralValue | null)[] {
  const values = members.map((ast) => {
    const field = SchemaAST.isObjects(ast) ? ast.propertySignatures.find((p) => p.name === tag) : undefined;
    if (field === undefined && SchemaAST.isObjects(ast)) return null;
    if (field === undefined || !SchemaAST.isLiteral(field.type)) throw new Error(`taggedUnion: a member has no literal ${tag}`);
    return field.type.literal;
  });
  if (values.filter((v) => v === null).length > 1) throw new Error(`taggedUnion: more than one member has no ${tag}`);
  return values;
}

/**
 * A union whose member is named by the literal at `tag` (zod's `discriminatedUnion`, S2.5c). Problems read as zod's
 * did: a missing or unknown tag is one problem at the tag; otherwise the problems are those of the member it names.
 * One member may have no `tag` field (S2.8c, MSN-0442): a value without the tag is that member's, and reports as it.
 */
export function taggedUnion<const M extends ReadonlyArray<Schema.Constraint>>(tag: string, members: M, description?: string): Schema.Union<M> {
  tagValues(members.map((m) => m.ast), tag);
  return Schema.Union(members).annotate({ [TAG]: tag, ...(description === undefined ? {} : { description }) });
}

/** The problems of decoding `value` with `ast`, rewritten as zod reported unions; null when it decodes. */
function decodeIssue(ast: SchemaAST.AST, value: unknown, options: PassOptions): SchemaIssue.Issue | null {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the problems are the report; callers raise them with their GXT code
  const result = Schema.decodeUnknownResult(Schema.make<Schema.ConstraintDecoder<unknown>>(ast))(value, options);
  return Result.isSuccess(result) ? null : asZod(result.failure.issue, value, options);
}

/**
 * Effect reports a failed union where it tried its members; zod reported a `discriminatedUnion` at the tag or in the
 * member the tag names, a `.nullable()` inside the schema it wraps, and any other union once, at the union itself.
 */
function zodUnion(ast: SchemaAST.Union, issue: SchemaIssue.Issue, input: unknown, options: PassOptions): SchemaIssue.Issue {
  const tag = ast.annotations?.[TAG];
  if (typeof tag === "string") {
    if (input === null || typeof input !== "object" || Array.isArray(input)) return issue;
    const values = tagValues(ast.types, tag);
    const own = (input as Record<string, SchemaAST.LiteralValue | undefined>)[tag];
    const i = own === undefined ? values.indexOf(null) : values.indexOf(own);
    if (i >= 0) return decodeIssue(ast.types[i], input, options) ?? issue;
    const tags = values.filter((v): v is SchemaAST.LiteralValue => v !== null);
    return decodeIssue(Schema.Struct({ [tag]: Schema.Literals(tags) }).ast, input, { ...options, onExcessProperty: "ignore" }) ?? issue;
  }
  const inner = ast.types.filter((t) => !SchemaAST.isNull(t));
  if (input !== null && inner.length === 1 && inner.length < ast.types.length) return decodeIssue(inner[0], input, options) ?? issue;
  return new SchemaIssue.AnyOf(ast, [], input);
}

/** The value at `path` below `value`; effect's issues carry paths, not the values they are about. */
const at = (value: unknown, path: readonly PropertyKey[]): unknown =>
  path.reduce<unknown>((v, k) => (v !== null && typeof v === "object" ? (v as Record<PropertyKey, unknown>)[k] : undefined), value);

function asZod(issue: SchemaIssue.Issue, value: unknown, options: PassOptions): SchemaIssue.Issue {
  if (issue._tag === "Pointer") return new SchemaIssue.Pointer(issue.path, asZod(issue.issue, at(value, issue.path), options));
  if (issue._tag === "Composite") {
    const [first, ...rest] = issue.issues.map((i) => asZod(i, value, options));
    return new SchemaIssue.Composite(issue.ast, [first, ...rest], issue.input);
  }
  if ("ast" in issue && SchemaAST.isUnion(issue.ast)) return zodUnion(issue.ast, issue, value, options);
  return issue;
}

/** One decoding pass: every problem, unknown keys rejected (`"error"`) or skipped (`"ignore"`); none when valid. */
function decodePass(schema: Schema.ConstraintDecoder<unknown>, value: unknown, onExcessProperty: "error" | "ignore"): (SchemaProblem & { unknownKey: boolean })[] {
  const issue = decodeIssue(schema.ast, value, { errors: "all", onExcessProperty });
  if (issue === null) return [];
  return standardIssues(issue).issues.map((issue) => {
    const path = (issue.path ?? []).map((p) => (typeof p === "object" && p !== null && "key" in p ? p.key : p));
    if (issue.message !== UNEXPECTED_KEY) return { path, message: issue.message, unknownKey: false };
    return { path: path.slice(0, -1), message: `Unrecognized key: ${JSON.stringify(String(path.at(-1)))}`, unknownKey: true };
  });
}

/**
 * Decode `value` with every problem reported and unknown keys rejected (the zod schemas were strict); null when it is
 * valid. Two of zod's behaviours are kept, so the frozen issue paths of S2.4 hold:
 * - an unknown key is reported at the object that holds it, with the key named in the message (MSN-0433);
 * - unknown keys do not stop an object's cross-field rules. Effect skips a struct's check once anything in it fails,
 *   so when the strict pass finds unknown keys, a second pass ignores them and its problems are added (MSN-0434).
 */
export function schemaProblems(schema: Schema.ConstraintDecoder<unknown>, value: unknown): SchemaProblem[] | null {
  const input = withoutUndefinedKeys(value);
  const strict = decodePass(schema, input, "error");
  if (strict.length === 0) return null;
  const lenient = strict.some((p) => p.unknownKey) ? decodePass(schema, input, "ignore") : [];
  const seen = new Set<string>();
  return [...strict, ...lenient]
    .filter((p) => {
      const key = JSON.stringify([p.path.map(String), p.message]);
      return seen.has(key) ? false : (seen.add(key), true);
    })
    .map(({ path, message }) => ({ path, message }));
}

/** The first three problems as `a.b: message` (`root` names the value itself), or null when it decodes (dependency receipts). */
export function firstProblems(schema: Schema.ConstraintDecoder<unknown>, value: unknown, root: string): string | null {
  const problems = schemaProblems(schema, value);
  if (problems === null) return null;
  return problems.slice(0, 3).map((p) => `${p.path.length > 0 ? p.path.map(String).join(".") : root}: ${p.message}`).join("; ");
}

/**
 * Decode a closed record: every key known, none extra, a key holding `undefined` absent (as zod's `.optional()` read it).
 * The decoded value has its keys in schema order. Null when it does not decode; the caller turns that into its refusal.
 */
export function decodeStrict<S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown): S["Type"] | null {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a record that does not decode is the caller's reason code, not a failure
  const result = Schema.decodeUnknownResult(schema)(withoutUndefinedKeys(value), { onExcessProperty: "error" });
  return Result.isSuccess(result) ? result.success : null;
}

/**
 * A record the code built itself, decoded so its keys come out in schema order as zod's parse gave them (committed
 * goldens are byte for byte). A problem is a bug in the builder and throws, as zod's parse did (S2.5b, S2.5c).
 */
export function builtRecord<S extends Schema.ConstraintDecoder<unknown>>(schema: S, value: unknown, what: string): S["Type"] {
  const decoded = decodeStrict(schema, value);
  if (decoded === null) throw new Error(`${what}: ${formatSchemaProblems(schemaProblems(schema, value) ?? [])}`);
  return decoded;
}
