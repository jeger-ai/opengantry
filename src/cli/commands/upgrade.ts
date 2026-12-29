import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logError, logInfo, logWarn, reportMerged, setExitCode } from "../output/cli-io.js";
import { CLI_NAME, REL_PLANNER_SIGNING_PUB } from "#core/constants.js";
import { gitRunOk } from "#missions/git-io.js";
import { resolvePlannerEmails } from "#missions/planner-identity.js";
import { plannerSignerArgs } from "#missions/planner-signature.js";
import { REL_UPGRADE_TMP, type UpgradePlanResult } from "#missions/upgrade/upgrade-plan-types.js";
import { type CommandEffect, emitCliJson, reportCommandError, reportedBy, repoRootAtBoundary, runCommandEffect, settled } from "../output/command-boundary.js";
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
      const repoRoot = yield* repoRootAtBoundary(options.cwd, options.json);
      if (repoRoot === null) return;
      const templatesRoot = yield* reportedBy(resolveTemplateRootFromModule, (e) => reportCommandError(e, EXIT_CODE.USAGE, options.json));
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

      const result = yield* runUpgradePlan({ repoRoot, templatesRoot, packageName: NPM_PACKAGE_NAME, msn: options.msn, dryRun: options.dryRun });

      if (options.json) {
        emitCliJson(yield* toStableUpgradePlanPayloadV1(result));
      } else if (result.status === "planned") {
        printUpgradePlanSummary(result, options.dryRun === true, templatesRoot);
        yield* Effect.map(settled(warnOfUnlistedKey(repoRoot)), (r) => r.ok || logWarn(`Whether CI knows your Planners' signing key could not be checked: ${r.error instanceof Error ? r.error.message : String(r.error)}`));
      }

      if (result.status === "downgrade_blocked") {
        logError(result.message ?? "downgrade blocked");
        setExitCode(EXIT_CODE.USAGE);
      } else if (result.status !== "planned") {
        logInfo(result.message ?? result.status);
        if (!options.json) printYours(result, templatesRoot);
      }
    }),
  );

/** 4.x accepted a Planner commit signed by a key nobody lists, `perimeter --ci` of 5 refuses it: say so before the upgrade (MSN-0522). */
const warnOfUnlistedKey = (repoRoot: string) =>
  Effect.gen(function* () {
    const { emails } = yield* resolvePlannerEmails(repoRoot);
    const log = yield* gitRunOk(repoRoot, [...(yield* plannerSignerArgs(repoRoot, ["HEAD"])), "log", "-50", "--format=%G?%x1f%GK%x1f%h%x1f%ae"]);
    const newest = log.stdout.split("\n").map((line) => line.split("\x1f")).find((c) => c[1]?.startsWith("SHA256:") && emails.includes(c[3]!.trim().toLowerCase()));
    if (newest?.[0] === "U") logWarn(`The newest signed Planner commit (${newest[2]!}) is signed by ${newest[1]!}, a key that ${REL_PLANNER_SIGNING_PUB} does not list. CI refuses such commits from version 5 on: correct the file on the default branch before the upgrade.`);
  });

function printYours({ skipped_scaffold_only: yours = [] }: UpgradePlanResult, templatesRoot: string): void {
  if (yours.length > 0) logInfo(`Not changed, because they are yours; compare them with ${templatesRoot}/:\n${yours.map((f) => `  - ${f}`).join("\n")}`);
}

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
  printYours(result, templatesRoot);
  reportMerged(result.merged);
  if (result.legacy_warning) logWarn(result.legacy_warning);
  logInfo(`${dryRun ? "Would write" : "Wrote upgrade"} mission: ${result.mission_rel ?? ""}`);
  logInfo(`${dryRun ? "Suggested Planner action" : "Review staged diff, then"}:\n${result.suggested_human_action ?? ""}`);
  if (!dryRun) logInfo(`After Planner commit: ${upgradeCommand(result.from_version, result.to_version)} apply --mission ${result.mission_rel ?? ""}`);
}
