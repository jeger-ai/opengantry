// The config shape and resolvers live in packages/core; this reads the file (ADR-0047 dual-read since MSN-0302).
import { parseGxtConfigSource, resolveFlightTelemetryBodyMode, resolveLedgerMode, resolveLedgerSignatureTier, resolvePlannerSignatureTier, type GxtConfigShape } from "#core/config.js";
import type { PolicyConfigFloor } from "#plane/policy-types.js";
import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { readLawFileAtEffect } from "#git/repo-text.js";
import type { FsError, FsService } from "#git/services.js";

/** `.gitagent/config.yaml` (or the 3.x config.json) as loaded. A `defensive_profile` block is ignored (ADR-0052 A10). */
export type GxtConfig = GxtConfigShape;

/** The config as loaded; an absent file is `{}`, an invalid one the parser's own error (MSN-0461: the Effect form). */
export function loadGxtConfigEffect(root: string): Effect.Effect<GxtConfig, FsError | Refusal, FsService> {
  return Effect.flatMap(readLawFileAtEffect(root, "config"), (source) => (source ? Effect.sync(() => parseGxtConfigSource(source)) : Effect.succeed({})));
}

/** The sync form stays for unported callers until S5/S6 (owner decision, MSN-0461). */
export function loadGxtConfig(root: string): GxtConfig {
  return runBridgeSync(loadGxtConfigEffect(root), bridgePlatform());
}

/** The local config as the floor the org policy tightens (plane compares it with `configFloorViolations`). */
export function localConfigFloorEffect(root: string): Effect.Effect<PolicyConfigFloor, FsError | Refusal, FsService> {
  return Effect.map(loadGxtConfigEffect(root), floorOf);
}

/** The sync form stays for the unported policy command and legislate warning (MSN-0464). */
export function localConfigFloor(root: string): PolicyConfigFloor {
  return floorOf(loadGxtConfig(root));
}

function floorOf(config: GxtConfig): PolicyConfigFloor {
  return {
    planner_signature: resolvePlannerSignatureTier(config),
    ledger_signature: resolveLedgerSignatureTier(config),
    ledger_mode: resolveLedgerMode(config),
    flight_telemetry: { body_mode: resolveFlightTelemetryBodyMode(config) },
    break_glass: { require_ledger_entry: resolveLedgerMode(config) === "local" },
  };
}
