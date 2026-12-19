import { Effect } from "effect";
import { findingsFromRun } from "./adapter-findings.js";
import type { GateExecAdapter } from "./gate-adapter-types.js";
import { spawnGateStreaming } from "./spawn-stream-core.js";

/** Exit code + optional success substring; one coarse finding on failure. */
export const genericSpawnAdapter: GateExecAdapter = (command, ctx) =>
  Effect.map(spawnGateStreaming(command, ctx), (run) => ({
    exitCode: run.exitCode,
    adapter_id: "generic",
    findings: findingsFromRun("generic", ctx, run),
  }));
