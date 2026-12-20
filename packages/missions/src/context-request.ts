import path from "node:path";
import { Effect } from "effect";
import { type FsError, FsService } from "#git/services.js";
import { toPosixRel } from "#core/posix-path.js";
import { EXECUTOR_LOG_FILENAME } from "#core/constants.js";
import { gitStagePath } from "#git/git-staged.js";
import { ensureExecutorLogExists } from "./repair.js";

type ContextRequestStatus = "PENDING" | "ACCEPTED" | "REJECTED";

interface ContextRequestEntry {
  status: ContextRequestStatus;
  paths: string[];
  reason: string;
  proposed?: string[];
  msnId?: string;
}

interface AppendContextRequestOptions {
  executorLogPath: string;
  entry: ContextRequestEntry;
}

function formatPathList(paths: readonly string[]): string {
  return paths.map((p) => `\`${p}\``).join(", ");
}

/** Grep-friendly single-line EXECUTOR_LOG scaffold per RULES §4. */
export function formatContextRequestLine(entry: ContextRequestEntry): string {
  const pathsPart = formatPathList(entry.paths);
  let line = `- Context Request ${entry.status}: ${pathsPart} — ${entry.reason.trim()}`;
  if (entry.proposed && entry.proposed.length > 0) {
    line += ` | proposed: ${formatPathList(entry.proposed)}`;
  }
  if (entry.msnId?.trim()) {
    line += ` | msn=${entry.msnId.trim()}`;
  }
  return line;
}

/** Append the request line to EXECUTOR_LOG.md (created when missing) through FsService's append handle. */
export function appendContextRequest(options: AppendContextRequestOptions): Effect.Effect<string, FsError, FsService> {
  return Effect.gen(function* () {
    const { executorLogPath, entry } = options;
    yield* ensureExecutorLogExists(executorLogPath);
    const line = formatContextRequestLine(entry);
    const bytes = new TextEncoder().encode(line.endsWith("\n") ? line : `${line}\n`);
    yield* Effect.scoped(
      Effect.gen(function* () {
        const handle = yield* (yield* FsService).openAppendScoped(executorLogPath, { mode: 0o644 });
        for (let at = 0; at < bytes.length; ) at += yield* handle.write(bytes, at);
      }),
    );
    return line;
  });
}

export function executorLogRepoRelative(repoRoot: string, executorLogPath: string): string {
  const abs = path.resolve(executorLogPath);
  const rel = toPosixRel(repoRoot, abs);
  if (rel.length > 0 && !rel.startsWith("..")) return rel;
  return EXECUTOR_LOG_FILENAME;
}

export function stageExecutorLogIfRequested(
  repoRoot: string,
  executorLogPath: string,
  stage: boolean,
): Effect.Effect<{ staged: boolean; repoRel: string; stderr: string }> {
  const repoRel = executorLogRepoRelative(repoRoot, executorLogPath);
  if (!stage) return Effect.succeed({ staged: false, repoRel, stderr: "" });
  // gitStagePath is the git package's staged-path helper; it runs inside this Effect.
  return Effect.sync(() => {
    const r = gitStagePath(repoRoot, repoRel);
    return { staged: r.ok, repoRel, stderr: r.stderr };
  });
}
