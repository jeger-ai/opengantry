import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logInfo, setExitCode, writeStdout } from "../output/cli-io.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { runUserCommand } from "../output/command-boundary.js";
import type { InterrogationRow } from "#core/interrogation.js";
import { runInterrogate } from "#missions/interrogate/run.js";
import { resolveLegislateGateOptions } from "#missions/legislate/legislate-gate-options.js";
import { loadWorkspace } from "#missions/workspace.js";
import fs from "node:fs";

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

function loadAnswersFile(path: string): InterrogationRow[] {
  const raw = fs.readFileSync(path, "utf8");
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw refusal(GXT_ERROR.INVALID_ARGUMENT, "interrogation answers file must be a JSON array", { exitCode: 2 });
  }
  return parsed as InterrogationRow[];
}

export function runInterrogateCommand(options: InterrogateCliOptions): void {
  runUserCommand({ json: options.json }, () => {
    const { root, manifest } = loadWorkspace();
    const intent = options.intent.trim();
    if (!intent) {
      throw refusal(GXT_ERROR.INVALID_ARGUMENT, "interrogate: intent is required", { exitCode: 2 });
    }
    const skillKey = options.skillKey?.trim() || "gantry";
    const gate = resolveLegislateGateOptions({
      gateCommand: options.gateCommand,
      gateSuccessSubstring: options.gateSuccessSubstring,
    });
    const interrogation = options.answersFile ? loadAnswersFile(options.answersFile) : [];

    const result = runBridgeSync(runInterrogate({
      root,
      manifest,
      intent,
      skillKey,
      gateCommand: gate.command,
      gateSuccessSubstring: gate.successSubstring,
      paths: options.paths ?? [],
      interrogation,
    }), bridgePlatform());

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
  });
}
