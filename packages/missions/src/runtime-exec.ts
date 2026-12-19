import crypto from "node:crypto";
import { Cause, Effect } from "effect";
import type { FsService, GitService, ProcService } from "#git/services.js";
import path from "node:path";
import { errorMessage } from "#core/user-error.js";
import { scanContractImports } from "./contract/contract-scan.js";
import type { ContractImportViolation, EffectiveScope } from "#core/contract-types.js";
import { writeAgentErrorPayload } from "./error-payloads.js";
import { buildForbiddenBaseline, detectForbiddenViolations, type ForbiddenViolation } from "./forbidden-scan.js";
import { createTelemetryWriter } from "./telemetry-log.js";
import { resolvedRuntimeEnvToJsonPayload, resolveRuntimeEnv } from "./runtime-env.js";
import { captureProcess, hashProcessChunk } from "./runtime-exec-process.js";
import { loadGxtConfig } from "./gxt-config.js";
import { resolveFlightTelemetryBodyMode } from "#core/config.js";
import type { Workspace } from "./workspace.js";

export interface RuntimeExecResult {
  status:
    | "success"
    | "worker_failed"
    | "forbidden_zone_violation"
    | "contract_violation"
    | "runtime_error"
    | "timeout";
  exitCode: number;
  workerExitCode: number | null;
  workerSignal: NodeJS.Signals | null;
  violations: ForbiddenViolation[];
  /** Import-site violations against the mission contract (post-worker scan). */
  contractViolations: ContractImportViolation[];
  executorLogPath: string;
  flightId: string;
}

function emptyWorkerCommandResult(): RuntimeExecResult {
  return {
    status: "runtime_error",
    exitCode: 2,
    workerExitCode: null,
    workerSignal: null,
    violations: [],
    contractViolations: [],
    executorLogPath: "",
    flightId: "",
  };
}

function buildRuntimeExecResult(input: {
  violations: ForbiddenViolation[];
  contractViolations: ContractImportViolation[];
  timedOut: boolean;
  exitCode: number | null;
  exitSignal: NodeJS.Signals | null;
  executorLogPath: string;
  flightId: string;
}): RuntimeExecResult {
  const base = {
    workerExitCode: input.exitCode,
    workerSignal: input.exitSignal,
    violations: input.violations,
    contractViolations: input.contractViolations,
    executorLogPath: input.executorLogPath,
    flightId: input.flightId,
  };

  if (input.violations.length > 0) {
    return { ...base, status: "forbidden_zone_violation", exitCode: 3 };
  }
  if (base.contractViolations.length > 0) {
    return { ...base, status: "contract_violation", exitCode: 3 };
  }
  if (input.timedOut) {
    return { ...base, status: "timeout", exitCode: 124 };
  }
  if (input.exitCode !== 0) {
    return { ...base, status: "worker_failed", exitCode: 1 };
  }
  return { ...base, status: "success", exitCode: 0 };
}

function runtimeErrorResult(
  executorLogPath: string,
  flightId: string,
): RuntimeExecResult {
  return {
    status: "runtime_error",
    exitCode: 2,
    workerExitCode: null,
    workerSignal: null,
    violations: [],
    contractViolations: [],
    executorLogPath,
    flightId,
  };
}

type TelemetryWriter = ReturnType<typeof createTelemetryWriter>;

interface WorkerCaptureResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

function captureWorkerProcess(input: {
  command: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  streamOutput: boolean;
  timeoutMs?: number;
  writer: TelemetryWriter;
  telemetryBodyMode?: "hash_only" | "full";
}): Effect.Effect<WorkerCaptureResult, never, ProcService> {
  const includeStreamBodies = input.telemetryBodyMode === "full";
  return captureProcess({
    command: input.command,
    argv: input.argv,
    cwd: input.cwd,
    env: input.env,
    streamOutput: input.streamOutput,
    ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
    onSpawn: (pid) => {
      input.writer.logEvent({
        type: "proc_spawn",
        pid,
        cwd: input.cwd,
        command: input.command,
        argv: input.argv,
      });
    },
    onChunk: (stream, chunk, seq) => {
      const event: Record<string, unknown> = {
        type: "stream",
        stream,
        seq,
        chunk_sha256: hashProcessChunk(chunk),
        bytes: chunk.byteLength,
      };
      if (includeStreamBodies) {
        event.chunk_b64 = chunk.toString("base64");
      }
      input.writer.logEvent(event);
    },
    onRuntimeError: (message, errno) => {
      input.writer.logEvent({
        type: "runtime_error",
        message,
        errno,
      });
    },
  });
}

interface RuntimeExecOptions {
  mission: string;
  workerCommand: string[];
  cwd?: string;
  executorLog?: string;
  append?: boolean;
  timeoutMs?: number;
  streamOutput?: boolean;
}

function randomFlightId(): string {
  return crypto.randomUUID();
}

function parseJoinedLines(s: string): string[] {
  return s
    .split("\n")
    .map((x) => x.trim())
    .filter((x) => x.length > 0);
}

/** Contract import scan runs only for missions that sealed a contract block. */
function scanContractAfterWorker(repoRoot: string, scope: EffectiveScope, writer: TelemetryWriter): Effect.Effect<ContractImportViolation[], unknown, FsService | GitService> {
  if (!scope.hasContract) return Effect.succeed([]);
  return Effect.tap(scanContractImports(repoRoot, scope), (violations) =>
    Effect.sync(() => writer.logEvent({ type: "contract_scan", violations, violation_count: violations.length })),
  );
}

