import { Effect } from "effect";
import { CLI_NAME } from "#core/constants.js";
import { logInfo, logWarn, writeStdout } from "../output/cli-io.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { discoverChangedMissions, releaseProblems } from "#missions/mission-changed.js";
import { assertMissionGatePresent, parseMissionFile } from "#missions/mission/parser.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export const runMissionValidate = (file: string): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const mission = yield* parseMissionFile(root, file);
      yield* assertMissionGatePresent(mission);
      logInfo(`${CLI_NAME} mission validate: OK (${mission.rawPath})`);
      if (mission.gate) logInfo(`  gate: ${mission.gate.command}`);
    }),
  );

export interface MissionChangedOptions {
  baseRef?: string;
  headRef?: string;
  json?: boolean;
}

export const runMissionChanged = (options: MissionChangedOptions = {}): CommandEffect =>
  runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const result = yield* discoverChangedMissions(root, {
        baseRef: options.baseRef,
        headRef: options.headRef,
      });
      switch (result.kind) {
        case "ok": {
          if (result.companionCount > 0 && result.purityMsn) {
            logWarn(
              `${CLI_NAME} mission changed: release-squash — listing [${result.purityMsn}] only (${String(result.companionCount)} companion mission file(s) in diff)`,
            );
          }
          // Scripts read the list, so every audience gets it.
          if (!options.json) return result.missions.forEach(writeStdout);
          return {
            json: {
              status: "ok",
              missions: result.missions,
              unique_msns: result.uniqueMsns,
              purity_msn: result.purityMsn,
              base_sha: result.baseSha,
              head_sha: result.headSha,
            },
          };
        }
        case "contamination": {
          const listed = result.uniqueMsns.map((id) => `    [${id}]`).join("\n");
          return yield* refusal(
            GXT_ERROR.INVALID_ARGUMENT,
            `${CLI_NAME} mission changed FAILED: mission contamination detected\n  This PR contains commits from multiple missions:\n${listed}\n  OpenGantry requires strict blast-radius isolation. Rebase this branch onto the integration branch (e.g. origin/main).${releaseProblems(result.release)}`,
          );
        }
        case "purity_mismatch": {
          return yield* refusal(
            GXT_ERROR.INVALID_ARGUMENT,
            `${CLI_NAME} mission changed FAILED: no changed mission file matches commit MSN tag [${result.purityMsn}]`,
          );
        }
        default: {
          const _never: never = result;
          throw new Error(`unexpected changed-missions kind: ${JSON.stringify(_never)}`);
        }
      }
    }),
  );
