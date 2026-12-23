/**
 * The `dependencies` section of a verify result (`opengantry.verify-dependencies.v1`, issue #355 slice 3, ADR-0062
 * decision 6): the dependency admission verdict of a `gantry verify --contract` run, digest-only. A result that carries
 * it is `opengantry.verify-result.v2`, so a reader that only knows v1 refuses it instead of ignoring it (DEP06).
 * The schema is strict (schemaProblems rejects unknown keys), so an unknown key is refused.
 */
import { Schema } from "effect";
import { firstProblems } from "./issues.js";

const VERIFY_DEPENDENCIES_SCHEMA = "opengantry.verify-dependencies.v1";

const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}([0-9a-f]{24})?$/u));
const code = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/u));
const outcome = Schema.Literals(["pass", "hold", "fail"]);

export const verifyDependenciesSchema = Schema.Struct({
  schema: Schema.Literal(VERIFY_DEPENDENCIES_SCHEMA),
  /** fail beats hold beats pass, over every reason. */
  outcome,
  mode: Schema.Literals(["audit", "enforce"]),
  /** Always `audit`: this check runs after the change was made and cannot prevent code that already ran (ADR-0062 decision 5). */
  enforcement: Schema.Literal("audit"),
  base: commit,
  head: commit,
  /** sha256 of the effective `dependencies` policy section (ADR-0062 decision 2). */
  policy_revision: sha256,
  /** The ecosystems this reader judges; a change to any other dependency file holds. */
  ecosystems: Schema.Array(Schema.Literal("npm")),
  /** Changed dependency files (manifests, lockfiles, unsupported lockfiles, node_modules), sorted. */
  files: Schema.Array(Schema.String),
  lockfiles: Schema.Array(
    Schema.Struct({
      path: Schema.String,
      outcome,
      base_graph: Schema.NullOr(sha256),
      head_graph: Schema.NullOr(sha256),
      /** sha256 of the canonical base-to-head graph diff; null without both graphs. */
      graph_diff: Schema.NullOr(sha256),
      approvals_used: Schema.Array(sha256),
    }),
  ),
  /** Ids of the approvals that admitted something, over every lockfile. */
  approvals_used: Schema.Array(sha256),
  reasons: Schema.Array(
    Schema.Struct({
      code,
      severity: Schema.Literals(["fail", "hold", "info"]),
      /** The dependency file the reason is about. */
      file: Schema.String,
      /** Graph location (`""` is the root), approval file, or null. */
      location: Schema.NullOr(Schema.String),
      detail: Schema.String,
    }),
  ),
});

export type VerifyDependencies = typeof verifyDependenciesSchema.Type;

/** Why a value is not a valid `opengantry.verify-dependencies.v1` section, or null when it is. */
export function verifyDependenciesProblem(value: unknown): string | null {
  return firstProblems(verifyDependenciesSchema, value, "(section)");
}
