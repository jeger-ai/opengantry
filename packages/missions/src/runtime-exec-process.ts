import crypto from "node:crypto";
import { Effect, Fiber, Stream } from "effect";
import { ProcService } from "#git/services.js";

interface CaptureOptions {
  command: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  streamOutput: boolean;
  timeoutMs?: number;
  /** Telemetry hooks (MSN-0463: Effects, so the writer goes through FsService). */
  onSpawn: (pid: number | null) => Effect.Effect<void>;
  onChunk: (stream: "stdout" | "stderr", chunk: Buffer, seq: number) => Effect.Effect<void>;
  onRuntimeError: (message: string, errno: string | null) => Effect.Effect<void>;
}

interface CaptureExit {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
}

/** How long output may still arrive once the child has exited (a descendant can hold its pipes open). */
const DRAIN_GRACE = "2 seconds";

export function hashProcessChunk(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Run a child with stdin ignored and its stdout and stderr captured chunk by chunk, numbered in one sequence (MSN-0456:
 * over ProcService.spawnScoped). The timeout sends SIGTERM to the child alone and waits for its exit, as before.
 */
export function captureProcess(o: CaptureOptions): Effect.Effect<CaptureExit, never, ProcService> {
  return Effect.scoped(
    Effect.gen(function* () {
      const proc = yield* ProcService;
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a failed spawn is the runtime_error event, not a failure
      const spawned = yield* Effect.result(proc.spawnScoped(o.command, o.argv, { cwd: o.cwd, env: o.env, group: false, stdio: ["ignore", "pipe", "pipe"] }));
      if (spawned._tag === "Failure") {
        yield* o.onSpawn(null);
        yield* o.onRuntimeError(spawned.failure.message, spawned.failure.code ?? null);
        return { code: null, signal: null, timedOut: false };
      }
      const child = spawned.success;
      yield* o.onSpawn(child.pid);
      let seq = 0;
      const tagged = (stream: "stdout" | "stderr", s: Stream.Stream<Uint8Array, unknown>) => Stream.map(s, (bytes) => ({ stream, chunk: Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength) }));
      const pump = yield* Stream.merge(tagged("stdout", child.stdout), tagged("stderr", child.stderr)).pipe(
        Stream.runForEach(({ stream, chunk }) =>
          Effect.flatMap(
            Effect.sync(() => {
              seq += 1;
              if (o.streamOutput) (stream === "stdout" ? process.stdout : process.stderr).write(chunk);
              return seq;
            }),
            (n) => o.onChunk(stream, chunk, n),
          ),
        ),
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broken pipe ends the capture; the exit still decides
        Effect.ignore,
        Effect.forkScoped,
      );
      const ms = o.timeoutMs;
      const limited = ms !== undefined && Number.isFinite(ms) && ms > 0;
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a signal at exit is a value of the capture
      const exitOf = Effect.result(child.exit).pipe(
        Effect.map((r): Omit<CaptureExit, "timedOut"> => (r._tag === "Success" ? { code: r.success, signal: null } : { code: null, signal: r.failure.signal ?? null })),
      );
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the timeout is the timed-out result
      const first = limited ? yield* Effect.timeoutOption(exitOf, ms) : yield* Effect.asSome(exitOf);
      let exit: Omit<CaptureExit, "timedOut">;
      if (first._tag === "Some") exit = first.value;
      else {
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a child already gone needs no signal
        yield* Effect.ignore(child.signal("SIGTERM"));
        exit = yield* exitOf;
      }
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: output a descendant still holds open is not waited for
      yield* Effect.timeoutOption(Fiber.join(pump), DRAIN_GRACE);
      return { ...exit, timedOut: first._tag === "None" };
    }),
  );
}
