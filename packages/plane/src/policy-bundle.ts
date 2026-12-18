import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import { formatSchemaProblems, orgPolicySchema, schemaProblems } from "#core/schemas/index.js";
import { REL_POLICY_CACHE } from "#core/constants.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { GantryUserError } from "#core/user-error.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { sha256File } from "./digests.js";
import type { OrgPolicyBundle, PolicyPointer } from "./policy-types.js";

export function policyCacheDir(root: string, commit: string): string {
  return path.join(root, REL_POLICY_CACHE, commit.trim());
}

export function cachedBundlePath(root: string, pointer: PolicyPointer): string {
  return path.join(policyCacheDir(root, pointer.pinned_commit), pointer.bundle_path);
}

const REMOVED_IN_4_0 = ["producers", "kpi_thresholds", "config_floor.receipt_signature"];

function hasKeyPath(data: unknown, dotted: string): boolean {
  let cur = data;
  for (const k of dotted.split(".")) {
    if (cur === null || typeof cur !== "object" || !(k in cur)) return false;
    cur = (cur as Record<string, unknown>)[k];
  }
  return true;
}

export function parseOrgPolicyBundle(_root: string, raw: string): OrgPolicyBundle {
  const data = YAML.parse(raw) as unknown;
  // ADR-0061: a bundle that still names a removed key must not pass with it silently dropped.
  const removed = REMOVED_IN_4_0.filter((dotted) => hasKeyPath(data, dotted));
  if (removed.length > 0) {
    throw new GantryUserError(
      GXT_ERROR.POLICY_DRIFT,
      `org policy bundle: ${removed.join(" and ")} ${removed.length === 1 ? "was" : "were"} removed in 4.0 (ADR-0061)`,
      "remove them from the bundle; a KPI producer belongs in a gate command or a verify contract check, and the committed run record replaced the signed receipt",
      1,
    );
  }
  const problems = schemaProblems(orgPolicySchema, data);
  if (problems !== null) {
    throw new GantryUserError(GXT_ERROR.POLICY_DRIFT, `org policy bundle: ${formatSchemaProblems(problems)}`, undefined, 1);
  }
  return data as OrgPolicyBundle;
}

export function loadCachedBundle(root: string, pointer: PolicyPointer): OrgPolicyBundle {
  if (!pointer.pinned_commit.trim() || !pointer.bundle_sha256.trim()) {
    throw new GantryUserError(
      GXT_ERROR.POLICY_UNPINNED,
      "the policy pointer is present but unpinned (empty pinned_commit or bundle_sha256)",
      "gantry policy pull",
      1,
    );
  }
  const abs = cachedBundlePath(root, pointer);
  if (!fs.existsSync(abs)) {
    throw new GantryUserError(
      GXT_ERROR.POLICY_UNPINNED,
      `policy cache missing: ${path.relative(root, abs)}`,
      "gantry policy pull",
      1,
    );
  }
  const actual = runBridgeSync(sha256File(abs), bridgePlatform());
  if (actual !== pointer.bundle_sha256) {
    throw new GantryUserError(
      GXT_ERROR.POLICY_DRIFT,
      `policy bundle sha drift (pointer ${pointer.bundle_sha256}, cache ${actual})`,
      "gantry policy pull",
      1,
    );
  }
  return parseOrgPolicyBundle(root, fs.readFileSync(abs, "utf8"));
}
