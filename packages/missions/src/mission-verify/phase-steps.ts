import type { GateExecutionResult } from "../gate-adapters/gate-adapter-types.js";
// MSN-0451 (#400 S3.3a): the git-proof, gate and trace phases as Effects. Git proof and the trace checks are Effects
// since S3.6d and S3.7d. MSN-0452 (#400 S3.3b): the gate adapter and its log are
// Effects over ProcService and FsService.
import { Cause, Effect } from "effect";
import { errorMessage } from "#core/user-error.js";
import { assertPlannerMissionProof } from "../git/git-proof.js";
import { resolveGateWorkDir } from "../gate.js";
import { msnIdOrDefault, type GateSpec, type ParsedMission } from "#core/mission-types.js";
import { type Manifest } from "#core/manifest.js";
import { isPassStatus } from "#core/trace-status.js";
import { verifyTraceEvidenceFreshness } from "../trace-evidence.js";
import { verifyTraceRows } from "../trace-quote.js";
import type {
  GateFailure,
  GitProofFailure,
  TraceFailure,
  TracePendingFailure,
  RunRecordFailure,
} from "./failure.js";
import type { VerifyEvaluation } from "./options.js";
import type { TraceVerifyWarning } from "../trace-quote.js";
import { resolveGateExecAdapter } from "../gate-adapters/registry.js";
import { ensureGateLogPath, readGateLogText } from "../gate-log-writer.js";
import type { FsService, GitService, ProcService } from "#git/services.js";
import { type MissionVerifyRefusal } from "./io.js";

