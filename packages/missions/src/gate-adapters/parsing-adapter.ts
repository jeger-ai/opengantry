import { Effect } from "effect";
import { findingsFromRun, type AdapterParseResult } from "./adapter-findings.js";
import type { TypedGateAdapterId } from "#core/gate-adapter.js";
import type { GateExecAdapter } from "./gate-adapter-types.js";
import { spawnGateStreaming } from "./spawn-stream-core.js";

export function parsingAdapter(
  toolId: TypedGateAdapterId,
  parse: (stdout: string) => AdapterParseResult,
): GateExecAdapter {
  return (command, ctx) =>
    Effect.map(spawnGateStreaming(command, ctx, { captureStdout: true }), (run) => ({
      exitCode: run.exitCode,
      adapter_id: toolId,
      findings: findingsFromRun(toolId, ctx, run, parse),
    }));
}
