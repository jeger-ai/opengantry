import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import path from "node:path";
import {
  appendContextRequest,
  stageExecutorLogIfRequested,
  executorLogRepoRelative,
} from "#missions/context-request.js";
import { logError, logInfo, logWarn, setExitCode } from "../output/cli-io.js";
import { errorMessage } from "#core/user-error.js";
import { resolveRuntimeEnv } from "#missions/runtime-env.js";
import { resolvePinnedMission } from "#missions/mission/resolution.js";
import { loadWorkspace } from "#missions/workspace.js";

export interface ContextRequestCliOptions {
  mission?: string;
  paths: string[];
  reason?: string;
  proposed?: string[];
  stageExecutorLog?: boolean;
  executorLog?: string;
  json?: boolean;
}

export function runContextRequest(options: ContextRequestCliOptions): void {
  try {
    const reason = options.reason?.trim() ?? "";
    if (reason.length === 0) {
      logError("context-request: --reason is required");
      setExitCode(EXIT_CODE.USAGE);
      return;
    }

    const paths = options.paths.map((p) => p.trim()).filter((p) => p.length > 0);
    if (paths.length === 0) {
      logError("context-request: at least one --path is required");
      setExitCode(EXIT_CODE.USAGE);
      return;
    }

    const workspace = loadWorkspace();
    const missionRel = options.mission?.trim() || runBridgeSync(resolvePinnedMission(workspace.root), bridgePlatform()) || null;

    if (!missionRel) {
      logError(
        "context-request: no active mission — pin one with gantry mission pin <mission> or pass --mission <path>",
      );
      setExitCode(EXIT_CODE.USAGE);
      return;
    }

    const resolved = runBridgeSync(resolveRuntimeEnv(workspace, missionRel), bridgePlatform());
    const executorLogPath = options.executorLog
      ? path.resolve(workspace.root, options.executorLog)
      : resolved.executor_log;

    const line = runBridgeSync(appendContextRequest({
      executorLogPath,
      entry: {
        status: "PENDING",
        paths,
        reason,
        proposed: options.proposed,
        msnId: resolved.msn_id || undefined,
      },
    }), bridgePlatform());

    const stageResult = runBridgeSync(stageExecutorLogIfRequested(
      workspace.root,
      executorLogPath,
      options.stageExecutorLog === true,
    ), bridgePlatform());

    const executorLogRel = executorLogRepoRelative(workspace.root, executorLogPath);

    if (options.json) {
      logInfo(
        JSON.stringify(
          {
            status: "ok",
            mission: resolved.mission_file,
            msn_id: resolved.msn_id,
            executor_log: executorLogRel,
            line,
            staged: stageResult.staged,
          },
          null,
          2,
        ),
      );
      return;
    }

    logInfo(`context-request: appended to ${executorLogRel}`);
    logInfo(`  ${line}`);
    if (options.stageExecutorLog === true) {
      if (stageResult.staged) {
        logInfo(`  staged: ${executorLogRel}`);
      } else {
        logWarn(`failed to stage ${executorLogRel}: ${stageResult.stderr || "git add failed"}`);
      }
    } else {
      logWarn(`run: git add ${executorLogRel}  (or pass --stage-worker-log to stage automatically)`);
    }
  } catch (e) {
    logError(errorMessage(e));
    setExitCode(EXIT_CODE.USAGE);
  }
}
