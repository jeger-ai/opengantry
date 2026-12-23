import path from "node:path";
import { EXECUTOR_LOG_FILENAME } from "#core/constants.js";
import { toPosixRel } from "#core/posix-path.js";
import { Effect } from "effect";
import type { GitService } from "#git/services.js";
import { gitRun } from "./git-io.js";
import { tmvcRootsForSkill } from "./tmvc-path.js";
import type { Manifest } from "#core/manifest.js";
import type { TraceRow } from "#core/mission-types.js";
import type { ResolvedQuoteLine } from "./trace-quote.js";

export const UNCOMMITTED_BLAME_COMMIT = "0000000000000000000000000000000000000000";

interface TraceEvidenceFailure {
  row: TraceRow;
  attestationCommit: string;
  quoteLine: number;
  stalePaths: string[];
  reason: string;
}

interface TraceEvidenceOptions {
  skipStaleEvidence?: boolean;
}

function executorLogRelPath(executorLogPath: string, repoRoot: string): string {
  const abs = path.resolve(executorLogPath);
  const rel = toPosixRel(repoRoot, abs);
  return rel.length > 0 && !rel.startsWith("..") ? rel : EXECUTOR_LOG_FILENAME;
}

/** Parse `git blame --porcelain` into 1-based line number → commit hash. */
export function parseBlamePorcelainByLine(blameOutput: string): Map<number, string> {
  const byLine = new Map<number, string>();
  const lines = blameOutput.split(/\r?\n/);
  let i = 0;

  while (i < lines.length) {
    const header = lines[i]!;
    const full = /^([0-9a-f]{40})\s+\d+\s+(\d+)\s+(\d+)/.exec(header);
    const short = /^([0-9a-f]{40})\s+\d+\s+(\d+)\s*$/.exec(header);
    if (!full && !short) {
      i += 1;
      continue;
    }
    const commit = (full ?? short)![1]!;
    const finalLine = parseInt((full ?? short)![2]!, 10);
    i += 1;
    if (full) {
      while (i < lines.length && !lines[i]!.startsWith("\t")) {
        i += 1;
      }
    }
    if (i < lines.length && lines[i]!.startsWith("\t")) {
      byLine.set(finalLine, commit);
      i += 1;
      continue;
    }
    if (short) {
      byLine.set(finalLine, commit);
    }
  }

  return byLine;
}

export function readBlamePorcelainByLine(repoRoot: string, executorLogRelPath: string): Effect.Effect<Map<number, string>, never, GitService> {
  return Effect.map(gitRun(repoRoot, ["blame", "--porcelain", "--", executorLogRelPath]), (r) => (r.ok ? parseBlamePorcelainByLine(r.stdout) : new Map()));
}

type DiffSince = { ok: true; paths: string[] } | { ok: false; stderr: string };

/** The TMVC paths changed since `commit` (as gitDiffNameOnlySinceCommit). */
function diffNameOnlySinceCommit(repoRoot: string, commit: string, tmvcRoots: readonly string[]): Effect.Effect<DiffSince, never, GitService> {
  const roots = tmvcRoots.map((r) => r.trim()).filter((r) => r.length > 0);
  if (roots.length === 0) return Effect.succeed({ ok: true, paths: [] });
  return Effect.map(gitRun(repoRoot, ["diff", "--name-only", commit, "--", ...roots]), (r): DiffSince =>
    r.ok ? { ok: true, paths: r.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean) } : { ok: false, stderr: r.stderr.trim() || "git diff failed" },
  );
}

function formatStaleReason(
  row: TraceRow,
  quoteLine: number,
  attestationCommit: string,
  stalePaths: string[],
): string {
  const shortCommit = attestationCommit.slice(0, 7);
  const shown = stalePaths.slice(0, 5);
  const suffix =
    stalePaths.length > shown.length ? ` (+${String(stalePaths.length - shown.length)} more)` : "";
  return (
    `Trace STALE for DoD ${row.dodId} (EXECUTOR_LOG.md line ${String(quoteLine)}, attested at ${shortCommit}): ` +
    `TMVC drift since attestation — ${shown.join(", ")}${suffix}. Re-run gate and append a fresh trace line.`
  );
}

export function verifyTraceEvidenceFreshness(
  repoRoot: string,
  manifest: Manifest,
  skillKey: string | null,
  executorLogPath: string,
  resolvedLines: ResolvedQuoteLine[],
  options: TraceEvidenceOptions = {},
): Effect.Effect<{ failures: TraceEvidenceFailure[]; skippedUncommitted: number }, never, GitService> {
  return Effect.gen(function* () {
  if (options.skipStaleEvidence === true) {
    return { failures: [], skippedUncommitted: 0 };
  }

  const tmvcRoots = tmvcRootsForSkill(manifest, skillKey);
  if (tmvcRoots.length === 0) {
    return { failures: [], skippedUncommitted: 0 };
  }

  const executorLogRel = executorLogRelPath(executorLogPath, repoRoot);
  const blameByLine = yield* readBlamePorcelainByLine(repoRoot, executorLogRel);
  const diffCache = new Map<string, DiffSince>();
  const failures: TraceEvidenceFailure[] = [];
  let skippedUncommitted = 0;

  for (const { row, lineNumber } of resolvedLines) {
    const attestationCommit = blameByLine.get(lineNumber);
    if (!attestationCommit) {
      failures.push({
        row,
        attestationCommit: "unknown",
        quoteLine: lineNumber,
        stalePaths: [],
        reason: `Trace STALE for DoD ${row.dodId}: cannot resolve git blame for EXECUTOR_LOG.md line ${String(lineNumber)}`,
      });
      continue;
    }

    if (attestationCommit === UNCOMMITTED_BLAME_COMMIT) {
      skippedUncommitted += 1;
      continue;
    }

    let diffResult = diffCache.get(attestationCommit);
    if (diffResult === undefined) {
      diffResult = yield* diffNameOnlySinceCommit(repoRoot, attestationCommit, tmvcRoots);
      diffCache.set(attestationCommit, diffResult);
    }

    if (!diffResult.ok) {
      failures.push({
        row,
        attestationCommit,
        quoteLine: lineNumber,
        stalePaths: [],
        reason: `Trace STALE for DoD ${row.dodId}: cannot evaluate TMVC drift since attestation (git diff failed)`,
      });
      continue;
    }

    if (diffResult.paths.length > 0) {
      failures.push({
        row,
        attestationCommit,
        quoteLine: lineNumber,
        stalePaths: diffResult.paths,
        reason: formatStaleReason(row, lineNumber, attestationCommit, diffResult.paths),
      });
    }
  }

  return { failures, skippedUncommitted };
  });
}
