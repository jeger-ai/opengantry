import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import { checkPerimeter } from "#missions/perimeter.js";
import { logError, logInfo, logWarn, setExitCode } from "../output/cli-io.js";
import { runUserCommand } from "../output/command-boundary.js";
import { gitRevParse } from "#git/git.js";
import { ensurePlannerAllowedSignersFile } from "#missions/planner-signature.js";
import { loadWorkspace } from "#missions/workspace.js";
import type { PerimeterViolation } from "#missions/perimeter.js";

export interface PerimeterOptions {
  baseRef?: string;
  ci?: boolean;
  json?: boolean;
}

function resolveBaseRef(root: string, baseRef?: string): string {
  if (baseRef?.trim()) return baseRef.trim();
  const originMain = gitRevParse(root, "origin/main");
  if (originMain) return "origin/main";
  const main = gitRevParse(root, "main");
  if (main) return "main";
  return "HEAD~1";
}

export function runPerimeter(options: PerimeterOptions): void {
  runUserCommand({}, () => {
    const { root, manifest } = loadWorkspace();
    const baseRef = resolveBaseRef(root, options.baseRef);
    if (options.ci === true) {
      runBridgeSync(ensurePlannerAllowedSignersFile(root), bridgePlatform());
    }
    const result = runBridgeSync(checkPerimeter(root, manifest, { baseRef, ci: options.ci === true }), bridgePlatform());

    if (options.json) {
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      if (!result.ok) setExitCode(EXIT_CODE.FAILURE);
      return;
    }

    for (const advisory of result.advisories) {
      logWarn(advisory);
    }

    const hard: PerimeterViolation[] = result.violations.filter((v) => !v.advisoryOnly);
    for (const v of hard) {
      logError(v.reason);
    }

    if (hard.length > 0) {
      setExitCode(EXIT_CODE.FAILURE);
      return;
    }

    if (result.violations.length > 0 && options.ci !== true) {
      logInfo("gantry perimeter: advisory-only mode — no hard failures locally");
    } else {
      logInfo("gantry perimeter: OK");
    }
  });
}
