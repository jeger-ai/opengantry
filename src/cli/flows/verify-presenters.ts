import { Effect } from "effect";
import type { FsService, GitService, ProcService } from "#git/services.js";
import type { VerifyPhaseResult, VerifyPhaseSuccess } from "#missions/mission-verify/engine.js";
import { CLI_VERSION } from "../version.gen.js";
import type { ResolvedMissionArg } from "./mission-arg.js";
import type { Manifest } from "#core/manifest.js";
import type { ParsedMission } from "#core/mission-types.js";
import type { VerifyOptions } from "./verify-options.js";
import { CLI_NAME } from "#core/constants.js";
import { runBreakGlassAuditFlow } from "#missions/break-glass.js";
import { isRefusal } from "#core/refusal.js";
import { errorMessage } from "#core/user-error.js";
import { Reporter } from "../output/reporter.js";
import * as prompts from "./prompts.js";
import type { VerifyPhaseFailure } from "#missions/mission-verify/failure.js";
import { junitXml, sarifLog } from "#verify/export.js";
import { uriIsDirectory } from "../report/sarif-uri.js";
import {
  buildVerifyResultPayloadFromPhaseResult,
  buildBreakGlassPayload,
  initFailurePayload,
  payloadExportFindings,
  payloadJUnitCases,
  type VerifyFailedPayload,
  type VerifyFailure,
  type VerifyResultPayload,
} from "#missions/mission-verify/payload.js";
import { clearRemediationSnapshot, persistVerifyFailure } from "#missions/mission-verify/remediation-pipeline.js";

/** Shared verify orchestration context (load once, present by sink). */
export interface VerifyPresentContext {
  root: string;
  manifest: Manifest;
  mission: ParsedMission;
  /** Flag vs pin resolution — single source for mission_source in payloads. */
  resolved: ResolvedMissionArg;
  options: VerifyOptions;
  /** The run's one reporter, built from the options at the entry point. */
  reporter: Reporter;
}

export type VerifySink =
  | "break_glass_json"
  | "break_glass_human"
  | "json"
  | "fix_interactive"
  | "fix_noninteractive"
  | "human";

/** Structured export format for verify output (json default when --json). */
export function resolveVerifyExportFormat(options: { format?: VerifyOptions["format"]; json?: boolean }): VerifyOptions["format"] {
  if (options.format) return options.format;
  if (options.json === true) return "json";
  return undefined;
}

export function resolveVerifySink(options: {
  breakGlass?: boolean;
  format?: VerifyOptions["format"];
  json?: boolean;
  fix?: boolean;
  fixNonInteractive?: boolean;
}): VerifySink {
  if (options.breakGlass === true) {
    return options.json || options.format ? "break_glass_json" : "break_glass_human";
  }
  if (resolveVerifyExportFormat(options)) return "json";
  if (options.fix === true) {
    return options.fixNonInteractive ? "fix_noninteractive" : "fix_interactive";
  }
  return "human";
}

export interface VerifyPresentResult {
  ok: boolean;
  exitCode: number;
}

/** A settled run: a failure carries its shape as built and its payload as persisted (findings breaker applied). */
export type VerifyRun =
  | { ok: true; result: VerifyPhaseSuccess }
  | { ok: false; result: VerifyPhaseFailure; failure: VerifyFailure; persisted: VerifyFailedPayload };

export function presentBreakGlassJson(ctx: VerifyPresentContext): Effect.Effect<VerifyPresentResult, never, GitService | FsService | ProcService> {
  return Effect.gen(function* () {
    const payload = yield* buildBreakGlassPayload(ctx.root, ctx.mission, ctx.options);
    yield* emitVerifyDocument(payload, ctx.options, ctx.reporter, { root: ctx.root });
    return { ok: payload.exit_code === 0, exitCode: payload.exit_code };
  });
}

