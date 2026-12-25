// MSN-0452 (#400 S3.3b, owner decision: the public type flips now, ahead of S6.1): a gate adapter is an Effect over
// ProcService and FsService. It fails with GateExecError when the gate cannot be run or its log cannot be written.
import type { Effect } from "effect";
import type { FsError, FsService, ProcBroken, ProcService } from "#git/services.js";
import type { VerifyFinding } from "../mission-verify/finding.js";
import type { GateAdapterId } from "#core/gate-adapter.js";

export interface GateExecContext {
  cwd: string;
  /** Repository root for repo-relative `offending_file`; defaults to `cwd`. */
  repoRoot?: string;
  /** Absolute path for streaming gate subprocess I/O. */
  gateLogPath: string;
  successSubstring: string | null;
}

/** The gate passes only with exit code 0, no findings and, when the mission names one, its success text in the log (MSN-0517). */
export interface GateExecutionResult {
  exitCode: number | null;
  adapter_id: GateAdapterId | string;
  findings: VerifyFinding[];
}

/** A gate that could not run (spawn failed) or whose log could not be written. */
export type GateExecError = ProcBroken | FsError;

export type GateExecAdapter = (
  command: string,
  ctx: GateExecContext,
) => Effect.Effect<GateExecutionResult, GateExecError, ProcService | FsService>;
