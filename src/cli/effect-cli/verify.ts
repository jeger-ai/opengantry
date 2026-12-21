// MSN-0477 (#400 S5.3): `gantry verify`, the mission mode and the `--contract` mode (ADR-0051), on effect/cli. The flags,
// descriptions and handlers are commander's, except the F20 flags with no caller (owner decision): --require-interrogation
// (--ci and GANTRY_REQUIRE_INTERROGATION=1 still require it), --commit and --cwd. The gantry-verify bin keeps commander's
// registerVerifyContractOptions until S5.6.
import { Command, Flag } from "effect/cli";
import { bool, handle, optionalString } from "./command.js";

const w = (text: string): string => `With --contract: ${text}`;

const contractFlags = {
  contract: Flag.String("contract").pipe(
    Flag.withDescription("Standalone verify contract instead of a mission: verify.yaml (default) or a JSON gate contract (gate.json)"),
    Flag.withOptionalValue(""),
    Flag.optional,
    Flag.map((o): string | true | undefined => (o._tag === "None" ? undefined : o.value === "" ? true : o.value)),
  ),
  base: optionalString("base", w("base commit (required for a committed contract)")),
  worktree: bool("worktree", w("include uncommitted and untracked work (check before committing)")),
  quick: bool("quick", w("skip heavy checks")),
  baseline: bool("baseline", w("at the base, record which checks already fail")),
  baselineFile: optionalString("baseline-file", w("baseline file (default verify-baseline.json beside the contract)")),
  checkResult: optionalString("check-result", w("pass only if that result passed in a full run for this HEAD, base and contract")),
  out: optionalString("out", w("write the result to <file>: opengantry.verify-result.v2 when the contract has a dependencies policy, else opengantry.verify-result.v1")),
  criticalityRecord: optionalString("criticality-record", w("write the criticality classifier's input (it holds the diff) and verdict to <dir>")),
  sign: Flag.String("sign").pipe(
    Flag.withDescription("With --contract and --out, or with --export: sign the result with the git signing key, or `keyless` with Sigstore through the CI's OIDC identity (network)"),
    Flag.withOptionalValue(""),
    Flag.optional,
    Flag.map((o): string | true | undefined => (o._tag === "None" ? undefined : o.value === "" ? true : o.value)),
  ),
  allowedSigners: optionalString("allowed-signers", "With --check-result: also require a good signature by a key in this ssh-keygen allowed-signers file"),
  certificateIdentity: optionalString("certificate-identity", "With --check-result: also require a keyless signature whose certificate identity (workflow URI or email) matches"),
  certificateOidcIssuer: optionalString("certificate-oidc-issuer", "With --certificate-identity: the identity's OIDC issuer (default https://token.actions.githubusercontent.com)"),
};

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
  jsonOut: optionalString("json-out", "Write structured JSON payload to file (pipe-safe; no stdout JSON)"),
  format: optionalString("format", "Export format: text (default) | json | sarif | junit"),
  scanDepth: optionalString("scan-depth", "Max commits to scan for Planner [MSN-XXXX] stamp (default: 200, env: GANTRY_MSN_SCAN_DEPTH)"),
  export: optionalString("export", "After a pass with a run record, write the export envelope 2.0 over the record"),
};

/** commander's options object: a flag that is off or absent is left out, as commander leaves it undefined. */
function defined<T extends Record<string, unknown>>(o: T): Partial<T> {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== false)) as Partial<T>;
}

export const verifyCommand = Command.make("verify", { ...missionFlags, ...contractFlags }, (o) =>
  handle({ json: o.json, format: o.format }, async () => {
    const opts = defined(o);
    if (o.contract !== undefined) {
      const { runVerifyContractCommand } = await import("../commands/verify-contract.js");
      await runVerifyContractCommand({ ...opts, contract: o.contract });
      return;
    }
    const [{ runVerify }, { verifyOptionsFromCli }] = await Promise.all([import("../commands/verify.js"), import("../flows/cli-options.js")]);
    await runVerify(verifyOptionsFromCli(opts));
  }),
).pipe(Command.withDescription("Git-proof (Planner + MSN) + deterministic gate + hard-stop trace mapping vs EXECUTOR_LOG.md"));
