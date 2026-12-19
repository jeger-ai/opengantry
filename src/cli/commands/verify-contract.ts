import { runBridgePromise, runBridgeSync } from "#core/run-bridge.js";
import { EXIT_CODE } from "#core/exit-codes.js";
import fs from "node:fs";
import path from "node:path";
import type { Command } from "commander";
import { setExitCode } from "../output/cli-io.js";
import { emitCliJson, runUserCommandAsync } from "../output/command-boundary.js";
import { currentReporter } from "../output/reporter.js";
import { CLI_VERSION } from "../version.gen.js";
import { GantryUserError } from "#core/user-error.js";
import { outputTail, type CheckRun, type VerifyMode } from "#verify/checks.js";
import { verifyResultJUnit, verifyResultSarif } from "#verify/export.js";
import { checkKeylessSignature, GITHUB_ACTIONS_ISSUER, keylessLogIndex, SigstoreLive, signVerifyResultKeyless } from "#verify/keyless.js";
import { verifyBridge } from "#verify/live.js";
import {
  checkVerifyResult,
  runVerifyContract,
  writeVerifyBaseline,
  type VerifyContractResult,
} from "#verify/run.js";

/** `gantry verify --contract [file]` options (ADR-0051). */
export interface VerifyContractCliOptions {
  /** true when `--contract` was given without a file: the default `verify.yaml`. */
  contract: string | true;
  base?: string;
  worktree?: boolean;
  quick?: boolean;
  baseline?: boolean;
  baselineFile?: string;
  checkResult?: string;
  out?: string;
  /** `--criticality-record <dir>`: the criticality classifier's input and output, for training. */
  criticalityRecord?: string;
  /** true: the git signing key; "keyless": Sigstore through the CI's OIDC identity. */
  sign?: boolean | string;
  allowedSigners?: string;
  certificateIdentity?: string;
  certificateOidcIssuer?: string;
  json?: boolean;
  format?: string;
  mission?: string;
}

/**
 * The `--contract` family of `gantry verify` (ADR-0051), registered in one place. `standalone` is the `gantry-verify`
 * bin, where the contract is the positional argument and every option is about it.
 */
export function registerVerifyContractOptions(cmd: Command, { standalone = false } = {}): Command {
  const w = (text: string): string => (standalone ? text : `With --contract: ${text}`);
  if (!standalone) cmd.option("--contract [file]", "Standalone verify contract instead of a mission: verify.yaml (default) or a JSON gate contract (gate.json)");
  return cmd
    .option("--base <ref>", w("base commit (required for a committed contract)"))
    .option("--worktree", w("include uncommitted and untracked work (check before committing)"))
    .option("--quick", w("skip heavy checks"))
    .option("--baseline", w("at the base, record which checks already fail"))
    .option("--baseline-file <file>", w("baseline file (default verify-baseline.json beside the contract)"))
    .option("--check-result <file>", w("pass only if that result passed in a full run for this HEAD, base and contract"))
    .option("--out <file>", w("write the result to <file>: opengantry.verify-result.v2 when the contract has a dependencies policy, else opengantry.verify-result.v1"))
    .option("--criticality-record <dir>", w("write the criticality classifier's input (it holds the diff) and verdict to <dir>"))
    .option("--sign [method]", `${standalone ? "With --out" : "With --contract and --out, or with --export"}: sign the result with the git signing key, or \`keyless\` with Sigstore through the CI's OIDC identity (network)`)
    .option("--allowed-signers <file>", "With --check-result: also require a good signature by a key in this ssh-keygen allowed-signers file")
    .option("--certificate-identity <regexp>", "With --check-result: also require a keyless signature whose certificate identity (workflow URI or email) matches")
    .option("--certificate-oidc-issuer <url>", `With --certificate-identity: the identity's OIDC issuer (default ${GITHUB_ACTIONS_ISSUER})`);
}

function usage(message: string): GantryUserError {
  return new GantryUserError("INVALID_ARGUMENT", `gantry verify --contract: ${message}`, undefined, 2);
}

