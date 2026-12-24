import crypto from "node:crypto";
import { Cause, Effect, type Scope } from "effect";
import type { Refusal } from "#core/refusal.js";
import type { FsError, FsService, GitService, ProcService } from "#git/services.js";
import path from "node:path";
import { toPosixRel } from "#core/posix-path.js";
import { errorMessage } from "#core/user-error.js";
import { scanContractImports } from "./contract/contract-scan.js";
import type { ContractImportViolation, EffectiveScope } from "#core/contract-types.js";
import { writeAgentErrorPayload } from "./error-payloads.js";
import { buildForbiddenBaseline, detectForbiddenViolations, type ForbiddenViolation } from "./forbidden-scan.js";
import { createTelemetryWriter, type TelemetryWriter } from "./telemetry-log.js";
import { type ResolvedRuntimeEnv, resolvedRuntimeEnvToJsonPayload, resolveRuntimeEnv } from "./runtime-env.js";
import { captureProcess, hashProcessChunk } from "./runtime-exec-process.js";
import { loadGxtConfigEffect } from "./gxt-config.js";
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

function runtimeErrorResult(executorLogPath: string, flightId: string): RuntimeExecResult {
  return { status: "runtime_error", exitCode: 2, workerExitCode: null, workerSignal: null, violations: [], contractViolations: [], executorLogPath, flightId };
}

interface WorkerCaptureResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

/** A telemetry write that fails is a defect: the flight's catch-all turns it into the runtime_error result. */
// eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed EXECUTOR_LOG write is not a refusal; it ends the flight as runtime_error
const logged = (writer: TelemetryWriter, event: Parameters<TelemetryWriter["logEvent"]>[0]): Effect.Effect<void> => Effect.orDie(writer.logEvent(event));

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
    onSpawn: (pid) => logged(input.writer, { type: "proc_spawn", pid, cwd: input.cwd, command: input.command, argv: input.argv }),
    onChunk: (stream, chunk, seq) =>
      logged(input.writer, {
        type: "stream",
        stream,
        seq,
        chunk_sha256: hashProcessChunk(chunk),
        bytes: chunk.byteLength,
        ...(includeStreamBodies ? { chunk_b64: chunk.toString("base64") } : {}),
      }),
    onRuntimeError: (message, errno) => logged(input.writer, { type: "runtime_error", message, errno }),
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
  return Effect.tap(scanContractImports(repoRoot, scope), (violations) => writer.logEvent({ type: "contract_scan", violations, violation_count: violations.length }));
}

function chooseWorkingDirectory(repoRoot: string, cwd?: string): string {
  if (!cwd?.trim()) return repoRoot;
  return path.resolve(repoRoot, cwd);
}

function logFlightEnd(writer: TelemetryWriter, result: RuntimeExecResult, violationCount: number): Effect.Effect<void, FsError> {
  return Effect.andThen(
    writer.logEvent({
      type: "flight_end",
      status: result.status,
      exit_code: result.exitCode,
      worker_exit_code: result.workerExitCode,
      worker_signal: result.workerSignal,
      violation_count: violationCount,
    }),
    writer.close,
  );
}

interface RuntimeFlight {
  resolved: ResolvedRuntimeEnv;
  envPayload: Record<string, string>;
  repoRoot: string;
  forbiddenZones: string[];
  executorLogPath: string;
  cwd: string;
  flightId: string;
  streamOutput: boolean;
  baseline: Effect.Success<ReturnType<typeof buildForbiddenBaseline>>;
  writer: TelemetryWriter;
  telemetryBodyMode: "hash_only" | "full";
}

/** The flight's setup: env, config, baseline and the EXECUTOR_LOG writer (closed with the caller's scope). A failure here is not the runtime_error result: it propagates, as it did. */
function beginRuntimeFlight(workspace: Workspace, options: RuntimeExecOptions): Effect.Effect<RuntimeFlight, Refusal | FsError, FsService | Scope.Scope> {
  return Effect.gen(function* () {
    const resolved = yield* resolveRuntimeEnv(workspace, options.mission);
    const envPayload = resolvedRuntimeEnvToJsonPayload(resolved);
    const repoRoot = resolved.repo_root;
    const telemetryBodyMode = resolveFlightTelemetryBodyMode(yield* loadGxtConfigEffect(repoRoot));
    const forbiddenZones = parseJoinedLines(resolved.forbidden_zones_joined);
    const executorLogPath = options.executorLog ? path.resolve(repoRoot, options.executorLog) : resolved.executor_log;
    const cwd = chooseWorkingDirectory(repoRoot, options.cwd);
    const flightId = randomFlightId();
    const streamOutput = options.streamOutput !== false;
    const baseline = yield* buildForbiddenBaseline(repoRoot, forbiddenZones);
    const writer = yield* createTelemetryWriter(
      executorLogPath,
      { flight_id: flightId, msn_id: resolved.msn_id, mission_file: resolved.mission_file, skill_key: resolved.skill_key, worker_command: options.workerCommand },
      options.append === true,
    );
    yield* writer.logEvent({
      type: "flight_start",
      repo_root: repoRoot,
      skill_key: resolved.skill_key,
      executor_log: executorLogPath,
      worker_command: options.workerCommand,
      forbidden_zones: forbiddenZones,
    });
    return { resolved, envPayload, repoRoot, forbiddenZones, executorLogPath, cwd, flightId, streamOutput, baseline, writer, telemetryBodyMode };
  });
}

