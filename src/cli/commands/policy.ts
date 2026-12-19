import { reportLedger } from "../output/cli-io.js";
import { loadWorkspace } from "#missions/workspace.js";
import { pullOrgPolicy } from "#plane/policy-fetch.js";
import { configFloorViolations, orgPolicySnapshot, resolveOrgPolicyOrThrow } from "#plane/policy-resolve.js";
import { localConfigFloor } from "#missions/gxt-config.js";
import { appendLedgerIfEnabled } from "#missions/ledger/ledger-append.js";
import { msnIdOrDefault } from "#core/mission-types.js";
import { runUserCommand } from "../output/command-boundary.js";
import { expectedDigestDrift } from "#plane/digests.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { GantryUserError } from "#core/user-error.js";
import { GXT_ERROR } from "#core/error-codes.js";

export function runPolicyPull(opts: { json?: boolean }): void {
  runUserCommand({ json: opts.json }, () => {
    const { root } = loadWorkspace();
    const result = runBridgeSync(pullOrgPolicy(root), bridgePlatform());
    reportLedger(runBridgeSync(appendLedgerIfEnabled(root, "policy_pin", msnIdOrDefault(undefined), {
      policy_id: result.pointer.bundle_sha256,
      bundle_sha256: result.bundle_sha256,
      pinned_commit: result.pinned_commit,
    }), bridgePlatform()));
    return {
      json: { status: "ok", ...result },
      human: `gantry policy pull: pinned ${result.pinned_commit} sha=${result.bundle_sha256.slice(0, 12)}`,
    };
  });
}

export function runPolicyStatus(opts: { json?: boolean }): void {
  runUserCommand({ json: opts.json }, () => {
    const { root } = loadWorkspace();
    const resolved = runBridgeSync(resolveOrgPolicyOrThrow(root), bridgePlatform());
    const effective = orgPolicySnapshot(resolved);
    return {
      json: { status: "ok", effective },
      human: effective.present
        ? `gantry policy status: ${effective.bundle?.policy_id}@${effective.bundle?.version}`
        : "gantry policy status: no org policy pin",
    };
  });
}

export function runPolicyDiff(opts: { json?: boolean }): void {
  runUserCommand({ json: opts.json }, () => {
    const { root } = loadWorkspace();
    const resolved = runBridgeSync(resolveOrgPolicyOrThrow(root), bridgePlatform());
    const effective = orgPolicySnapshot(resolved);
    const drift = runBridgeSync(expectedDigestDrift(root, effective.bundle?.expected_digests), bridgePlatform());
    if (drift.length > 0) throw new GantryUserError(GXT_ERROR.POLICY_DRIFT, drift.join("; "), undefined, 1);
    const violations = configFloorViolations(effective.bundle?.config_floor ?? {}, localConfigFloor(root));
    return {
      json: { status: "ok", violations, effective },
      human:
        violations.length === 0
          ? "gantry policy diff: local meets org floor"
          : violations.map((v) => `gantry policy diff: ${v}`),
    };
  });
}
