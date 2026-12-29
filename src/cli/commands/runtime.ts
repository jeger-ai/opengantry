import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import type { AgentErrorPayload } from "#missions/error-payloads.js";
import { agentErrorAbsolutePath, serializeAgentErrorPayload } from "#missions/error-payloads.js";
import { hintForbiddenZone, hintRuntimeHumanSummary } from "#missions/fix-hints.js";
import { logFixHint, logError, logInfo, parseOptionalTimeoutMs, setExitCode, writeStdout } from "../output/cli-io.js";
import { writeAiderTmvcScope } from "#missions/aider-scope.js";
import { emitPinnedMissionBanner, resolveMissionArgEffect } from "../flows/mission-arg.js";
import { resolveRuntimeEnv, resolvedRuntimeEnvToJsonPayload } from "#missions/runtime-env.js";
import { type CommandEffect, emitCliJson, runCommandEffect } from "../output/command-boundary.js";
import { textIfPresent } from "#missions/git-io.js";
import { runRuntimeExec } from "#missions/runtime-exec.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export interface RuntimeEnvCliOptions {
  mission?: string;
  json?: boolean;
  /** `shell`: POSIX `export VAR='...'` lines; `text`: labeled lines */
  format?: "shell" | "text";
  /** Write a gitignored Aider scope note and patch an existing `.aider.conf.yml` `read:` list. */
  aider?: boolean;
}

/** `gantry runtime exec` as the CLI parses it: the argv after `--`, --timeout-ms as text, `stream: false` for --no-stream. */
export interface RuntimeExecCliOptions {
  mission: string;
  workerCommand: string[];
  cwd?: string;
  executorLog?: string;
  append?: boolean;
  timeoutMs?: string;
  stream?: boolean;
  json?: boolean;
}

function escapeShellSingleQuotes(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

export const runRuntimeEnv = (options: RuntimeEnvCliOptions): CommandEffect =>
  runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      const workspace = yield* loadWorkspaceEffect();
      const resolved = yield* resolveMissionArgEffect(workspace.root, options.mission);
      const resolvedEnv = yield* resolveRuntimeEnv(workspace, resolved.missionRel);
      const payload = resolvedRuntimeEnvToJsonPayload(resolvedEnv);
      const aiderScope = options.aider ? (yield* writeAiderTmvcScope(workspace.root, resolvedEnv.scope.tmvcRoots)).scopeFile : "";
      if (aiderScope) console.error(`runtime env: wrote ${aiderScope}`);

      if (options.json) {
        emitCliJson({
          ...payload,
          mission_file_path: resolved.missionRel,
          mission_source: resolved.source,
          ...(aiderScope ? { aider_scope_file: aiderScope } : {}),
        });
        return;
      }

      const fmt = options.format ?? "shell";
      if (fmt === "text") {
        emitPinnedMissionBanner(resolved); // the shell form is read by eval
        for (const [k, v] of Object.entries(payload)) {
          writeStdout(`${k}=${v}`);
        }
        return;
      }

      for (const [k, v] of Object.entries(payload)) {
        writeStdout(`export ${k}='${escapeShellSingleQuotes(v)}'`);
      }
    }),
  );

/** A signal stops the worker first (SIGTERM, then SIGKILL after FORCE_KILL_AFTER), then ends gantry (MSN-0486, owner decision). */
export const runRuntimeExecCommand = (options: RuntimeExecCliOptions): CommandEffect =>
  runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      const timeout = parseOptionalTimeoutMs(options.timeoutMs);
      if (!timeout.ok) {
        logError(timeout.message);
        setExitCode(EXIT_CODE.USAGE);
        return;
      }
      const workerCommand = options.workerCommand[0] === "--" ? options.workerCommand.slice(1) : options.workerCommand;
      if (workerCommand.length === 0) {
        logError("runtime exec: missing executor command. Use -- <worker-command...>");
        setExitCode(EXIT_CODE.USAGE);
        return;
      }

      const workspace = yield* loadWorkspaceEffect();
      const resolved = yield* resolveRuntimeEnv(workspace, options.mission);
      const result = yield* runRuntimeExec(workspace, {
        mission: options.mission,
        workerCommand,
        cwd: options.cwd,
        executorLog: options.executorLog,
        append: options.append,
        timeoutMs: timeout.ms,
        streamOutput: options.stream,
      });

      let agentError: AgentErrorPayload | null = null;
      if (result.exitCode !== 0) {
        const text = yield* textIfPresent(agentErrorAbsolutePath(resolved.repo_root));
        if (text !== null) agentError = JSON.parse(text) as AgentErrorPayload;
      }

      if (options.json) {
        emitCliJson({
          status: result.status,
          exit_code: result.exitCode,
          worker_exit_code: result.workerExitCode,
          worker_signal: result.workerSignal,
          violation_count: result.violations.length,
          violations: result.violations,
          executor_log: result.executorLogPath,
          flight_id: result.flightId,
          agent_error_path: agentError?.error_file ?? "",
          agent_error: agentError,
        });
      } else {
        logInfo(`runtime exec: ${result.status}`);
        logInfo(`  executor_log: ${result.executorLogPath}`);
        logInfo(`  violations: ${String(result.violations.length)}`);
        if (agentError) {
          logInfo(hintRuntimeHumanSummary(agentError.summary, agentError.error_file));
          if (result.violations[0]) {
            logFixHint(hintForbiddenZone(result.violations[0]!.path, options.mission));
          }
          logError(serializeAgentErrorPayload(agentError));
        }
      }
      if (result.exitCode !== 0) setExitCode(result.exitCode);
    }),
  );
