/**
 * The receipt of `gantry npm ci` (`opengantry.dependency-install.v1`, issue #355 slice 4, ADR-0062 decision 5):
 * the inputs digests it checked, the slice-3 admission section it required, the npm version, the per-package outcome,
 * the lifecycle scripts refused or run, and the enforcement label. Strict: an unknown key is refused. `prevention`,
 * `preventive_capability` and `direct_installers_blocked` are fixed values, so claiming prevention needs a new
 * schema version, not a different value.
 */
import { Schema } from "effect";
import { firstProblems } from "./issues.js";
import { verifyDependenciesSchema } from "./verify-dependencies-schema.js";

const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/u));
const commit = Schema.String.check(Schema.isPattern(/^[0-9a-f]{40}([0-9a-f]{24})?$/u));
const code = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_]*$/u));
const installScript = Schema.Literals(["install", "postinstall", "preinstall"]);

export const dependencyInstallSchema = Schema.Struct({
  schema: Schema.Literal("opengantry.dependency-install.v1"),
  outcome: Schema.Literals(["installed", "refused"]),
  /** `audit` when the policy is in audit mode or a lifecycle script ran unconfined. */
  enforcement: Schema.Literals(["enforce", "audit"]),
  prevention: Schema.Literal(false),
  preventive_capability: Schema.Null,
  direct_installers_blocked: Schema.Literal(false),
  base: Schema.NullOr(commit),
  head: Schema.NullOr(commit),
  /** The repository-relative directory installed into (`.` is the root). */
  directory: Schema.String,
  lockfile: Schema.NullOr(Schema.String),
  inputs: Schema.NullOr(
    Schema.Struct({
      verify_yaml: sha256,
      policy_revision: sha256,
      lockfile: sha256,
      manifest: Schema.NullOr(sha256),
      approvals: sha256,
      allowed_signers: Schema.NullOr(sha256),
    }),
  ),
  npm: Schema.NullOr(Schema.Struct({ pinned: Schema.String, found: Schema.NullOr(Schema.String) })),
  admission: Schema.NullOr(verifyDependenciesSchema),
  packages: Schema.Array(
    Schema.Struct({
      location: Schema.String,
      name: Schema.String,
      version: Schema.String,
      integrity: Schema.String,
      outcome: Schema.Literals(["verified", "materialized", "skipped", "refused"]),
      install_scripts: Schema.Array(installScript),
    }),
  ),
  scripts: Schema.Array(
    Schema.Struct({
      location: Schema.String,
      scripts: Schema.Array(installScript),
      status: Schema.Literals(["refused", "ran", "failed"]),
    }),
  ),
  reasons: Schema.Array(
    Schema.Struct({
      code,
      severity: Schema.Literals(["fail", "hold", "info"]),
      location: Schema.NullOr(Schema.String),
      detail: Schema.String,
    }),
  ),
});

export type DependencyInstallReceiptSchema = typeof dependencyInstallSchema.Type;

/** Why a value is not a valid `opengantry.dependency-install.v1` receipt, or null when it is. */
export function dependencyInstallProblem(value: unknown): string | null {
  return firstProblems(dependencyInstallSchema, value, "(receipt)");
}
