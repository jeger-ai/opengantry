import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logError, logInfo, logWarn, reportMerged, setExitCode } from "../output/cli-io.js";
import { CLI_NAME } from "#core/constants.js";
import { REL_UPGRADE_TMP, type UpgradePlanResult } from "#missions/upgrade/upgrade-plan-types.js";
import { type CommandEffect, emitCliJson, reportCommandError, reportedBy, repoRootAtBoundary, runCommandEffect } from "../output/command-boundary.js";
import { resolveTemplateRootFromModule } from "../init/templates-root.js";
import { NPM_PACKAGE_NAME } from "../version.gen.js";
import { upgradeCommand } from "#missions/substrate-version.js";
import { runUpgradeApply } from "#missions/upgrade/upgrade-apply.js";
import { runUpgradePlan } from "#missions/upgrade/upgrade-plan.js";
import { toStableUpgradePlanPayloadV1 } from "#missions/upgrade/upgrade-plan-payload.js";

export interface UpgradeOptions {
  apply?: boolean;
  dryRun?: boolean;
  json?: boolean;
  msn?: string;
  mission?: string;
  cwd?: string;
}

export const runUpgrade = (options: UpgradeOptions = {}): CommandEffect =>
  runCommandEffect(
    { json: options.json, exitCode: EXIT_CODE.USAGE },
    Effect.gen(function* () {
      const repoRoot = yield* repoRootAtBoundary(options.cwd);
      if (repoRoot === null) return;
      const templatesRoot = yield* reportedBy(resolveTemplateRootFromModule, reportCommandError);
      if (templatesRoot === null) return;

      if (options.apply) {
        const result = yield* runUpgradeApply({ repoRoot, mission: options.mission, templatesRoot });
        if (options.json) {
          emitCliJson(result);
        } else {
          for (const w of result.warnings ?? []) logWarn(w);
          if (result.status === "applied") logInfo(result.message);
          else logError(result.message);
          reportMerged(result.merged);
        }
        if (result.status === "blocked") setExitCode(EXIT_CODE.USAGE);
        return;
      }

      const result = yield* runUpgradePlan({
        repoRoot,
        templatesRoot,
        packageName: NPM_PACKAGE_NAME,
        msn: options.msn,
        dryRun: options.dryRun,
      });

      if (options.json) {
        emitCliJson(yield* toStableUpgradePlanPayloadV1(result));
      } else if (result.status === "planned") {
        printUpgradePlanSummary(result, options.dryRun === true, templatesRoot);
      }

      if (result.status === "downgrade_blocked") {
        logError(result.message ?? "downgrade blocked");
        setExitCode(EXIT_CODE.USAGE);
      } else if (result.status === "already_current") {
        logInfo(result.message ?? "already current");
      } else if (result.status === "no_changes") {
        logInfo(result.message ?? "no changes");
      }
    }),
  );

/** The human report of a staged or dry-run plan. */
function printUpgradePlanSummary(result: UpgradePlanResult, dryRun: boolean, templatesRoot: string): void {
  const plannedWrites = result.planned_writes ?? [];
  logInfo(`${CLI_NAME} upgrade: ${dryRun ? "dry-run — would stage" : "staged"} ${plannedWrites.length} file(s) under ${REL_UPGRADE_TMP}/`);
  for (const rel of plannedWrites) logInfo(`  - ${rel}`);
  if (dryRun && result.file_changes?.length) {
    logInfo("Changelog preview:");
    for (const c of result.file_changes) {
      const delta = c.bytes_before === null ? `new ${c.bytes_after} bytes` : `${c.bytes_before} → ${c.bytes_after} bytes`;
      logInfo(`  [${c.action}] ${c.path} (${delta})`);
    }
  }
  const yours = result.skipped_scaffold_only ?? [];
  if (yours.length > 0) logInfo(`Not changed, because they are yours; compare them with ${templatesRoot}/:\n${yours.map((f) => `  - ${f}`).join("\n")}`);
  reportMerged(result.merged);
  if (result.legacy_warning) logWarn(result.legacy_warning);
  logInfo(`${dryRun ? "Would write" : "Wrote upgrade"} mission: ${result.mission_rel ?? ""}`);
  logInfo(`${dryRun ? "Suggested Planner action" : "Review staged diff, then"}:\n${result.suggested_human_action ?? ""}`);
  if (!dryRun) logInfo(`After Planner commit: ${upgradeCommand(result.from_version, result.to_version)} apply --mission ${result.mission_rel ?? ""}`);
}
