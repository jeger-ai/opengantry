import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

// Lint L1 (ADR-0064, issue #400 F12): Effect's error-channel combinators that can drop or retag a refusal. F12 plus
// the effect 4.1.5 variants it implies (mapErrorEager, raceAllFirst, filterMapOrElse, run*ExitWith).
const F12 =
  "^(catch_?|catch(Cause\\w*|Defect|Eager|Filter|If|NoSuchElement|Reasons?|Tags?)|ignore(Cause)?|option|result|exit|match\\w*" +
  "|orElseSucceed|orDie|mapError(Eager)?|mapBoth|flip|sandbox|retry(OrElse)?|eventually|timeout(Option|OrElse)|filter(Map)?OrElse" +
  "|firstSuccessOf|partition|validate|race(All|First|AllFirst)?|repeatOrElse|withExecutionPlan|run(Sync|Promise)Exit(With)?)$";
const SCHEMA_DROP = "^decode\\w*(Option|Result|Exit)$";
const L1_FIX = "add `// eslint-disable-next-line no-restricted-syntax -- refusal-ok: <reason>` (ADR-0064, lint L1)";
const DROP = `This Effect combinator can drop a refusal; ${L1_FIX}.`;
const NAMES = "Reach Effect and Schema only as `Effect.<name>` and `Schema.<name>`, imported from \"effect\" under their own names (lint L1, ADR-0064).";
/** Where the names Effect and Schema may appear: `Effect.x`, `x.Effect`, import/export specifiers, types, keys. */
const VALUE_OK = [
  "MemberExpression[computed=false] > Identifier.object",
  "MemberExpression[computed=false] > Identifier.property",
  "ImportSpecifier > Identifier",
  "ExportSpecifier > Identifier",
  "TSQualifiedName > Identifier",
  "TSTypeReference > Identifier.typeName",
  "TSTypeQuery > Identifier.exprName",
  "Property[computed=false][shorthand=false] > Identifier.key",
  "TSPropertySignature[computed=false] > Identifier.key",
];
// Effect, directly or through a module that re-exports it (`lib.Effect`).
const EFFECT_OBJ = "[object.name='Effect'], [object.property.name='Effect']";
const CALLEE_EFFECT = "[callee.object.name='Effect'], [callee.object.property.name='Effect']";
/** The options argument of Effect.all (2nd) and Effect.forEach (3rd); a record of effects as the 1st stays allowed. */
const OPTS = [
  `CallExpression:matches(${CALLEE_EFFECT})[callee.property.name='all'] > ObjectExpression:nth-child(2)`,
  `CallExpression:matches(${CALLEE_EFFECT})[callee.property.name='forEach'] > ObjectExpression:nth-child(3)`,
];
const L1 = [
  { selector: `MemberExpression[object.name='Effect'][property.name=/${F12}/]`, message: DROP },
  // Also through a module that re-exports them (verify's main entry will): `lib.Effect.orDie`.
  { selector: `MemberExpression[object.property.name='Effect'][property.name=/${F12}/]`, message: DROP },
  { selector: `MemberExpression[object.name='Schema'][property.name=/${SCHEMA_DROP}/]`, message: `This Schema decoder turns a refusal into a value; ${L1_FIX}.` },
  { selector: `MemberExpression[object.property.name='Schema'][property.name=/${SCHEMA_DROP}/]`, message: `This Schema decoder turns a refusal into a value; ${L1_FIX}.` },
  { selector: `ImportDeclaration[source.value='effect/Schema'] > ImportSpecifier[imported.name=/${SCHEMA_DROP}/]`, message: `This Schema decoder turns a refusal into a value; ${L1_FIX}.` },
  // Effect.all / Effect.forEach: any mode but "default" collects refusals as values; options must be a literal object.
  ...OPTS.flatMap((opts) => [
    { selector: `${opts} > Property[key.name='mode']:not([value.value='default'])`, message: `A mode other than "default" collects refusals as values; ${L1_FIX}.` },
    { selector: `${opts} > Property[key.value='mode']:not([value.value='default'])`, message: `A mode other than "default" collects refusals as values; ${L1_FIX}.` },
    { selector: `${opts} > SpreadElement`, message: `Write the options of Effect.all and Effect.forEach out, so lint L1 can read their mode; ${L1_FIX}.` },
  ]),
  { selector: `CallExpression:matches(${CALLEE_EFFECT})[callee.property.name='all'][arguments.length>1][arguments.1.type!='ObjectExpression']`, message: `Write the options of Effect.all out, so lint L1 can read their mode; ${L1_FIX}.` },
  { selector: `CallExpression:matches(${CALLEE_EFFECT})[callee.property.name='forEach'][arguments.length>2][arguments.2.type!='ObjectExpression']`, message: `Write the options of Effect.forEach out, so lint L1 can read their mode; ${L1_FIX}.` },
  // Effect.all and Effect.forEach only as calls, so a copy cannot skip the mode checks.
  { selector: `MemberExpression:matches(${EFFECT_OBJ})[property.name=/^(all|forEach)$/]:not(CallExpression > MemberExpression.callee)`, message: NAMES },
  // `lib.Effect` / `lib.Schema` only as the object of a further `.name`, so a copy cannot skip the member checks.
  { selector: "MemberExpression[property.name=/^(Effect|Schema)$/]:not(MemberExpression[computed=false] > MemberExpression.object)", message: NAMES },
  // Everything that would hide the member checks above: named imports, aliases, copies, computed access, re-exports.
  { selector: "ImportDeclaration[source.value='effect/Effect'] > ImportSpecifier", message: NAMES },
  { selector: "ImportDeclaration[source.value='effect/Effect'] > ImportNamespaceSpecifier[local.name!='Effect']", message: NAMES },
  { selector: "ImportDeclaration[source.value='effect/Schema'] > ImportNamespaceSpecifier[local.name!='Schema']", message: NAMES },
  { selector: "ImportDeclaration[source.value='effect'] > ImportNamespaceSpecifier", message: NAMES },
  { selector: "ImportSpecifier[imported.name='Effect'][local.name!='Effect']", message: NAMES },
  { selector: "ImportSpecifier[imported.name='Schema'][local.name!='Schema']", message: NAMES },
  { selector: "ObjectPattern > Property[key.name='Effect'][value.name!='Effect']", message: NAMES },
  { selector: "ObjectPattern > Property[key.name='Schema'][value.name!='Schema']", message: NAMES },
  // `Effect` and `Schema` as values only as the object of `.name`: no copies, calls, casts, defaults or containers.
  { selector: `Identifier[name=/^(Effect|Schema)$/]${VALUE_OK.map((a) => `:not(${a})`).join("")}`, message: NAMES },
  { selector: "ImportExpression[source.value=/^effect(\\/|$)/]", message: NAMES },
  { selector: "TSImportEqualsDeclaration", message: NAMES },
  { selector: "ExportAllDeclaration[source.value=/^effect(\\/|$)/]", message: NAMES },
  { selector: "ExportNamedDeclaration[source.value='effect/Effect'] > ExportSpecifier", message: NAMES },
  { selector: "ExportSpecifier[local.name='Effect'][exported.name!='Effect']", message: NAMES },
  { selector: "ExportSpecifier[local.name='Schema'][exported.name!='Schema']", message: NAMES },
];

