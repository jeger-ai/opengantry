import { GXT_ERROR } from "./error-codes.js";
import { parseLawFileDocument, type LawFileSource } from "./law-file.js";
import { refusal } from "./refusal.js";
/**
 * `.gitagent/config.yaml` (ADR-0052 step 5c-i; the 3.x config.json is still read): the shape, its check and the tier resolvers are pure. Reading the file
 * stays with the loader (`packages/missions/src/gxt-config.ts`).
 */
/** A signing tier: `planner_signature` and `ledger.signature` (`receipt_signature` went in 4.0, ADR-0061). */
export type SignatureTier = "off" | "warn" | "require";
export type FlightTelemetryBodyMode = "hash_only" | "full";

export const SIGNATURE_TIERS: readonly SignatureTier[] = ["off", "warn", "require"];
export const FLIGHT_TELEMETRY_BODY_MODES: readonly FlightTelemetryBodyMode[] = ["hash_only", "full"];

export interface FlightTelemetryConfig {
  body_mode?: FlightTelemetryBodyMode;
}

export type LedgerMode = "off" | "local";
export const LEDGER_MODES: readonly LedgerMode[] = ["off", "local"];

export interface LedgerConfig {
  mode?: LedgerMode;
  signature?: SignatureTier;
  ref?: string;
}

/** The config file as parsed; `defensive_profile` is validated by the loader that knows the presets. */
export interface GxtConfigShape {
  planner_signature?: SignatureTier;
  /** Removed in 4.0 (ADR-0061): ignored, doctor warns. */
  receipt_signature?: unknown;
  flight_telemetry?: FlightTelemetryConfig;
  trusted_automation?: unknown;
  defensive_profile?: unknown;
  ledger?: LedgerConfig;
}

const VALUES: Readonly<Record<string, readonly string[]>> = {
  planner_signature: SIGNATURE_TIERS,
  "ledger.signature": SIGNATURE_TIERS,
  "ledger.mode": LEDGER_MODES,
  "flight_telemetry.body_mode": FLIGHT_TELEMETRY_BODY_MODES,
};
/** Every key a config may hold; the two removed ones are ignored as before (doctor names receipt_signature). */
const KEYS = new Set([...Object.keys(VALUES), "ledger", "ledger.ref", "flight_telemetry", "trusted_automation", "receipt_signature", "defensive_profile", "schema_version"]);

/** The first key or value nobody would read, so that a misspelled switch is not the same as `off`; null when there is none. */
function configProblem(doc: object, prefix = ""): string | null {
  for (const [name, value] of Object.entries(doc)) {
    const key = prefix + name;
    if (/^[_$]/.test(name)) continue; // a comment or $schema in a JSON config
    if (name.includes(".") || !KEYS.has(key)) return `unknown key ${key}`;
    if (value === null) continue;
    const allowed = VALUES[key];
    if (allowed && !allowed.includes(value as string)) return `${key} must be ${allowed.join(", ")} (got ${JSON.stringify(value)})`;
    if (key !== "ledger" && key !== "flight_telemetry") continue;
    const inner = typeof value === "object" && !Array.isArray(value) ? configProblem(value as object, `${key}.`) : `${key} must be a mapping`;
    if (inner) return inner;
  }
  return null;
}

/** The config from a law-file source; one that does not parse, or holds a key or value nobody reads, throws GXT_PARSE_ERROR. */
export function parseGxtConfigSource(source: LawFileSource): GxtConfigShape {
  const refuse = (why: string) => refusal(GXT_ERROR.PARSE_ERROR, `${source.rel}: ${why}`, { hint: `fix ${source.rel}: a switch that cannot be read is not off` });
  let doc: unknown;
  try {
    doc = parseLawFileDocument(source) ?? {};
  } catch (e) {
    throw refuse(e instanceof Error ? e.message : String(e));
  }
  const problem = typeof doc === "object" && !Array.isArray(doc) ? configProblem(doc as object) : "the config must be a mapping";
  if (problem) throw refuse(problem);
  return doc as GxtConfigShape;
}

export const resolvePlannerSignatureTier = (config: GxtConfigShape): SignatureTier => config.planner_signature ?? "off";
export const resolveFlightTelemetryBodyMode = (config: GxtConfigShape): FlightTelemetryBodyMode => config.flight_telemetry?.body_mode ?? "hash_only";
export const resolveLedgerSignatureTier = (config: GxtConfigShape): SignatureTier => config.ledger?.signature ?? "off";
/** `ledger.mode`, off when unset (presets no longer imply one; ADR-0052 A10). */
export const resolveLedgerMode = (config: GxtConfigShape): LedgerMode => config.ledger?.mode ?? "off";
