/** `gantry ci <check>`: the checks CI and the dev gate run (ADR-0052 step 5b; scripts/validate-gxt.sh and verify-pr-missions.sh folded in). */
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { CLI_NAME } from "#core/constants.js";
import { logError, logInfo, setExitCode } from "../output/cli-io.js";
import { runUserCommand, runUserCommandAsync } from "../output/command-boundary.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { checkMsnRange, checkUpgradeTmp, missionsForRange, resolveSha, type CiCheckResult } from "#missions/ci-checks.js";
import { evaluateTrustedAutomationCommit, evaluateTrustedAutomationRange } from "#missions/trusted-automation.js";
import { runVerifyCore } from "../flows/verify-run.js";
import { loadWorkspace } from "#missions/workspace.js";

export interface CiRangeOptions {
  base?: string;
  head?: string;
}

function resolveRange(root: string, options: CiRangeOptions): { baseSha: string; headSha: string } {
  const baseRef = options.base?.trim() || process.env.BASE_SHA?.trim() || "";
  const headRef = options.head?.trim() || process.env.HEAD_SHA?.trim() || "HEAD";
  if (!baseRef) {
    throw refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} ci: --base <ref> is required (or BASE_SHA in the environment)`, { hint: "gantry ci <check> --base origin/main --head HEAD", exitCode: 2 });
  }
  const baseSha = runBridgeSync(resolveSha(root, baseRef), bridgePlatform());
  const headSha = runBridgeSync(resolveSha(root, headRef), bridgePlatform());
  if (!baseSha) throw refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} ci: invalid base ref: ${baseRef}`, { exitCode: 2 });
  if (!headSha) throw refusal(GXT_ERROR.INVALID_ARGUMENT, `${CLI_NAME} ci: invalid head ref: ${headRef}`, { exitCode: 2 });
  return { baseSha, headSha };
}

function present(result: CiCheckResult): void {
  for (const line of result.lines) {
    if (result.failures.includes(line)) logError(line);
    else logInfo(line);
  }
  if (!result.ok) setExitCode(EXIT_CODE.FAILURE);
}

export function runCiMsnRange(options: CiRangeOptions): void {
  runUserCommand({}, () => {
    const { root, manifest } = loadWorkspace();
    const { baseSha, headSha } = resolveRange(root, options);
    present(runBridgeSync(checkMsnRange(root, manifest, baseSha, headSha), bridgePlatform()));
  });
}

export function runCiUpgradeTmp(): void {
  runUserCommand({}, () => {
    const { root } = loadWorkspace();
    present(runBridgeSync(checkUpgradeTmp(root), bridgePlatform()));
  });
}

export interface CiTrustedAutomationOptions extends CiRangeOptions {
  commit?: string;
}

/** Prints the trusted-automation verdict for one commit or a range; exit 0 when eligible, 1 otherwise. */
export function runCiTrustedAutomation(options: CiTrustedAutomationOptions): void {
  runUserCommand({}, () => {
    const { root, manifest } = loadWorkspace();
    const verdict = options.commit?.trim()
      ? runBridgeSync(evaluateTrustedAutomationCommit(root, manifest, runBridgeSync(resolveSha(root, options.commit.trim()), bridgePlatform()) ?? options.commit.trim()), bridgePlatform())
      : (() => {
          const { baseSha, headSha } = resolveRange(root, options);
          return runBridgeSync(evaluateTrustedAutomationRange(root, manifest, baseSha, headSha), bridgePlatform());
        })();
    if (verdict.eligible) {
      logInfo(verdict.reason);
      return;
    }
    logError(`TRUSTED-AUTOMATION-DENY: ${verdict.reason}`);
    setExitCode(EXIT_CODE.FAILURE);
  });
}

/** Full verify on every mission file the range changed; a range that touches enforced paths needs one unless automation is trusted. */
export async function runCiVerifyMissions(options: CiRangeOptions): Promise<void> {
  await runUserCommandAsync({}, async () => {
    const { root, manifest } = loadWorkspace();
    const { baseSha, headSha } = resolveRange(root, options);
    const outcome = runBridgeSync(missionsForRange(root, manifest, baseSha, headSha), bridgePlatform());
    // A range into an integration branch: its own merges are reported whatever the verdict (MSN-0432).
    if (outcome.report) logInfo([`${CLI_NAME} ci verify-missions: the range's own merges (MSN-0432)`, ...outcome.report].join("\n"));
    switch (outcome.kind) {
      case "none":
      case "trusted":
        logInfo(`${CLI_NAME} ci verify-missions: ${outcome.message}`);
        return;
      case "fail":
        logError(`${CLI_NAME} ci verify-missions FAILED: ${outcome.message}`);
        setExitCode(EXIT_CODE.FAILURE);
        return;
      case "verify": {
        for (const mission of outcome.missions) {
          logInfo(`${CLI_NAME} ci verify-missions: ${CLI_NAME} verify --mission ${mission}`);
          const result = await runVerifyCore({ mission, audience: "verifier" });
          if (!result.ok) {
            setExitCode(result.exitCode || 1);
            return;
          }
        }
        logInfo(`${CLI_NAME} ci verify-missions OK (${String(outcome.missions.length)} mission(s))`);
        return;
      }
      default: {
        const _exhaustive: never = outcome;
        return _exhaustive;
      }
    }
  });
}