/** One worker run under the mission's runtime env (MSN-0456: an Effect; after setup any failure is the runtime_error result). */
export function runRuntimeExec(workspace: Workspace, options: RuntimeExecOptions): Effect.Effect<RuntimeExecResult, Refusal | FsError, ProcService | FsService | GitService> {
  if (options.workerCommand.length === 0) {
    return Effect.succeed(emptyWorkerCommandResult());
  }
  return Effect.scoped(
    Effect.gen(function* () {
      const flight = yield* beginRuntimeFlight(workspace, options);
      return yield* workerFlight(flight, options).pipe(
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an unexpected failure is the runtime_error result, as the catch was
        Effect.catchCause((cause) =>
          Effect.gen(function* () {
            yield* flight.writer.logEvent({ type: "runtime_error", message: errorMessage(Cause.squash(cause)) });
            const errorResult = runtimeErrorResult(flight.executorLogPath, flight.flightId);
            yield* logFlightEnd(flight.writer, errorResult, 0);
            yield* writeAgentErrorPayload(flight.repoRoot, flight.resolved, errorResult);
            return errorResult;
          }),
        ),
      );
    }),
  );
}

function workerFlight(flight: RuntimeFlight, options: RuntimeExecOptions): Effect.Effect<RuntimeExecResult, unknown, ProcService | FsService | GitService> {
  const { envPayload, executorLogPath, cwd, streamOutput, writer, telemetryBodyMode } = flight;
  const [cmd, ...argv] = options.workerCommand;
  // A cancelled worker is stopped, then judged like any other: what it wrote is in the work tree (MSN-0505).
  // Only the worker itself is waited for; what it started in the background may write on after the scan.
  const cancelled = writer.logEvent({ type: "cancelled", scan: "incomplete when the worker left processes running" });
  return Effect.uninterruptibleMask((restore) =>
    restore(
      captureWorkerProcess({
        command: cmd!,
        argv,
        cwd,
        env: { ...process.env, ...envPayload, GANTRY_EXECUTOR_LOG: executorLogPath },
        streamOutput,
        ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
        writer,
        telemetryBodyMode,
      }),
    ).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: nobody waits for a cancelled run; what the scan found is in the log
      Effect.onInterrupt(() => Effect.ignoreCause(Effect.andThen(cancelled, judgeFlight(flight, options, { code: null, signal: "SIGTERM", timedOut: false })))),
      Effect.flatMap((exit) => judgeFlight(flight, options, exit)),
    ),
  );
}

/** After the worker: its exit, the forbidden-zone and import scans, and the end of the flight in EXECUTOR_LOG. */
function judgeFlight(flight: RuntimeFlight, options: RuntimeExecOptions, exit: WorkerCaptureResult): Effect.Effect<RuntimeExecResult, unknown, FsService | GitService> {
  const { resolved, repoRoot, forbiddenZones, executorLogPath, flightId, baseline, writer } = flight;
  return Effect.gen(function* () {
    if (exit.timedOut) yield* writer.logEvent({ type: "timeout_kill", timeout_ms: options.timeoutMs ?? null });
    yield* writer.logEvent({ type: "proc_exit", code: exit.code, signal: exit.signal, timed_out: exit.timedOut });
    // gantry itself writes the flight log, also where a zone such as `**/*.md` covers it.
    const violations = (yield* detectForbiddenViolations(baseline, forbiddenZones)).filter((v) => v.path !== toPosixRel(repoRoot, executorLogPath));
    yield* writer.logEvent({ type: "forbidden_scan", violations, violation_count: violations.length });
    const contractViolations = yield* scanContractAfterWorker(repoRoot, resolved.scope, writer);
    const result = buildRuntimeExecResult({
      violations,
      contractViolations,
      timedOut: exit.timedOut,
      exitCode: exit.code,
      exitSignal: exit.signal,
      executorLogPath,
      flightId,
    });
    yield* logFlightEnd(writer, result, violations.length + contractViolations.length);
    if (result.exitCode !== 0) yield* writeAgentErrorPayload(repoRoot, resolved, result);
    return result;
  });
}
