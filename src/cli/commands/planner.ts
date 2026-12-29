import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logError, logInfo, setExitCode } from "../output/cli-io.js";
import { type CommandEffect, emitCliJson, repoRootAtBoundary, runCommandEffect } from "../output/command-boundary.js";
import { CLI_NAME } from "#core/constants.js";
import {
  REL_PLANNER_ALLOWLIST_LOCAL,
  resolvePlannerEmails,
  writePlannerAllowlistLocal,
} from "#missions/planner-identity.js";

export interface PlannerShowOptions {
  json?: boolean;
  cwd?: string;
}

export interface PlannerSetOptions {
  emails: string[];
  cwd?: string;
}

export const runPlannerShow = (options: PlannerShowOptions = {}): CommandEffect =>
  runCommandEffect(
    { json: options.json },
    Effect.gen(function* () {
      const repoRoot = yield* repoRootAtBoundary(options.cwd, options.json);
      if (repoRoot === null) return;

      const resolved = yield* resolvePlannerEmails(repoRoot);
      if (options.json) {
        emitCliJson({ ...resolved, repo_root: repoRoot });
        return;
      }

      if (resolved.emails.length === 0) {
        logInfo(`${CLI_NAME} planner: no allowlist configured`);
        logInfo(`  Run: gantry planner set "$(git config user.email)"`);
        return;
      }

      logInfo(`${CLI_NAME} planner: ${resolved.emails.join(", ")}`);
      logInfo(`  source: ${resolved.detail} (${resolved.source})`);
    }),
  );

export const runPlannerSet = (options: PlannerSetOptions): CommandEffect =>
  runCommandEffect(
    {},
    Effect.gen(function* () {
      const repoRoot = yield* repoRootAtBoundary(options.cwd);
      if (repoRoot === null) return;

      const emails = options.emails.flatMap((e) => e.split(",")).map((e) => e.trim()).filter(Boolean);
      if (emails.length === 0) {
        logError(`${CLI_NAME} planner set: provide at least one email`);
        setExitCode(EXIT_CODE.USAGE);
        return;
      }

      yield* writePlannerAllowlistLocal(repoRoot, emails);
      logInfo(`${CLI_NAME} planner: wrote ${REL_PLANNER_ALLOWLIST_LOCAL}`);
      logInfo(`  emails: ${emails.join(", ")}`);
    }),
  );
