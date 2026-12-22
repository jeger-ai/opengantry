import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logError, logInfo, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, runCommandEffect } from "../output/command-boundary.js";
import { installTmvcStrictHook, readHooksStatus, uninstallTmvcStrictHook } from "#missions/git/git-hooks.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";

export const runHooksInstall = (): CommandEffect =>
  runCommandEffect(
    { json: false },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const result = yield* installTmvcStrictHook(root);
      if (!result.ok) {
        logError(result.message);
        setExitCode(EXIT_CODE.USAGE);
        return;
      }
      if (result.alreadyInstalled) {
        logInfo(`hook install: already armed (core.hooksPath=${result.hooksPath})`);
        return;
      }
      logInfo(`hook install: armed the strict pre-commit TMVC guard (core.hooksPath=${result.hooksPath})`);
      logInfo("bypass: git commit --no-verify");
    }),
  );

export const runHooksUninstall = (): CommandEffect =>
  runCommandEffect(
    { json: false },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const result = yield* uninstallTmvcStrictHook(root);
      logInfo(result.removed ? "hook uninstall: cleared gantry.tmvcGuardStrict" : "hook uninstall: strict mode was not armed");
    }),
  );

export const runHooksStatus = (): CommandEffect =>
  runCommandEffect(
    { json: false },
    Effect.gen(function* () {
      const { root } = yield* loadWorkspaceEffect();
      const status = yield* readHooksStatus(root);
      logInfo(`hook status: strict=${status.strictArmed ? "armed" : "off"}`);
      logInfo(`hook status: core.hooksPath=${status.hooksPath ?? "unset"}`);
      logInfo(`hook status: pre-commit=${status.preCommitPresent ? "present" : "missing"}`);
    }),
  );
