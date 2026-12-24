import { Effect } from "effect";
import { reportLedger } from "../output/cli-io.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { pullOrgPolicy } from "#plane/policy-fetch.js";
import { configFloorViolations, orgPolicySnapshot, resolveOrgPolicyOrThrow } from "#plane/policy-resolve.js";
import { loadGxtConfigEffect, localConfigFloorEffect } from "#missions/gxt-config.js";
import { appendLedgerIfEnabled } from "#missions/ledger/ledger-append.js";
import { msnIdOrDefault } from "#core/mission-types.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";
import { expectedDigestDrift } from "#plane/digests.js";
import { refusal } from "#core/refusal.js";
import { GXT_ERROR } from "#core/error-codes.js";

export const runPolicyPull = (opts: { json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      yield* loadGxtConfigEffect(root); // before the pin changes: it says whether the ledger must record it
      const result = yield* pullOrgPolicy(root);
      reportLedger(yield* appendLedgerIfEnabled(root, "policy_pin", msnIdOrDefault(undefined), {
        policy_id: result.pointer.bundle_sha256,
        bundle_sha256: result.bundle_sha256,
        pinned_commit: result.pinned_commit,
      }));
      return {
        json: { status: "ok", ...result },
        human: `gantry policy pull: pinned ${result.pinned_commit} sha=${result.bundle_sha256.slice(0, 12)}`,
      };
    }),
  );

export const runPolicyStatus = (opts: { json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const resolved = yield* resolveOrgPolicyOrThrow(root);
      const effective = orgPolicySnapshot(resolved);
      return {
        json: { status: "ok", effective },
        human: effective.present
          ? `gantry policy status: ${effective.bundle?.policy_id}@${effective.bundle?.version}`
          : "gantry policy status: no org policy pin",
      };
    }),
  );

export const runPolicyDiff = (opts: { json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const resolved = yield* resolveOrgPolicyOrThrow(root);
      const effective = orgPolicySnapshot(resolved);
      const drift = yield* expectedDigestDrift(root, effective.bundle?.expected_digests);
      if (drift.length > 0) return yield* refusal(GXT_ERROR.POLICY_DRIFT, drift.join("; "), { exitCode: 1 });
      const violations = configFloorViolations(effective.bundle?.config_floor ?? {}, yield* localConfigFloorEffect(root));
      return {
        json: { status: "ok", violations, effective },
        human:
          violations.length === 0
            ? "gantry policy diff: local meets org floor"
            : violations.map((v) => `gantry policy diff: ${v}`),
      };
    }),
  );
