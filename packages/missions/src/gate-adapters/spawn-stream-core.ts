/**
 * Shared subprocess core for gate adapters: spawn via shell, stream stdout+stderr
 * to `gateLogPath`, and optionally capture stdout in memory (bounded by
 * MAX_IO_BUFFER_BYTES, truncation flagged). Success-substring is checked after
 * close against the written log (fixes multibyte chunk-split false negatives).
 *
 * MSN-0452 (#400 S3.3b): the gate runs through ProcService.spawnScoped; the log is an FsService sink. Both are
 * closed with the scope: an interrupted run stops the gate and all it started (MSN-0487), a finished one leaves alone
 * what the gate left running. A gate killed by a signal reports exit code null, as node's `close` event did.
 *
 * Adapter-layer module: imports only gate.ts, gate-log-writer, and sibling types.
 */
import { Effect, Stream } from "effect";
import { withoutGitRepoEnv } from "#git/git-env.js";
import { FsService, ProcService } from "#git/services.js";
import { gateShell, MAX_IO_BUFFER_BYTES } from "../gate.js";
import { readGateLogAbs } from "../gate-log-writer.js";
import type { GateExecContext, GateExecError } from "./gate-adapter-types.js";

interface SpawnStreamOptions {
  /** Keep a bounded copy of stdout in memory for structured parsing. */
  captureStdout?: boolean;
}

interface SpawnStreamResult {
  exitCode: number | null;
  successSubstringMatched: boolean;
  /** Captured stdout (UTF-8); empty when capture disabled. */
  stdout: string;
  /** True when stdout byte count reached MAX_IO_BUFFER_BYTES and capture stopped. */
  stdoutTruncated: boolean;
}

class BoundedStdoutCapture {
  private readonly chunks: Uint8Array[] = [];
  private bytes = 0;
  truncated = false;

  constructor(
    private readonly enabled: boolean,
    private readonly limit: number,
  ) {}

  push(chunk: Uint8Array): void {
    if (!this.enabled || this.truncated) return;
    const remaining = this.limit - this.bytes;
    if (chunk.length >= remaining) {
      this.chunks.push(chunk.subarray(0, remaining));
      this.bytes = this.limit;
      this.truncated = true;
      return;
    }
    this.chunks.push(chunk);
    this.bytes += chunk.length;
  }

  text(): string {
    return this.enabled ? Buffer.concat(this.chunks).toString("utf8") : "";
  }
}

/** The gate's exit code; one killed by a signal has none. */
const exitCodeOf = (exit: Effect.Effect<number, GateExecError>): Effect.Effect<number | null, GateExecError> =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a gate killed by a signal has a null exit code, as node's close event reported it in 4.x
  Effect.catchTag(exit, "ProcBroken", (e) => (e.signal ? Effect.succeed(null) : Effect.fail(e)));

export function spawnGateStreaming(
  command: string,
  ctx: GateExecContext,
  options: SpawnStreamOptions = {},
): Effect.Effect<SpawnStreamResult, GateExecError, ProcService | FsService> {
  return Effect.gen(function* () {
    const capture = new BoundedStdoutCapture(options.captureStdout === true, MAX_IO_BUFFER_BYTES);
    const exitCode = yield* Effect.scoped(
      Effect.gen(function* () {
        const write = yield* (yield* FsService).openWriteScoped(ctx.gateLogPath);
        const [shell, args] = gateShell(command);
        const child = yield* (yield* ProcService).spawnScoped(shell, args, {
          cwd: ctx.cwd,
          // Same as runGate: no inherited repository location for the gate (MSN-0266).
          env: withoutGitRepoEnv(),
          group: "on-interrupt",
          stdio: ["ignore", "pipe", "pipe"],
        });
        const stdout = Stream.runForEach(child.stdout, (chunk) => {
          capture.push(chunk);
          return write(chunk);
        });
        const stderr = Stream.runForEach(child.stderr, write);
        yield* Effect.all([stdout, stderr], { concurrency: "unbounded" });
        return yield* exitCodeOf(child.exit);
      }),
    );
    const needle = ctx.successSubstring ?? "";
    const logText = yield* readGateLogAbs(ctx.gateLogPath);
    return {
      exitCode,
      successSubstringMatched: needle.length === 0 || logText.includes(needle),
      stdout: capture.text(),
      stdoutTruncated: capture.truncated,
    };
  });
}
