import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import path from "node:path";
import {
  appendContextRequest,
  stageExecutorLogIfRequested,
  executorLogRepoRelative,
} from "#missions/context-request.js";
import { logError, logInfo, logWarn, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, reportedBy } from "../output/command-boundary.js";
import { errorMessage } from "#core/user-error.js";
import { resolveRuntimeEnv } from "#missions/runtime-env.js";
import { resolvePinnedMission } from "#missions/mission/resolution.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export interface ContextRequestCliOptions {
  mission?: string;
  paths: string[];
  reason?: string;
  proposed?: string[];
  stageExecutorLog?: boolean;
  executorLog?: string;
  json?: boolean;
}

export const runContextRequest = (options: ContextRequestCliOptions): CommandEffect =>
  Effect.asVoid(
    reportedBy(
      Effect.gen(function* () {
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

        const workspace = yield* loadWorkspaceEffect();
        const missionRel = options.mission?.trim() || (yield* resolvePinnedMission(workspace.root)) || null;

        if (!missionRel) {
          logError(
            "context-request: no active mission — pin one with gantry mission pin <mission> or pass --mission <path>",
          );
          setExitCode(EXIT_CODE.USAGE);
          return;
        }

        const resolved = yield* resolveRuntimeEnv(workspace, missionRel);
        const executorLogPath = options.executorLog
          ? path.resolve(workspace.root, options.executorLog)
          : resolved.executor_log;

        const line = yield* appendContextRequest({
          executorLogPath,
          entry: {
            status: "PENDING",
            paths,
            reason,
            proposed: options.proposed,
            msnId: resolved.msn_id || undefined,
          },
        });

        const stageResult = yield* stageExecutorLogIfRequested(
          workspace.root,
          executorLogPath,
          options.stageExecutorLog === true,
        );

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
      }),
      (e) => {
        logError(errorMessage(e));
        setExitCode(EXIT_CODE.USAGE);
      },
    ),
  );
