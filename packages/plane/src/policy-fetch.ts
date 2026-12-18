import fs from "node:fs";
import path from "node:path";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { gitRun } from "#git/git.js";
import { GantryUserError } from "#core/user-error.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { REL_POLICY_POINTER_YAML } from "#core/constants.js";
import { readLawFileAt, repoAbs } from "#git/repo-text.js";
import { sha256File } from "./digests.js";
import { policyPointerState } from "./policy-resolve.js";
import { LAW_FILES, lawFileToYaml } from "#core/law-file.js";
import { cachedBundlePath, parseOrgPolicyBundle } from "./policy-bundle.js";
import type { PolicyPointer } from "./policy-types.js";

export interface PolicyPullResult {
  pointer: PolicyPointer;
  cache_path: string;
  bundle_sha256: string;
  pinned_commit: string;
}

function verifySignedCommit(cloneRoot: string, commit: string, principals: string[]): void {
  if (principals.length === 0) return;
  const v = gitRun(cloneRoot, ["verify-commit", commit]);
  if (!v.ok) {
    throw new GantryUserError(
      GXT_ERROR.POLICY_SIGNATURE_INVALID,
      `policy commit ${commit} failed git verify-commit`,
      "sign the policy commit with a key listed in signers[]",
      1,
    );
  }
}

function writeCachedBundle(root: string, pointer: PolicyPointer, commit: string, body: string): string {
  const dest = cachedBundlePath(root, { ...pointer, pinned_commit: commit });
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, body);
  return dest;
}

/** Explicit network path (ADR-0026 / ADR-0042). Doctor and verify MUST NOT call this. */
export function pullOrgPolicy(root: string, workRoot?: string): PolicyPullResult {
  const file = readLawFileAt(root, "policy-pointer");
  if (!file) {
    throw new GantryUserError(
      GXT_ERROR.INVALID_ARGUMENT,
      `${REL_POLICY_POINTER_YAML} is missing`,
      "add a POLICY.pointer.yaml pin",
      2,
    );
  }
  const { pointer } = policyPointerState(file);
  if (!pointer.source.url.trim()) {
    throw new GantryUserError(GXT_ERROR.POLICY_UNPINNED, `${file.rel} source.url is empty`, undefined, 1);
  }
  const scratchParent = workRoot ?? path.join(root, ".gitagent", "tmp");
  fs.mkdirSync(scratchParent, { recursive: true });
  const scratch = fs.mkdtempSync(path.join(scratchParent, "policy-pull-"));
  try {
    const init = gitRun(scratch, ["init"]);
    if (!init.ok) {
      throw new GantryUserError(
        GXT_ERROR.POLICY_UNPINNED,
        `gantry policy pull: git init failed: ${init.stderr}`,
        undefined,
        1,
      );
    }
    const spec = pointer.pinned_commit.trim() || pointer.source.ref;
    const fetched = gitRun(scratch, ["fetch", "--depth", "1", pointer.source.url, spec]);
    if (!fetched.ok) {
      throw new GantryUserError(
        GXT_ERROR.POLICY_UNPINNED,
        `gantry policy pull: git fetch failed: ${fetched.stderr}`,
        undefined,
        1,
      );
    }
    const head = gitRun(scratch, ["rev-parse", "FETCH_HEAD"]);
    if (!head.ok || !head.stdout.trim()) {
      throw new GantryUserError(GXT_ERROR.POLICY_UNPINNED, "policy pull: cannot resolve FETCH_HEAD", undefined, 1);
    }
    const commit = pointer.pinned_commit.trim() || head.stdout.trim();
    const shown = gitRun(scratch, ["show", `FETCH_HEAD:${pointer.bundle_path}`]);
    if (!shown.ok) {
      throw new GantryUserError(
        GXT_ERROR.POLICY_DRIFT,
        `bundle_path ${pointer.bundle_path} missing in policy repo`,
        undefined,
        1,
      );
    }
    const bundle = parseOrgPolicyBundle(root, shown.stdout);
    const principals = (bundle.signers ?? []).map((s) => s.principal);
    verifySignedCommit(scratch, commit, principals);
    const dest = writeCachedBundle(root, pointer, commit, shown.stdout);
    const sha = runBridgeSync(sha256File(dest), bridgePlatform());
    const next: PolicyPointer = {
      ...pointer,
      pinned_commit: commit,
      bundle_sha256: sha,
    };
    // Written back in the form found: a 3.x JSON pointer stays JSON until gantry migrate policy-pointer runs.
    const body = file.kind === "json" ? `${JSON.stringify(next, null, 2)}\n` : lawFileToYaml(LAW_FILES["policy-pointer"], next);
    fs.writeFileSync(repoAbs(root, file.rel), body, "utf8");
    return {
      pointer: next,
      cache_path: dest,
      bundle_sha256: sha,
      pinned_commit: commit,
    };
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}
