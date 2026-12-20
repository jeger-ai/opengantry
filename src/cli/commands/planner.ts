import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { logError, logInfo, setExitCode } from "../output/cli-io.js";
import { emitCliJson, resolveRepoRootAtBoundary } from "../output/command-boundary.js";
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

export function runPlannerShow(options: PlannerShowOptions = {}): void {
  const repoRoot = resolveRepoRootAtBoundary(options.cwd);
  if (repoRoot === null) return;

  const resolved = runBridgeSync(resolvePlannerEmails(repoRoot), bridgePlatform());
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
}

export function runPlannerSet(options: PlannerSetOptions): void {
  const repoRoot = resolveRepoRootAtBoundary(options.cwd);
  if (repoRoot === null) return;

  const emails = options.emails.flatMap((e) => e.split(",")).map((e) => e.trim()).filter(Boolean);
  if (emails.length === 0) {
    logError(`${CLI_NAME} planner set: provide at least one email`);
    setExitCode(EXIT_CODE.USAGE);
    return;
  }

  runBridgeSync(writePlannerAllowlistLocal(repoRoot, emails), bridgePlatform());
  logInfo(`${CLI_NAME} planner: wrote ${REL_PLANNER_ALLOWLIST_LOCAL}`);
  logInfo(`  emails: ${emails.join(", ")}`);
}