/** Exempt from L1 as a whole; must equal the list in ADR-0064 (src/cli/tests/lint-refusal-swallow.test.ts). */
export const REFUSAL_OK_FILES = [
  "src/cli/exit.ts",
  "packages/git/src/platform.ts",
  "packages/git/src/services.ts",
  "packages/git/src/git-service.ts",
  "packages/git/src/fs-service.ts",
  "packages/git/src/proc-service.ts",
];

const L1_RULES = /^(no-restricted-syntax|gantry\/.*)$/;

/**
 * Why an ESLint directive comment weakens L1, or null. ESLint splits a directive from its description at `\s-{2,}\s`.
 * A disable of no-restricted-syntax (or of every rule) needs `refusal-ok: <reason>`; a disable of the gantry rules and
 * an inline `eslint` config of either are refused. src/cli/tests/lint-refusal-swallow.test.ts mirrors this for the
 * blanket forms that silence this rule itself.
 */
function directiveProblem(text) {
  const [directive, ...description] = text.trim().split(/\s-{2,}\s/);
  const m = /^(eslint-disable(?:-next-line|-line)?|eslint)(?:\s+([^]*))?$/.exec(directive.trim());
  if (!m) return null;
  const names = (m[2] ?? "").split(",").map((r) => r.trim().replace(/^["']/, "").split(/["'\s:]/)[0]).filter(Boolean);
  if (m[1] === "eslint") return names.some((n) => L1_RULES.test(n)) ? "An inline eslint config may not change lint L1 rules" : null;
  if (names.some((n) => n.startsWith("gantry/"))) return "The gantry lint rules may not be disabled";
  if (names.length > 0 && !names.includes("no-restricted-syntax")) return null;
  if (m[1] === "eslint-disable") return "Disable no-restricted-syntax per use (`eslint-disable-next-line`), not for a range";
  return /^refusal-ok:\s*\S/.test(description.join(" -- ").trim()) ? null : "A disable of no-restricted-syntax needs `-- refusal-ok: <reason>`";
}

const refusalOkReason = {
  meta: { type: "problem", schema: [], messages: { reason: "{{problem}} (line {{line}}; lint L1, ADR-0064)." } },
  create(context) {
    return {
      Program(node) {
        const lastLine = node.loc.end.line;
        for (const comment of context.sourceCode.getAllComments()) {
          const problem = directiveProblem(comment.value);
          if (problem === null) continue;
          // Reported away from the comment's own line, which an `eslint-disable-line` would silence.
          const line = comment.loc.start.line === 1 ? lastLine : 1;
          context.report({ loc: { line, column: 0 }, messageId: "reason", data: { problem, line: String(comment.loc.start.line) } });
        }
      },
    };
  },
};

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "templates/**"],
  },
  // A name dropped from F12 leaves its refusal-ok directives unused: an error, so the list cannot shrink unnoticed (MSN-0499).
  { linterOptions: { reportUnusedDisableDirectives: "error" } },
  eslint.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["src/cli/**/*.ts", "packages/*/src/**/*.ts"],
    rules: {
      complexity: ["error", { max: 20 }],
      "max-lines-per-function": ["error", { max: 80, skipBlankLines: true, skipComments: true }],
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  {
    files: ["src/cli/**/*.ts", "packages/*/src/**/*.ts"],
    ignores: ["src/cli/tests/**"],
    plugins: { gantry: { rules: { "refusal-ok-reason": refusalOkReason } } },
    rules: {
      "no-restricted-syntax": ["error", ...L1],
      "gantry/refusal-ok-reason": "error",
    },
  },
  {
    files: REFUSAL_OK_FILES,
    rules: { "no-restricted-syntax": "off" },
  },
  {
    files: ["src/cli/flows/verify-*.ts"],
    rules: {
      "max-params": ["error", 4],
    },
  },
  {
    files: ["src/cli/tests/**/*.ts"],
    rules: {
      complexity: ["error", { max: 25 }],
      "max-lines-per-function": ["error", { max: 120, skipBlankLines: true, skipComments: true }],
    },
  },
);
