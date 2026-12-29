import { Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import path from "node:path";
import { setExitCode } from "../output/cli-io.js";
import { type CommandEffect, emitCliJson, runCommandEffect } from "../output/command-boundary.js";
import { currentReporter } from "../output/reporter.js";
import { CLI_VERSION } from "../version.gen.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { outputTail, type CheckRun, type VerifyMode } from "#verify/checks.js";
import { verifyResultJUnit, verifyResultSarif } from "#verify/export.js";
import { checkKeylessSignature, GITHUB_ACTIONS_ISSUER, keylessLogIndex, SigstoreLive, signVerifyResultKeyless } from "#verify/keyless.js";
import { type FsError, FsService } from "#git/services.js";
import { writeTextInPlace } from "../output/files.js";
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
  /** A flag only a mission's verify reads, by its option name. */
  missionFlag?: string;
}

function usage(message: string): Refusal {
  return refusal(GXT_ERROR.INVALID_ARGUMENT, `gantry verify --contract: ${message}`, { exitCode: 2 });
}

function incompatible(o: VerifyContractCliOptions): Refusal | null {
  if (o.missionFlag) return usage(`--contract and --${o.missionFlag.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)} are separate modes; use one`);
  if (o.checkResult?.trim() === "") return usage("--check-result is empty: name the result file"); // an unset CI variable
  if (o.format && !["text", "json", "sarif", "junit"].includes(o.format)) return usage(`--format must be text, json, sarif or junit (got ${o.format})`);
  if (exportFormat(o) && (o.baseline || o.checkResult)) return usage(`--format ${String(o.format)} projects a run's result; --baseline and --check-result report as text or json`);
  const modes = [o.worktree && "--worktree", o.quick && "--quick", o.baseline && "--baseline", o.checkResult && "--check-result"].filter(Boolean);
  if (modes.length > 1) return usage(`choose one of ${modes.join(", ")}`);
  if (o.criticalityRecord && (o.baseline || o.checkResult)) return usage("--criticality-record goes with a run, not --baseline or --check-result");
  return signingProblem(o);
}

/** `--sign` and the signature checks of `--check-result` (ADR-0051 decision 12, ADR-0055). */
function signingProblem(o: VerifyContractCliOptions): Refusal | null {
  if (o.sign !== undefined && o.sign !== true && o.sign !== "keyless") return usage(`--sign takes no value or keyless (got ${String(o.sign)})`);
  if (o.sign && (!o.out || o.baseline || o.checkResult)) return usage("--sign signs the result written by --out");
  const empty = Object.entries({ "--allowed-signers": o.allowedSigners, "--certificate-identity": o.certificateIdentity, "--certificate-oidc-issuer": o.certificateOidcIssuer }).find(([, v]) => v?.trim() === "");
  if (empty) return usage(`${empty[0]} is empty: the signature would not be checked`); // an unset CI variable
  if (o.allowedSigners && !o.checkResult) return usage("--allowed-signers is for --check-result");
  if (o.certificateIdentity && !o.checkResult) return usage("--certificate-identity is for --check-result");
  if (o.certificateOidcIssuer && !o.certificateIdentity) return usage("--certificate-oidc-issuer goes with --certificate-identity");
  if (o.allowedSigners && o.certificateIdentity) return usage("a result carries one signature: use --allowed-signers or --certificate-identity");
  return null;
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
    `verify: ${result.mode} run of ${result.contract.path} (${result.contract.source}) on ${result.base.slice(0, 12)}...${result.head.slice(0, 12)}: ${String(result.paths.changed.length)} changed file(s), ${String(result.size.added)} line(s) added`, ...result.paths.changed.filter((f) => f.endsWith("/")).map((f) => `verify: note: ${f} is a repository of its own, only its path was judged`),
  ];
  if (result.inherited) lines.push(`verify: repository law from ${result.inherited.path} at the base applies too`);
  const c = result.criticality;
  if (c.source !== "none") lines.push(`verify: criticality ${c.level} (${c.source}${c.classes.length > 0 ? `; classes ${c.classes.map((x) => x.name).join(", ")}` : ""}${c.classifier?.error ? `; classifier ${c.classifier.error}` : c.classifier && c.classifier.level !== c.level ? `; the classifier said ${c.classifier.level}, the rules keep ${c.level}` : ""})`);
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

const writeResult = (file: string, result: VerifyContractResult): Effect.Effect<void, FsError, FsService> => {
  const abs = path.resolve(file);
  return Effect.flatMap(Effect.service(FsService), (fs) => Effect.andThen(fs.makeDirectory(path.dirname(abs)), writeTextInPlace(abs, `${JSON.stringify(result, null, 2)}\n`)));
};

/** `--check-result`: the stored result against HEAD, the base and the contract, and its signature when asked. */
const runCheckResult = (o: VerifyContractCliOptions, file: string, base: { contract?: string; base?: string; baselineFile?: string }, json: boolean) =>
  Effect.gen(function* () {
    const checked = yield* checkVerifyResult(file, { ...base, allowedSigners: o.allowedSigners });
    const { problems } = checked;
    let { signer } = checked;
    if (o.certificateIdentity) {
      const keyless = yield* checkKeylessSignature(checked.result, { identity: o.certificateIdentity, issuer: o.certificateOidcIssuer ?? GITHUB_ACTIONS_ISSUER });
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
  });

/** `gantry verify --contract`: exit 0 pass, 1 fail, 2 when it cannot run. */
export function runVerifyContractCommand(o: VerifyContractCliOptions): CommandEffect {
  const json = o.format === "json" || (o.json === true && !exportFormat(o)); // one document: --format wins, as for a mission
  const body = Effect.gen(function* () {
    const problem = incompatible(o);
    if (problem) return yield* problem;
    const base = { contract: o.contract === true ? undefined : o.contract, base: o.base, baselineFile: o.baselineFile };
    if (o.baseline) {
      const report = yield* writeVerifyBaseline({ ...base, onCheck: json ? undefined : printBaselineCheck });
      if (json) emitCliJson(report);
      else console.error(`verify: baseline of ${String(Object.keys(report.checks).length)} check(s) written to ${report.file}`);
      return;
    }
    if (o.checkResult) return yield* runCheckResult(o, o.checkResult, base, json);
    const run = yield* runVerifyContract({ ...base, mode: modeOf(o), onCheck: json ? undefined : printCheck, sign: o.sign === true, recordDir: o.criticalityRecord });
    const result = o.sign === "keyless" ? yield* signVerifyResultKeyless(run) : run;
    if (o.out) yield* writeResult(o.out, result);
    if (json) emitCliJson(result);
    else for (const line of summary(result)) console.error(line);
    const format = exportFormat(o);
    if (format === "sarif") currentReporter().document(JSON.stringify(verifyResultSarif(result, CLI_VERSION), null, 2));
    if (format === "junit") currentReporter().document(verifyResultJUnit(result));
    if (result.status !== "pass") setExitCode(EXIT_CODE.FAILURE);
  });
  return runCommandEffect({ json }, Effect.provide(body, SigstoreLive));
}
