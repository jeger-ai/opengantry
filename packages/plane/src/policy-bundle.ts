// MSN-0447 (#400 S3.1b): the org policy bundle over FsService. A bad, missing or drifted bundle refuses with today's
// GXT codes and messages.
import path from "node:path";
import { Effect } from "effect";
import YAML from "yaml";
import { formatSchemaProblems, orgPolicySchema, schemaProblems } from "#core/schemas/index.js";
import { REL_POLICY_CACHE } from "#core/constants.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { type RefusalOf, refusal } from "#core/refusal.js";
import { type FsError, FsService } from "#git/services.js";
import { sha256File } from "./digests.js";
import type { OrgPolicyBundle, PolicyPointer } from "./policy-types.js";

type Drift = RefusalOf<typeof GXT_ERROR.POLICY_DRIFT>;
type Unpinned = RefusalOf<typeof GXT_ERROR.POLICY_UNPINNED>;

export function policyCacheDir(root: string, commit: string): string {
  return path.join(root, REL_POLICY_CACHE, commit.trim());
}

export function cachedBundlePath(root: string, pointer: PolicyPointer): string {
  return path.join(policyCacheDir(root, pointer.pinned_commit), pointer.bundle_path);
}

/** A commit id written in full: a branch name or a short id is no pin. */
export const FULL_COMMIT = /^[0-9a-f]{40,64}$/i;

const REMOVED_IN_4_0 = ["producers", "kpi_thresholds", "config_floor.receipt_signature"];

function hasKeyPath(data: unknown, dotted: string): boolean {
  let cur = data;
  for (const k of dotted.split(".")) {
    if (cur === null || typeof cur !== "object" || !(k in cur)) return false;
    cur = (cur as Record<string, unknown>)[k];
  }
  return true;
}

export function parseOrgPolicyBundle(_root: string, raw: string): Effect.Effect<OrgPolicyBundle, Drift> {
  return Effect.suspend(() => {
    // A YAML syntax error stays a plain error (a defect), as it was thrown in 4.x.
    const data = YAML.parse(raw) as unknown;
    // ADR-0061: a bundle that still names a removed key must not pass with it silently dropped.
    const removed = REMOVED_IN_4_0.filter((dotted) => hasKeyPath(data, dotted));
    if (removed.length > 0) {
      return Effect.fail(
        refusal(GXT_ERROR.POLICY_DRIFT, `org policy bundle: ${removed.join(" and ")} ${removed.length === 1 ? "was" : "were"} removed in 4.0 (ADR-0061)`, {
          hint: "remove them from the bundle; a KPI producer belongs in a gate command or a verify contract check, and the committed run record replaced the signed receipt",
        }),
      );
    }
    const problems = schemaProblems(orgPolicySchema, data);
    if (problems !== null) return Effect.fail(refusal(GXT_ERROR.POLICY_DRIFT, `org policy bundle: ${formatSchemaProblems(problems)}`));
    return Effect.succeed(data as OrgPolicyBundle);
  });
}

export function loadCachedBundle(root: string, pointer: PolicyPointer): Effect.Effect<OrgPolicyBundle, Drift | Unpinned | FsError, FsService> {
  return Effect.gen(function* () {
    const missing = !pointer.source.url.trim() ? "source.url" : !FULL_COMMIT.test(pointer.pinned_commit.trim()) ? "a full commit id in pinned_commit" : !pointer.bundle_sha256.trim() ? "bundle_sha256" : null;
    if (missing) return yield* Effect.fail(refusal(GXT_ERROR.POLICY_UNPINNED, `the policy pointer is present but unpinned (it needs ${missing})`, { hint: "gantry policy pull" }));
    const abs = cachedBundlePath(root, pointer);
    const actual = yield* sha256File(abs).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: NotFound is a service failure, not a refusal; a missing cache is the POLICY_UNPINNED refusal, as in 4.x
      Effect.catchTag("NotFound", () => Effect.fail(refusal(GXT_ERROR.POLICY_UNPINNED, `policy cache missing: ${path.relative(root, abs)}`, { hint: "gantry policy pull" }))),
    );
    if (actual !== pointer.bundle_sha256) {
      return yield* Effect.fail(refusal(GXT_ERROR.POLICY_DRIFT, `policy bundle sha drift (pointer ${pointer.bundle_sha256}, cache ${actual})`, { hint: "gantry policy pull" }));
    }
    const fs = yield* FsService;
    return yield* parseOrgPolicyBundle(root, yield* fs.readText(abs));
  });
}
