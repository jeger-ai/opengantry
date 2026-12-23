// The config shape and resolvers live in packages/core; this reads the file (ADR-0047 dual-read since MSN-0302).
import { parseGxtConfigSource, resolveFlightTelemetryBodyMode, resolveLedgerMode, resolveLedgerSignatureTier, resolvePlannerSignatureTier, type GxtConfigShape } from "#core/config.js";
import type { PolicyConfigFloor } from "#plane/policy-types.js";
import { Effect } from "effect";
import type { Refusal } from "#core/refusal.js";
import { readLawFileAtEffect } from "#git/repo-text.js";
import type { FsError, FsService } from "#git/services.js";

/** `.gitagent/config.yaml` (or the 3.x config.json) as loaded. A `defensive_profile` block is ignored (ADR-0052 A10). */
export type GxtConfig = GxtConfigShape;

/** The config as loaded; an absent file is `{}`, one with a typo is refused (GXT_PARSE_ERROR), never read as off (MSN-0511). */
export function loadGxtConfigEffect(root: string): Effect.Effect<GxtConfig, FsError | Refusal, FsService> {
  return Effect.flatMap(readLawFileAtEffect(root, "config"), (source) => (source ? Effect.try({ try: () => parseGxtConfigSource(source), catch: (e) => e as Refusal }) : Effect.succeed({})));
}

/** The local config as the floor the org policy tightens (plane compares it with `configFloorViolations`). */
export function localConfigFloorEffect(root: string): Effect.Effect<PolicyConfigFloor, FsError | Refusal, FsService> {
  return Effect.map(loadGxtConfigEffect(root), floorOf);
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