export function presentBreakGlassHuman(ctx: VerifyPresentContext): Effect.Effect<VerifyPresentResult, never, GitService | FsService | ProcService> {
  return Effect.gen(function* () {
    const reporter = ctx.reporter;
    const outcome = yield* runBreakGlassAuditFlow(ctx.root, ctx.mission, ctx.options);
    if (outcome.kind === "fail") {
      reporter.error(errorMessage(outcome.error));
      return { ok: false, exitCode: 2 };
    }
    for (const w of outcome.warnings) reporter.warn(w);
    reporter.info(`${CLI_NAME} verify: BREAK-GLASS — all gates skipped (audited on ${outcome.commitSha})`);
    reporter.info(`  reason: ${outcome.reason}`);
    if (outcome.msnId) reporter.info(`  msn_id: ${outcome.msnId}`);
    if (outcome.auditCommit) {
      reporter.fixHint("git push origin HEAD  # audit empty commit (no gxt-bypass note)");
    } else {
      reporter.fixHint("git push origin refs/notes/gxt-bypass");
    }
    return { ok: true, exitCode: 0 };
  });
}

/**
 * Structured verify document (JSON, SARIF or JUnit) on stdout. Diagnostics stay on stderr while
 * document stdout is active. JUnit has a case per phase when the phases ran (`result`).
 * A null payload is the empty result of `--changed-missions` when nothing changed.
 */
export function emitVerifyDocument(
  payload: VerifyResultPayload | null,
  options: VerifyPresentContext["options"],
  reporter: Reporter,
  { root, result }: { root?: string; result?: VerifyPhaseResult } = {},
): Effect.Effect<void, never, FsService> {
  return Effect.gen(function* () {
    const format = resolveVerifyExportFormat(options) ?? "json";
    if (format === "json") return reporter.document(JSON.stringify(payload ?? { status: "ok", missions: [] }, null, 2));
    if (format === "junit") return reporter.document(junitXml("gantry-verify", "gantry.verify", payload ? payloadJUnitCases(payload, result) : []));
    const directories = new Set<string>();
    for (const uri of payload ? payloadUris(payload) : []) if (root && (yield* uriIsDirectory(uri, root))) directories.add(uri);
    const findings = payload ? payloadExportFindings(payload, (uri) => uri.endsWith("/") || directories.has(uri)) : [];
    reporter.document(JSON.stringify(sarifLog(CLI_VERSION, findings), null, 2));
  });
}

/** Every path a SARIF log of the payload may name. */
const payloadUris = (payload: VerifyResultPayload): string[] =>
  payload.status === "failed" ? [payload.mission_file_path ?? "", ...payload.findings.map((f) => f.offending_file)].map((uri) => uri.trim()).filter((uri) => uri !== "") : [];

/** Attach the resolved mission from the loaded verify context. */
function withContextFields<T extends VerifyResultPayload>(
  payload: T,
  ctx: VerifyPresentContext,
): T {
  return {
    ...payload,
    mission_file_path: ctx.resolved.missionRel,
    mission_source: ctx.resolved.source,
  };
}

export function presentJsonFromResult(ctx: VerifyPresentContext, run: VerifyRun): Effect.Effect<VerifyPresentResult, never, FsService> {
  return Effect.gen(function* () {
    if (run.ok) yield* clearRemediationSnapshot(ctx.root);
    const payload = withContextFields(
      run.ok ? buildVerifyResultPayloadFromPhaseResult(ctx.root, ctx.mission, run.result) : run.persisted,
      ctx,
    );
    yield* emitVerifyDocument(payload, ctx.options, ctx.reporter, { root: ctx.root, result: run.result });
    return { ok: run.ok, exitCode: payload.exit_code };
  });
}

/** Init failures feed the remediation snapshot too (no msn_id, so the findings breaker never trips). */
function persistedInitFailure(ctx: VerifyPresentContext, error: unknown): Effect.Effect<VerifyFailedPayload, never, FsService> {
  return Effect.gen(function* () {
    const payload = withContextFields(initFailurePayload(error), ctx);
    yield* persistVerifyFailure(ctx.root, payload, { mission_file_path: ctx.options.mission });
    return payload;
  });
}

export function presentJsonInitFailure(
  ctx: VerifyPresentContext,
  error: unknown,
): Effect.Effect<VerifyPresentResult, never, FsService> {
  return Effect.gen(function* () {
    const payload = yield* persistedInitFailure(ctx, error);
    yield* emitVerifyDocument(payload, ctx.options, ctx.reporter, { root: ctx.root });
    return { ok: false, exitCode: payload.exit_code };
  });
}