function assertCompatible(o: VerifyContractCliOptions): void {
  if (o.mission) throw usage("--contract and --mission are separate modes; use one");
  if (o.format && !["text", "json", "sarif", "junit"].includes(o.format)) throw usage(`--format must be text, json, sarif or junit (got ${o.format})`);
  if (exportFormat(o) && (o.baseline || o.checkResult)) throw usage(`--format ${String(o.format)} projects a run's result; --baseline and --check-result report as text or json`);
  const modes = [o.worktree && "--worktree", o.quick && "--quick", o.baseline && "--baseline", o.checkResult && "--check-result"].filter(Boolean);
  if (modes.length > 1) throw usage(`choose one of ${modes.join(", ")}`);
  if (o.criticalityRecord && (o.baseline || o.checkResult)) throw usage("--criticality-record goes with a run, not --baseline or --check-result");
  assertSigning(o);
}

/** `--sign` and the signature checks of `--check-result` (ADR-0051 decision 12, ADR-0055). */
function assertSigning(o: VerifyContractCliOptions): void {
  if (o.sign !== undefined && o.sign !== true && o.sign !== "keyless") throw usage(`--sign takes no value or keyless (got ${String(o.sign)})`);
  if (o.sign && (!o.out || o.baseline || o.checkResult)) throw usage("--sign signs the result written by --out");
  if (o.allowedSigners && !o.checkResult) throw usage("--allowed-signers is for --check-result");
  if (o.certificateIdentity && !o.checkResult) throw usage("--certificate-identity is for --check-result");
  if (o.certificateOidcIssuer && !o.certificateIdentity) throw usage("--certificate-oidc-issuer goes with --certificate-identity");
  if (o.allowedSigners && o.certificateIdentity) throw usage("a result carries one signature: use --allowed-signers or --certificate-identity");
}

/** sarif or junit: the run's result projected onto stdout; the progress and summary stay on stderr. */
function exportFormat(o: VerifyContractCliOptions): "sarif" | "junit" | undefined {
  return o.format === "sarif" || o.format === "junit" ? o.format : undefined;
}

function modeOf(o: VerifyContractCliOptions): VerifyMode {
  if (o.worktree) return "worktree";
  if (o.quick) return "quick";
  return "full";
}

/** One stderr line per check; a failing check's output tail follows, indented (never in the JSON result). */
function printCheck(run: CheckRun): void {
  const r = run.result;
  const tag = r.skipped ? "skipped" : r.ok ? "pass   " : "FAIL   ";
  const detail = r.skipped ?? `${r.reason}${r.seconds ? `, ${String(r.seconds)}s` : ""}`;
  console.error(`verify: ${tag} ${r.name} (${detail})`);
  if (!r.ok && run.output.trim()) console.error(outputTail(run.output).replace(/^/gm, "        "));
}

/** `--baseline`: a failing check is what the base already does, not a failure of this run. */
function printBaselineCheck(run: CheckRun): void {
  const r = run.result;
  const known = r.failures ? `, ${String(r.failures.length)} failure(s) recognised` : "";
  console.error(`verify: baseline: ${r.exit === 0 ? "passes" : "FAILS AT THE BASE"} ${r.name} (exit ${String(r.exit)}${known})`);
}

function summary(result: VerifyContractResult): string[] {
  const lines = [
    `verify: ${result.mode} run of ${result.contract.path} (${result.contract.source}) on ${result.base.slice(0, 12)}...${result.head.slice(0, 12)}: ${String(result.paths.changed.length)} changed file(s), ${String(result.size.added)} line(s) added`,
  ];
  if (result.inherited) lines.push(`verify: repository law from ${result.inherited.path} at the base applies too`);
  const c = result.criticality;
  if (c.source !== "none") lines.push(`verify: criticality ${c.level} (${c.source}${c.classes.length > 0 ? `; classes ${c.classes.map((x) => x.name).join(", ")}` : ""}${c.classifier?.error ? `; classifier ${c.classifier.error}` : ""})`);
  const d = result.dependencies; // ADR-0062: labelled by mode, never a prevention claim
  if (d) lines.push(`verify: dependencies ${d.outcome.toUpperCase()} (mode ${d.mode === "enforce" ? "enforce" : "audit: reported, does not fail the run"}; ${String(d.files.length)} changed dependency file(s); a post-change check, not prevention)`, ...d.reasons.filter((x) => x.severity !== "info").map((r) => `verify: dependencies ${r.severity} ${r.code} ${r.file}${r.location ? ` ${r.location}` : ""}: ${r.detail}`));
  if (result.skipped.length > 0) lines.push(`verify: note: imports not read (language not supported): ${result.skipped.join(", ")}`);
  const sig = result.signature;
  if (sig?.kind === "sigstore") lines.push(`verify: signed keyless (sigstore, transparency log index ${keylessLogIndex(sig) ?? "none"})`);
  else if (sig) lines.push(`verify: signed (${sig.kind}${sig.key_fingerprint ? ` ${sig.key_fingerprint}` : ""})`);
  if (result.contract.ignored.length > 0) {
    lines.push(`verify: note: ${result.contract.ignored.join(", ")} in ${result.contract.path} are for the cage and hangar, not verify; ignored`);
  }
  for (const p of result.problems) lines.push(`verify: PROBLEM ${p}`);
  lines.push(result.status === "pass" ? "verify: PASS" : `verify: FAIL, ${String(result.problems.length)} problem(s)`);
  return lines;
}

