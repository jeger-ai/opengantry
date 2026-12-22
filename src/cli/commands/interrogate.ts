import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logInfo, setExitCode, writeStdout } from "../output/cli-io.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";
import type { InterrogationRow } from "#core/interrogation.js";
import { runInterrogate } from "#missions/interrogate/run.js";
import { resolveLegislateGateOptions } from "#missions/legislate/legislate-gate-options.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { type FsError, FsService } from "#git/services.js";

export interface InterrogateCliOptions {
  intent: string;
  msn?: string;
  skillKey?: string;
  gateCommand?: string;
  gateSuccessSubstring?: string;
  paths?: string[];
  answersFile?: string;
  json?: boolean;
}

function loadAnswersFile(path: string): Effect.Effect<InterrogationRow[], FsError | Refusal, FsService> {
  return Effect.gen(function* () {
    const parsed = JSON.parse(yield* (yield* FsService).readText(path)) as unknown;
    if (!Array.isArray(parsed)) return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, "interrogation answers file must be a JSON array", { exitCode: 2 });
    return parsed as InterrogationRow[];
  });
}

export const runInterrogateCommand = (options: InterrogateCliOptions): CommandEffect =>
  runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      const { root, manifest } = yield* loadWorkspaceEffect();
      const intent = options.intent.trim();
      if (!intent) {
        return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, "interrogate: intent is required", { exitCode: 2 });
      }
      const skillKey = options.skillKey?.trim() || "gantry";
      const gate = resolveLegislateGateOptions({
        gateCommand: options.gateCommand,
        gateSuccessSubstring: options.gateSuccessSubstring,
      });
      const interrogation = options.answersFile ? yield* loadAnswersFile(options.answersFile) : [];

      const result = yield* runInterrogate({
        root,
        manifest,
        intent,
        skillKey,
        gateCommand: gate.command,
        gateSuccessSubstring: gate.successSubstring,
        paths: options.paths ?? [],
        interrogation,
      });

      if (options.json) {
        const payload =
          options.msn?.trim()
            ? { msn_id: options.msn.trim(), ...result }
            : result;
        writeStdout(JSON.stringify(payload, null, 2));
        if (result.status === "halt") setExitCode(EXIT_CODE.USAGE);
        return;
      }

      if (result.status === "clear") {
        logInfo("interrogate: clear — all findings answered");
        logInfo(`interrogation_sha256: ${result.interrogation_sha256}`);
        return;
      }

      logInfo(`interrogate: halt (${result.remaining_count} remaining)`);
      logInfo(`finding_id: ${result.next_question.finding_id}`);
      logInfo(`question: ${result.next_question.question}`);
      logInfo(`hypothesis: ${result.next_question.hypothesis}`);
      logInfo(`evidence:\n${result.next_question.evidence}`);
      setExitCode(EXIT_CODE.USAGE);
    }),
  );
