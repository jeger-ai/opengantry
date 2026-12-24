import { Effect } from "effect";
import { Reporter } from "../output/reporter.js";
import { assertMissionGatePresent, parseMissionFile } from "#missions/mission/parser.js";
import { emitPinnedMissionBanner, resolveMissionArgEffect } from "./mission-arg.js";
import { loadWorkspaceEffect } from "#missions/workspace.js";
import { evaluateVerifyPhases, type VerifyPhaseResult } from "#missions/mission-verify/engine.js";
import type { VerifyOptions } from "./verify-options.js";
import { msnIdOrDefault } from "#core/mission-types.js";
import { writeExportEnvelope } from "#plane/ledger-export.js";
import type { FsError, FsService, GitService, NotARepository } from "#git/services.js";
import { type CommandEnv, settled } from "../output/command-boundary.js";
import { runRecordDigest, type RunRecord } from "#core/run-record.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { appendLedgerIfEnabled, ledgerFailureLine, type LedgerAppendOutcome } from "#missions/ledger/ledger-append.js";
import type { LedgerEntryKind } from "#plane/ledger-entry.js";
import {
  buildVerifyResultPayload,
  initFailurePayload,
  verifyFailure,
  type VerifyResultPayload,
} from "#missions/mission-verify/payload.js";
import { persistVerifyFailure } from "#missions/mission-verify/remediation-pipeline.js";
import { missionRunRecord, runRecordRelPath } from "#missions/mission-verify/run-record.js";
import {
  resolveVerifySink,
  presentBreakGlassHuman,
  presentBreakGlassJson,
  presentFixInteractive,
  presentHuman,
  presentHumanInitFailure,
  presentJsonFromResult,
  presentJsonInitFailure,
} from "./verify-presenters.js";
import type { VerifyPresentContext, VerifyRun } from "./verify-presenters.js";

type LoadFailure = NotARepository | FsError | Refusal;

function loadVerifyContext(options: VerifyOptions, reporter: Reporter): Effect.Effect<VerifyPresentContext, LoadFailure, GitService | FsService> {
  return Effect.gen(function* () {
    const { root, manifest } = yield* loadWorkspaceEffect();
    const resolved = yield* resolveMissionArgEffect(root, options.mission);
    const mission = yield* parseMissionFile(root, resolved.missionRel);
    return { root, manifest, mission, resolved, options: { ...options, mission: resolved.missionRel }, reporter };
  });
}

const evaluate = (ctx: VerifyPresentContext) =>
  Effect.gen(function* () {
    yield* assertMissionGatePresent(ctx.mission);
    const result = yield* evaluateVerifyPhases(ctx.root, ctx.mission, ctx.options, ctx.manifest);
    if (ctx.options.record === true && result.ok && result.outcome === "full") {
      ctx.reporter.info(`gantry verify --record: wrote ${runRecordRelPath(result.proofMsnId)}; commit it (RULES §3)`);
    }
    return result;
  });

/** The run record a pass was judged by (or wrote with --record); null for trace-row missions and stubs. */
const passRunRecord = (ctx: VerifyPresentContext, result: VerifyPhaseResult): Effect.Effect<RunRecord | null, never, FsService> =>
  result.ok && result.runRecordPath ? missionRunRecord(ctx.root, result.proofMsnId) : Effect.succeed(null);

/** `--export`: the envelope 2.0 over the run record of a pass (ADR-0061); a failed verify keeps its own report and writes none. */
const exportEnvelopeIfRequested = (ctx: VerifyPresentContext, run: VerifyRun) =>
  Effect.gen(function* () {
    const out = ctx.options.exportPath?.trim();
    if (!out) return;
    if (!run.ok) {
      ctx.reporter.warn("gantry verify --export: verify failed; no envelope written");
      return;
    }
    const record = yield* passRunRecord(ctx, run.result);
    if (!record) return yield* refusal(GXT_ERROR.INVALID_ARGUMENT, `gantry verify --export needs the mission's committed run record (${runRecordRelPath(run.result.proofMsnId)}); run gantry verify --record and commit it`, { exitCode: 2 });
    ctx.reporter.info(`gantry verify --export: wrote ${yield* writeExportEnvelope(ctx.root, record, out, ctx.options.sign === true)}`);
  });

