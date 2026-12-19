import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { formatSchemaProblems, missionSchema, schemaProblems } from "#core/schemas/index.js";

/** The KPI gate's mission keys (removed in 4.0, ADR-0061). */
const REMOVED_KEYS = ["kpi_gate", "llm_verifiers", "aggregators"] as const;

/** Validate a parsed YAML mission document against the mission schema (ADR-0052 A6 as amended by ADR-0064: Effect Schema in core). */
type MissionSchemaRefusal = RefusalOf<typeof GXT_ERROR.MISSION_SCHEMA_INVALID>;
/** A mission schema refusal (exit 2, as the other schema refusals; MSN-0458 owner decision); the message keeps its code prefix. */
export const schemaInvalid = (message: string): Effect.Effect<never, MissionSchemaRefusal> =>
  Effect.fail(refusal(GXT_ERROR.MISSION_SCHEMA_INVALID, message, { exitCode: EXIT_CODE.USAGE }));

export function assertMissionSchemaValid(_root: string, data: unknown, filePath: string): Effect.Effect<void, MissionSchemaRefusal> {
  // ADR-0061: a mission that still asks for the KPI gate must not pass with it silently dropped.
  const removed = REMOVED_KEYS.filter((k) => data !== null && typeof data === "object" && k in data);
  if (removed.length > 0) {
    return schemaInvalid(
      `${GXT_ERROR.MISSION_SCHEMA_INVALID}: gantry mission: ${filePath}: ${removed.join(", ")} ${removed.length === 1 ? "was" : "were"} removed in 4.0 (ADR-0061); run the producer as the gate_command or a verify contract check instead`,
    );
  }
  const deps = data !== null && typeof data === "object" && "depends_on" in data ? data.depends_on : undefined;
  if (Array.isArray(deps) && deps.some((d: unknown) => d !== null && typeof d === "object" && "expected_repository_hash" in d)) {
    return schemaInvalid(
      `${GXT_ERROR.MISSION_SCHEMA_INVALID}: gantry mission: ${filePath}: depends_on[].expected_repository_hash was removed in 4.0 (ADR-0061); fetch access to the dependency's ledger is the same-org proof`,
    );
  }
  const problems = schemaProblems(missionSchema, data);
  if (problems === null) return Effect.void;
  return schemaInvalid(
    `${GXT_ERROR.MISSION_SCHEMA_INVALID}: gantry mission: ${filePath}: schema validation failed: ${formatSchemaProblems(problems)}`,
  );
}