function parseDeclaredAnchorLine(anchor: string): number {
  const n = Number.parseInt(anchor.trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function gitProofFailure(executorLogPath: string, message: string): GitProofFailure {
  return {
    ok: false,
    phase: "git_proof",
    message,
    exitCode: 1,
    executorLogPath,
  };
}

type GitProofOutcome =
  | { kind: "ok"; proofMsnId: string; warnings: string[] }
  | { kind: "fail"; failure: GitProofFailure };

export function evaluateGitProof(
  root: string,
  mission: ParsedMission,
  options: VerifyEvaluation,
  executorLogPath: string,
): Effect.Effect<GitProofOutcome, never, GitService | FsService> {
  const gitProofWarnings: string[] = [];
  // Whatever the proof fails or dies with is the git_proof failure, as in 4.x.
  return assertPlannerMissionProof(root, mission.rawPath, { msnId: mission.msnId ?? undefined, scanDepth: options.scanDepth, baseRef: options.baseRef, warnings: gitProofWarnings }).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: every git-proof failure is the git_proof finding with its message
    Effect.matchCause({
      onFailure: (cause): GitProofOutcome => ({ kind: "fail", failure: gitProofFailure(executorLogPath, errorMessage(Cause.squash(cause))) }),
      onSuccess: (proofMsnId): GitProofOutcome => ({ kind: "ok", proofMsnId, warnings: gitProofWarnings }),
    }),
  );
}

type GatePhaseOutcome =
  | { kind: "ok"; exitCode: number | null; gateLogPath: string; logText: string }
  | { kind: "fail"; exitCode: number | null; gateLogPath: string; logText: string; failure: GateFailure };

export function evaluateGatePhase(
  input: PhaseContext,
  gate: GateSpec,
): Effect.Effect<GatePhaseOutcome, MissionVerifyRefusal, ProcService | FsService> {
  return Effect.gen(function* () {
    const { root, mission, options, executorLogPath } = input;
    const msnId = msnIdOrDefault(mission);
    const { abs: gateLogAbs, rel: gateLogRel } = yield* ensureGateLogPath(root, msnId);
    const adapter = options.gateExecAdapter ?? resolveGateExecAdapter(gate.adapter);
    const cwd = resolveGateWorkDir(root, options);

    const result = yield* adapter(gate.command, {
      cwd,
      repoRoot: root,
      gateLogPath: gateLogAbs,
      successSubstring: gate.successSubstring,
    });

    const logText = yield* readGateLogText(root, gateLogRel);
    return gateOutcome(result, gate, executorLogPath, gateLogRel, logText);
  });
}

function gateOutcome(
  result: GateExecutionResult,
  gate: GateSpec,
  executorLogPath: string,
  gateLogRel: string,
  logText: string,
): GatePhaseOutcome {
  // An adapter of a library user may report a failure by its exit code alone; no findings is not a pass.
  if (result.exitCode === 0 && result.findings.length === 0 && (!gate.successSubstring || logText.includes(gate.successSubstring))) {
    return {
      kind: "ok",
      exitCode: result.exitCode,
      gateLogPath: gateLogRel,
      logText,
    };
  }

  return {
    kind: "fail",
    exitCode: result.exitCode,
    gateLogPath: gateLogRel,
    logText,
    failure: {
      ok: false,
      phase: "gate",
      message: "GATE FAILED",
      exitCode: 1,
      executorLogPath,
      gateCommand: gate.command,
      gateOutput: logText,
      gateAdapter: gate.adapter,
      gateExitCode: result.exitCode ?? undefined,
      gateLogPath: gateLogRel,
      adapterFindings: result.findings,
    },
  };
}

export type TracePhaseOutcome =
  | { kind: "ok"; warnings: TraceVerifyWarning[]; skippedUncommitted: number }
  | { kind: "fail"; failure: TracePendingFailure | TraceFailure | RunRecordFailure };

export interface PhaseContext {
  root: string;
  manifest: Manifest;
  mission: ParsedMission;
  options: VerifyEvaluation;
  executorLogPath: string;
}

export function evaluateTracePhase(input: PhaseContext): Effect.Effect<TracePhaseOutcome, MissionVerifyRefusal, GitService | FsService> {
  return Effect.gen(function* () {
  const { root, manifest, mission, options, executorLogPath } = input;
  const hasPending = mission.traceRows.some((row) => !isPassStatus(row.status));
  if (hasPending) {
    return {
      kind: "fail",
      failure: {
        ok: false,
        phase: "trace_pending",
        message:
          "Trace rows still PENDING or FAIL — executor must execute, update mission trace row, then verify",
        exitCode: 1,
        executorLogPath,
        gateCommand: mission.gate?.command,
      },
    };
  }

  const traceResult = yield* verifyTraceRows(executorLogPath, mission.traceRows, {
    fuzzyNumericAnchor: options.fuzzyTrace === true,
    strictTrace: options.strictTrace === true,
  });

  if (traceResult.failures.length > 0) {
    const first = traceResult.failures[0]!;
    return {
      kind: "fail",
      failure: {
        ok: false,
        phase: "trace",
        message: first.reason,
        exitCode: 1,
        executorLogPath,
        traceKind: first.kind,
        traceQuote: first.row.traceQuote,
        declaredLine: parseDeclaredAnchorLine(first.row.anchor),
      },
    };
  }

  const evidence = yield* verifyTraceEvidenceFreshness(
    root,
    manifest,
    mission.skillKey,
    executorLogPath,
    traceResult.resolvedLines,
    { skipStaleEvidence: options.skipStaleEvidence === true },
  );

  if (evidence.failures.length > 0) {
    const first = evidence.failures[0]!;
    return {
      kind: "fail",
      failure: {
        ok: false,
        phase: "trace",
        message: first.reason,
        exitCode: 1,
        executorLogPath,
        traceKind: "stale_evidence",
        traceQuote: first.row.traceQuote,
        declaredLine: parseDeclaredAnchorLine(first.row.anchor),
      },
    };
  }

  return { kind: "ok", warnings: traceResult.warnings, skippedUncommitted: evidence.skippedUncommitted } satisfies TracePhaseOutcome;
  });
}
