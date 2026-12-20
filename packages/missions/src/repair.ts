import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";
import { exists } from "./git-io.js";

/** Create an empty EXECUTOR_LOG.md when there is none (MSN-0462: an Effect over FsService). */
export function ensureExecutorLogExists(executorLogPath: string): Effect.Effect<void, FsError, FsService> {
  return Effect.gen(function* () {
    if (!(yield* exists(executorLogPath))) yield* (yield* FsService).writeAtomic(executorLogPath, "");
  });
}

/** Structured import-layer gate report (`gantry arch check --json`). */
interface ImportLayerViolation {
  file: string;
  rule_id: string;
  module_specifier: string;
  bindings: string[];
  line: number;
  column: number;
}

interface ImportLayerGateReport {
  schema_version: number;
  ok: boolean;
  violations: ImportLayerViolation[];
}

function isViolationRecord(v: unknown): v is ImportLayerViolation {
  if (typeof v !== "object" || v === null) return false;
  const o = v as Record<string, unknown>;
  return (
    typeof o.file === "string" &&
    typeof o.rule_id === "string" &&
    typeof o.module_specifier === "string" &&
    Array.isArray(o.bindings) &&
    typeof o.line === "number" &&
    typeof o.column === "number"
  );
}

/** Parse versioned JSON gate output; null when not a valid import-layer report. */
export function parseImportLayerGateJson(text: string): ImportLayerGateReport | null {
  const trimmed = text.trim();
  if (!trimmed.startsWith("{")) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed) as unknown;
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const o = parsed as Record<string, unknown>;
  if (o.schema_version !== 1) return null;
  if (typeof o.ok !== "boolean") return null;
  if (!Array.isArray(o.violations)) return null;
  if (!o.violations.every(isViolationRecord)) return null;
  return {
    schema_version: 1,
    ok: o.ok,
    violations: o.violations,
  };
}

export function gateOutputIndicatesImportLayer(text: string): boolean {
  const report = parseImportLayerGateJson(text);
  return report !== null && report.ok === false && report.violations.length > 0;
}

/** Extract import-layer report from gate stdout/stderr (prefer stdout). */
export function extractImportLayerGateReport(gateStdout: string, gateStderr: string): ImportLayerGateReport | null {
  return parseImportLayerGateJson(gateStdout) ?? parseImportLayerGateJson(gateStderr);
}