function chooseWorkingDirectory(repoRoot: string, cwd?: string): string {
  if (!cwd?.trim()) return repoRoot;
  return path.resolve(repoRoot, cwd);
}

function logFlightEnd(
  writer: ReturnType<typeof createTelemetryWriter>,
  result: RuntimeExecResult,
  violationCount: number,
): void {
  writer.logEvent({
    type: "flight_end",
    status: result.status,
    exit_code: result.exitCode,
    worker_exit_code: result.workerExitCode,
    worker_signal: result.workerSignal,
    violation_count: violationCount,
  });
  writer.close();
}

function beginRuntimeFlight(
  workspace: Workspace,
  options: RuntimeExecOptions,
): {
  resolved: ReturnType<typeof resolveRuntimeEnv>;
  envPayload: Record<string, string>;
  repoRoot: string;
  forbiddenZones: string[];
  executorLogPath: string;
  cwd: string;
  flightId: string;
  streamOutput: boolean;
  baseline: ReturnType<typeof buildForbiddenBaseline>;
  writer: ReturnType<typeof createTelemetryWriter>;
  telemetryBodyMode: "hash_only" | "full";
} {
  const resolved = resolveRuntimeEnv(workspace, options.mission);
  const envPayload = resolvedRuntimeEnvToJsonPayload(resolved);
  const repoRoot = resolved.repo_root;
  const telemetryBodyMode = resolveFlightTelemetryBodyMode(loadGxtConfig(repoRoot));
  const forbiddenZones = parseJoinedLines(resolved.forbidden_zones_joined);
  const executorLogPath = options.executorLog
    ? path.resolve(repoRoot, options.executorLog)
    : resolved.executor_log;
  const cwd = chooseWorkingDirectory(repoRoot, options.cwd);
  const flightId = randomFlightId();
  const streamOutput = options.streamOutput !== false;
  const baseline = buildForbiddenBaseline(repoRoot, forbiddenZones);
  const writer = createTelemetryWriter(
    executorLogPath,
    {
      flight_id: flightId,
      msn_id: resolved.msn_id,
      mission_file: resolved.mission_file,
      skill_key: resolved.skill_key,
      worker_command: options.workerCommand,
    },
    options.append === true,
  );
  writer.logEvent({
    type: "flight_start",
    repo_root: repoRoot,
    skill_key: resolved.skill_key,
    executor_log: executorLogPath,
    worker_command: options.workerCommand,
    forbidden_zones: forbiddenZones,
  });
  return {
    resolved,
    envPayload,
    repoRoot,
    forbiddenZones,
    executorLogPath,
    cwd,
    flightId,
    streamOutput,
    baseline,
    writer,
    telemetryBodyMode,
  };
}

/** One worker run under the mission's runtime env (MSN-0456: an Effect; any failure is the runtime_error result). */
export function runRuntimeExec(
  workspace: Workspace,
  options: RuntimeExecOptions,
): Effect.Effect<RuntimeExecResult, never, ProcService | FsService | GitService> {
  if (options.workerCommand.length === 0) {
    return Effect.succeed(emptyWorkerCommandResult());
  }
  return Effect.suspend(() => {
    const flight = beginRuntimeFlight(workspace, options);
    return workerFlight(flight, options).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unexpected failure is the runtime_error result, as the catch was
      Effect.catchCause((cause) =>
        Effect.sync(() => {
          flight.writer.logEvent({
            type: "runtime_error",
            message: errorMessage(Cause.squash(cause)),
          });
          const errorResult = runtimeErrorResult(flight.executorLogPath, flight.flightId);
          logFlightEnd(flight.writer, errorResult, 0);
          writeAgentErrorPayload(flight.repoRoot, flight.resolved, errorResult);
          return errorResult;
        }),
      ),
    );
  });
}

function workerFlight(flight: ReturnType<typeof beginRuntimeFlight>, options: RuntimeExecOptions): Effect.Effect<RuntimeExecResult, unknown, ProcService | FsService | GitService> {
  const { resolved, envPayload, repoRoot, forbiddenZones, executorLogPath, cwd, flightId, streamOutput, baseline, writer, telemetryBodyMode } = flight;
  const timeoutMs = options.timeoutMs;
  const [cmd, ...argv] = options.workerCommand;
  return Effect.gen(function* () {
    const exit = yield* captureWorkerProcess({
      command: cmd!,
      argv,
      cwd,
      env: { ...process.env, ...envPayload, GANTRY_EXECUTOR_LOG: executorLogPath },
      streamOutput,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      writer,
      telemetryBodyMode,
    });
    const violations = yield* Effect.sync(() => {
      if (exit.timedOut) {
        writer.logEvent({ type: "timeout_kill", timeout_ms: timeoutMs ?? null });
      }
      writer.logEvent({ type: "proc_exit", code: exit.code, signal: exit.signal, timed_out: exit.timedOut });
      const found = detectForbiddenViolations(baseline, forbiddenZones);
      writer.logEvent({ type: "forbidden_scan", violations: found, violation_count: found.length });
      return found;
    });
    const contractViolations = yield* scanContractAfterWorker(repoRoot, resolved.scope, writer);
    return yield* Effect.sync(() => {
      const result = buildRuntimeExecResult({
        violations,
        contractViolations,
        timedOut: exit.timedOut,
        exitCode: exit.code,
        exitSignal: exit.signal,
        executorLogPath,
        flightId,
      });
      logFlightEnd(writer, result, violations.length + contractViolations.length);
      if (result.exitCode !== 0) {
        writeAgentErrorPayload(repoRoot, resolved, result);
      }
      return result;
    });
  });
}
