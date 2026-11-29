import eslint from "@eslint/js";
import tseslint from "typescript-eslint";

// Lint L1 (ADR-0064, issue #400 F12): Effect's error-channel combinators that can drop or retag a refusal.
const F12 =
  "^(catch_?|catch(Cause\\w*|Defect|Eager|Filter|If|NoSuchElement|Reasons?|Tags?)|ignore(Cause)?|option|result|exit|match\\w*" +
  "|orElseSucceed|orDie|mapError|mapBoth|flip|sandbox|retry(OrElse)?|eventually|timeout(Option|OrElse)|filterOrElse" +
  "|firstSuccessOf|partition|validate|race(All|First)?|repeatOrElse|withExecutionPlan|run(Sync|Promise)Exit)$";
const SCHEMA_DROP = "^decode\\w*(Option|Result|Exit)$";
const L1_FIX = "add `// eslint-disable-next-line no-restricted-syntax -- refusal-ok: <reason>` (ADR-0064, lint L1)";
const L1 = [
  { selector: `MemberExpression[object.name='Effect'][property.name=/${F12}/]`, message: `This Effect combinator can drop a refusal; ${L1_FIX}.` },
  { selector: `ImportDeclaration[source.value='effect/Effect'] ImportSpecifier[imported.name=/${F12}/]`, message: `This Effect combinator can drop a refusal; ${L1_FIX}.` },
  { selector: `MemberExpression[object.name='Schema'][property.name=/${SCHEMA_DROP}/]`, message: `This Schema decoder turns a refusal into a value; ${L1_FIX}.` },
  { selector: `ImportDeclaration[source.value='effect/Schema'] ImportSpecifier[imported.name=/${SCHEMA_DROP}/]`, message: `This Schema decoder turns a refusal into a value; ${L1_FIX}.` },
  {
    selector: "CallExpression[callee.object.name='Effect'][callee.property.name=/^(all|forEach)$/] > ObjectExpression > Property[key.name='mode'][value.value=/^(result|validate)$/]",
    message: `mode "result" and "validate" collect refusals as values; ${L1_FIX}.`,
  },
  // Aliases would hide the checks above: import Effect and Schema under their own names.
  { selector: "ImportDeclaration[source.value=/^effect(\\/(Effect|Schema))?$/] > ImportNamespaceSpecifier[local.name!=/^(Effect|Schema)$/]", message: "Import Effect and Schema under their own names (lint L1, ADR-0064)." },
  { selector: "ImportDeclaration[source.value='effect'] > ImportSpecifier[imported.name=/^(Effect|Schema)$/][local.name!=/^(Effect|Schema)$/]", message: "Import Effect and Schema under their own names (lint L1, ADR-0064)." },
];

/** Exempt from L1 as a whole; must equal the list in ADR-0064 (src/cli/tests/lint-refusal-swallow.test.ts). */
export const REFUSAL_OK_FILES = [
  "src/cli/exit.ts",
  "packages/core/src/run-bridge.ts",
  "packages/git/src/platform.ts",
  "packages/git/src/services.ts",
  "packages/git/src/git-service.ts",
  "packages/git/src/fs-service.ts",
  "packages/git/src/proc-service.ts",
];

const DISABLE_RE = /^\s*eslint-disable(?:-next-line|-line)?(?:\s+([^]*))?$/;

/** A disable of no-restricted-syntax (or of every rule) must give its reason as `-- refusal-ok: <reason>`. */
const refusalOkReason = {
  meta: { type: "problem", schema: [], messages: { reason: "A disable of no-restricted-syntax needs `-- refusal-ok: <reason>` (lint L1, ADR-0064)." } },
  create(context) {
    return {
      Program() {
        for (const comment of context.sourceCode.getAllComments()) {
          const m = DISABLE_RE.exec(comment.value);
          if (!m) continue;
          const rest = m[1] ?? "";
          const cut = rest.search(/(?:^|\s)--(?:\s|$)/);
          const names = (cut < 0 ? rest : rest.slice(0, cut)).split(",").map((r) => r.trim()).filter(Boolean);
          if (names.length > 0 && !names.includes("no-restricted-syntax")) continue;
          if (cut >= 0 && /^refusal-ok:\s*\S/.test(rest.slice(cut).replace(/^\s*--\s*/, ""))) continue;
          context.report({ loc: comment.loc, messageId: "reason" });
        }
      },
    };
  },
};

export default tseslint.config(
  {
    ignores: ["dist/**", "node_modules/**", "templates/**"],
  },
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
