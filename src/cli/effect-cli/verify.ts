// MSN-0477 (#400 S5.3): `gantry verify`, the mission mode and the `--contract` mode (ADR-0051), on effect/cli. The flags,
// descriptions and handlers are commander's, except the F20 flags with no caller (owner decision): --require-interrogation
// (--ci and GANTRY_REQUIRE_INTERROGATION=1 still require it), --commit and --cwd. The `--contract` flags are
// shared with the gantry-verify bin (verify-contract.ts).
import { Command } from "effect/cli";
import { bool, optionalString, run } from "./command.js";
import { contractFlag, contractFlags, defined } from "./verify-contract.js";

const missionFlags = {
  mission: optionalString("mission", "Mission file (.md or .yaml)"),
  changedMissions: bool("changed-missions", "Verify all mission files changed vs base ref on current branch"),
  baseRef: optionalString("base-ref", "Base ref for --changed-missions (default: origin/main or main)"),
  executorLog: optionalString("executor-log", "Override EXECUTOR_LOG.md path"),
  fuzzyTrace: bool("fuzzy-trace", "Force content-based anchor matching for all numeric anchors"),
  strictTrace: bool("strict-trace", "Disable auto line-drift resolution (strict line numbers only)"),
  skipStaleEvidence: bool("skip-stale-evidence", "Skip TMVC stale-evidence binding for committed PASS trace lines"),
  record: bool("record", "After a full pass on a clean committed tree, write .gitagent/runs/<MSN>.json as the mission evidence; commit it"),
  ci: bool("ci", "Authoritative mode: fail-closed on perimeter and interrogation checks (use in CI)"),
  prePush: bool("pre-push", "Pre-push handoff: git-proof only for legislative stubs; full verify otherwise"),
  breakGlass: bool("break-glass", "Skip all verify gates when GANTRY_BYPASS_SECRET is authorized"),
  reason: optionalString("reason", "Mandatory break-glass reason (min 10 characters)"),
  auditCommit: bool("audit-commit", "Write break-glass audit as empty commit instead of git note"),
  fix: bool("fix", "Interactive remediation on failure (human output only; cannot combine with --json)"),
  nonInteractive: bool("non-interactive", "With --fix: print structured hints without prompts"),
  json: bool("json", "Emit structured JSON (alias for --format json). Incompatible with --fix."),
  format: optionalString("format", "Export format: text (default) | json | sarif | junit"),
  scanDepth: optionalString("scan-depth", "Max commits to scan for Planner [MSN-XXXX] stamp (default: 200, env: GANTRY_MSN_SCAN_DEPTH)"),
  export: optionalString("export", "After a pass with a run record, write the export envelope 2.0 over the record"),
};

export const verifyCommand = Command.make("verify", { ...missionFlags, contract: contractFlag, ...contractFlags(false) }, (o) =>
  run({ json: o.json, format: o.format }, async () => {
    const opts = defined(o);
    if (o.contract !== undefined) return (await import("../commands/verify-contract.js")).runVerifyContractCommand({ ...opts, contract: o.contract, missionFlag: Object.keys(missionFlags).find((k) => k !== "json" && k !== "format" && k in opts) });
    const [{ runVerify }, { verifyOptionsFromCli }] = await Promise.all([import("../commands/verify.js"), import("../flows/cli-options.js")]);
    return runVerify(verifyOptionsFromCli(opts));
  }),
).pipe(Command.withDescription("Git-proof (Planner + MSN) + deterministic gate + the run record (or trace rows against EXECUTOR_LOG.md)"));