function warnOnLedgerFailure(ctx: VerifyPresentContext, outcome: LedgerAppendOutcome<LedgerEntryKind>): void {
  const line = ledgerFailureLine(outcome);
  if (line !== null) ctx.reporter.warn(line);
}

const appendVerifyOutcomeLedger = (ctx: VerifyPresentContext, result: VerifyPhaseResult) =>
  Effect.gen(function* () {
    const msnId = msnIdOrDefault(ctx.mission);
    if (!result.ok) {
      const appended = yield* settled(appendLedgerIfEnabled(ctx.root, "verify_findings", msnId, { failed_gate: result.phase, message: result.message }));
      if (appended.ok) warnOnLedgerFailure(ctx, appended.value); // else the config is broken: the failed verify keeps its own report
      return;
    }
    const record = yield* passRunRecord(ctx, result);
    const payload = record ? { verify_status: "passed", run_record_sha256: runRecordDigest(record) } : { verify_status: "passed" };
    warnOnLedgerFailure(ctx, yield* appendLedgerIfEnabled(ctx.root, "receipt", msnId, payload));
  });

/** Settle the run: a failure becomes its final shape once and is persisted (findings breaker). */
const settleRun = (ctx: VerifyPresentContext, result: VerifyPhaseResult) =>
  Effect.gen(function* () {
    if (result.ok) return { ok: true, result } satisfies VerifyRun;
    const failure = verifyFailure(ctx.root, ctx.mission, result);
    const meta = { mission_file_path: ctx.resolved.missionRel, ...(ctx.mission.msnId ? { msn_id: ctx.mission.msnId } : {}) };
    const persisted = yield* persistVerifyFailure(ctx.root, failure.payload, meta);
    return { ok: false, result, failure, persisted } satisfies VerifyRun;
  });

/** Unified verify orchestration: load once, evaluate once, present by sink. The reporter is the run's one. */
export function runVerifyCore(options: VerifyOptions, reporter: Reporter = Reporter.forVerify(options)) {
  return Effect.gen(function* () {
    const ctx = yield* loadVerifyContext(options, reporter);
    const sink = resolveVerifySink(ctx.options);
    const json = sink === "json" || sink === "break_glass_json";
    emitPinnedMissionBanner(ctx.resolved, { json }, ctx.reporter);
    const initFailure = (error: unknown) => (json ? presentJsonInitFailure(ctx, error) : presentHumanInitFailure(ctx, error));

    if (sink === "break_glass_json") return yield* presentBreakGlassJson(ctx);
    if (sink === "break_glass_human") return yield* presentBreakGlassHuman(ctx);

    const evaluated = yield* settled(evaluate(ctx));
    if (!evaluated.ok) return yield* initFailure(evaluated.error);
    const run = yield* settleRun(ctx, evaluated.value);
    yield* appendVerifyOutcomeLedger(ctx, run.result);
    const exported = yield* settled(exportEnvelopeIfRequested(ctx, run));
    if (!exported.ok) return yield* initFailure(exported.error);
    if (sink === "json") return yield* presentJsonFromResult(ctx, run);
    return yield* sink === "fix_interactive" ? presentFixInteractive(ctx, run) : presentHuman(ctx, run);
  });
}

/** The verify payload alone, for the MCP tool: any failure to load or run is a failed payload. */
export function verifyResultPayloadFromOptions(options: VerifyOptions): Effect.Effect<VerifyResultPayload, never, CommandEnv> {
  const body = Effect.gen(function* () {
    const { root, manifest } = yield* loadWorkspaceEffect();
    const resolved = yield* resolveMissionArgEffect(root, options.mission);
    const mission = yield* parseMissionFile(root, resolved.missionRel);
    yield* assertMissionGatePresent(mission);
    const payload = yield* buildVerifyResultPayload(root, manifest, mission, { ...options, mission: resolved.missionRel });
    return { ...payload, mission_file_path: resolved.missionRel, mission_source: resolved.source };
  });
  return Effect.map(settled(body), (r) => (r.ok ? r.value : initFailurePayload(r.error)));
}