function writeResult(file: string, result: VerifyContractResult): void {
  const abs = path.resolve(file);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, `${JSON.stringify(result, null, 2)}\n`);
}

/** `--check-result`: the stored result against HEAD, the base and the contract, and its signature when asked. */
async function runCheckResult(o: VerifyContractCliOptions, file: string, base: { contract?: string; base?: string; baselineFile?: string }, json: boolean): Promise<void> {
  const checked = runBridgeSync(checkVerifyResult(file, { ...base, allowedSigners: o.allowedSigners }), verifyBridge());
  const { problems } = checked;
  let { signer } = checked;
  if (o.certificateIdentity) {
    const keyless = await runBridgePromise(checkKeylessSignature(checked.result, { identity: o.certificateIdentity, issuer: o.certificateOidcIssuer ?? GITHUB_ACTIONS_ISSUER }), SigstoreLive);
    if (keyless.problem) problems.push(keyless.problem);
    signer = keyless.signer;
  }
  const ok = problems.length === 0;
  if (json) emitCliJson({ status: ok ? "verified" : "fail", signer, problems });
  else {
    const verified = signer ? `verify: VERIFIED, signed by ${signer}` : "verify: VERIFIED";
    console.error([...problems.map((p) => `verify: PROBLEM ${p}`), ok ? verified : `verify: FAIL, ${String(problems.length)} problem(s)`].join("\n"));
  }
  if (!ok) setExitCode(EXIT_CODE.FAILURE);
}

/** `gantry verify --contract`: exit 0 pass, 1 fail, 2 when it cannot run. */
export async function runVerifyContractCommand(o: VerifyContractCliOptions): Promise<void> {
  const json = o.json === true || o.format === "json";
  await runUserCommandAsync({ json }, async () => {
    assertCompatible(o);
    const base = { contract: o.contract === true ? undefined : o.contract, base: o.base, baselineFile: o.baselineFile };
    const onCheck = json ? undefined : printCheck;
    if (o.baseline) {
      const report = runBridgeSync(writeVerifyBaseline({ ...base, onCheck: json ? undefined : printBaselineCheck }), verifyBridge());
      if (json) emitCliJson(report);
      else console.error(`verify: baseline of ${String(Object.keys(report.checks).length)} check(s) written to ${report.file}`);
      return;
    }
    if (o.checkResult) {
      await runCheckResult(o, o.checkResult, base, json);
      return;
    }
    const run = runBridgeSync(runVerifyContract({ ...base, mode: modeOf(o), onCheck, sign: o.sign === true, recordDir: o.criticalityRecord }), verifyBridge());
    const result = o.sign === "keyless" ? await runBridgePromise(signVerifyResultKeyless(run), SigstoreLive) : run;
    if (o.out) writeResult(o.out, result);
    if (json) emitCliJson(result);
    else for (const line of summary(result)) console.error(line);
    const format = exportFormat(o);
    if (format === "sarif") currentReporter().document(JSON.stringify(verifyResultSarif(result, CLI_VERSION), null, 2));
    if (format === "junit") currentReporter().document(verifyResultJUnit(result));
    if (result.status !== "pass") setExitCode(EXIT_CODE.FAILURE);
  });
}
