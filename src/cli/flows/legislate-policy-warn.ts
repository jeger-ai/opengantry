import { Effect } from "effect";
import { logWarn } from "../output/cli-io.js";
import type { Refusal } from "#core/refusal.js";
import type { FsError, FsService } from "#git/services.js";
import { configFloorViolations, resolveOrgPolicy } from "#plane/policy-resolve.js";
import { localConfigFloorEffect } from "#missions/gxt-config.js";

/** Warn-only: a draft that would violate the org floor is still written (ADR-0042). */
export function warnLegislatePolicyFloor(root: string): Effect.Effect<void, FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const resolved = yield* resolveOrgPolicy(root);
    if (!resolved.ok) {
      logWarn(`legislate: org policy preflight warning — ${resolved.message}`);
      return;
    }
    if (!resolved.present) return;
    for (const v of configFloorViolations(resolved.bundle?.config_floor ?? {}, yield* localConfigFloorEffect(root))) {
      logWarn(`legislate: org policy floor warning — ${v}`);
    }
  });
}