export function presentHumanInitFailure(
  ctx: VerifyPresentContext,
  thrown: unknown,
): Effect.Effect<VerifyPresentResult, never, FsService> {
  return Effect.gen(function* () {
    const reporter = ctx.reporter;
    const error = thrown;
    const payload = yield* persistedInitFailure(ctx, error);
    if (isRefusal(error)) {
      reporter.error(`[${error.gxtCode}] ${error.message}`);
      if (error.hint) reporter.fixHint(error.hint);
      return { ok: false, exitCode: error.exitCode };
    }
    reporter.error(errorMessage(error));
    return { ok: false, exitCode: payload.exit_code };
  });
}

export function presentHuman(ctx: VerifyPresentContext, run: VerifyRun): Effect.Effect<VerifyPresentResult, never, FsService> {
  return Effect.gen(function* () {
    const reporter = ctx.reporter;
    if (run.ok) {
      yield* clearRemediationSnapshot(ctx.root);
      presentVerifySuccess(reporter, run.result);
      return { ok: true, exitCode: 0 };
    }
    const { failure, persisted } = run;
    reporter.error(`[${persisted.error_code}] ${failure.headline}`);
    for (const line of failure.detail_lines) {
      reporter.error(line.startsWith("---") ? line : `  ${line}`);
    }
    for (const hint of persisted.fix_hints) reporter.fixHint(hint);
    reporter.nextSteps("next actions", persisted.next_actions, failure.tagged_steps);
    return { ok: false, exitCode: persisted.exit_code };
  });
}

/** Interactive --fix: choose among the phase's own hints; code and next steps are the persisted ones. */
export function presentFixInteractive(ctx: VerifyPresentContext, run: VerifyRun): Effect.Effect<VerifyPresentResult, never, FsService> {
  return Effect.gen(function* () {
    if (run.ok) return yield* presentHuman(ctx, run);
    const { failure, persisted } = run;
    const reporter = ctx.reporter;
    reporter.error(`[${persisted.error_code}] verify failed at phase: ${persisted.phase}`);

    const p = prompts;
    const choices = failure.payload.fix_hints.map((hint, i) => ({
      value: String(i),
      label: hint.length > 100 ? `${hint.slice(0, 97)}…` : hint,
      hint,
    }));
    choices.push({ value: "quit", label: "Exit (fix manually)", hint: "" });

    const selected = yield* p.select({
      message: "Choose a remediation step",
      options: choices,
    });

    if (!p.isCancel(selected) && selected !== "quit") {
      const hint = persisted.fix_hints[Number.parseInt(String(selected), 10)];
      if (hint) reporter.fixHint(hint);
    }
    reporter.nextSteps("next actions", persisted.next_actions, failure.tagged_steps);
    return { ok: false, exitCode: persisted.exit_code };
  });
}

function presentVerifySuccess(reporter: Reporter, result: VerifyPhaseSuccess): void {
  reporter.info(`${CLI_NAME} verify: git-proof OK (Planner legislation for ${result.proofMsnId})`);
  for (const w of result.gitProofWarnings ?? []) reporter.warn(w);
  if (result.outcome === "pre_push_stub") {
    reporter.info(
      `${CLI_NAME} verify: legislative stub OK (remote handoff; git-proof passed — run full verify after execution)`,
    );
    return;
  }
  reporter.info(`${CLI_NAME} verify: gate passed`);
  for (const warning of result.traceWarnings) {
    const tag = warning.autoResolved ? "auto-resolved" : "drift";
    reporter.info(
      `  trace: line ${tag} DoD ${warning.row.dodId} — declared ${String(warning.declaredLine)}, found ${String(warning.foundLine)}`,
    );
  }
  if (result.traceEvidenceSkippedUncommitted !== undefined) {
    reporter.info(
      `  trace evidence: ${String(result.traceEvidenceSkippedUncommitted)} uncommitted EXECUTOR_LOG line(s) skipped stale check`,
    );
  }
  if (result.runRecordPath) reporter.info(`${CLI_NAME} verify: run record OK (${result.runRecordPath})`);
  else reporter.info(`${CLI_NAME} verify: trace mapping OK (${result.executorLogPath})`);
}
