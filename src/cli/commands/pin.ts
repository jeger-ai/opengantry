import { Effect } from "effect";
import { logInfo } from "../output/cli-io.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { clearActiveMissionPin, pinActiveMission, readActiveMissionPin } from "#missions/mission/resolution.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export interface PinOptions {
  mission?: string;
}

export const runPin = (options: PinOptions): CommandEffect =>
  runCommandEffect(
    { json: false },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const missionArg = options.mission?.trim();

      if (!missionArg) {
        const pinned = yield* readActiveMissionPin(root);
        if (!pinned) {
          return yield* refusal(
            GXT_ERROR.INVALID_ARGUMENT,
            "gantry mission pin: no active mission pinned",
            { hint: "gantry mission pin .gitagent/missions/<file>.yaml", exitCode: 1 },
          );
        }
        logInfo(pinned);
        return;
      }

      const rel = yield* pinActiveMission(root, missionArg);
      logInfo(`Pinned active mission: ${rel}`);
    }),
  );

export const runUnpin = (): CommandEffect =>
  runCommandEffect(
    { json: false },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      if (!(yield* clearActiveMissionPin(root))) {
        return yield* refusal(
          GXT_ERROR.INVALID_ARGUMENT,
          "gantry mission unpin: no active mission pinned",
          { exitCode: 1 },
        );
      }
      logInfo("gantry mission unpin: cleared active mission pin");
    }),
  );
