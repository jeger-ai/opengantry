// MSN-0446 (#400 S3.1a, ADR-0064 §4a): the clock of the sync bridge layer (PlatformSyncLive). Deleted with it (S6.3).
import { Clock, Duration, Effect, Layer } from "effect";

/**
 * The live clock with a sleep that parks the thread (Atomics.wait, not a busy-spin), as 4.x's ledger CAS backoff did:
 * a Schedule delay (Clock.sleep) then runs under `Effect.runSync` (MSN-0446, #400 S3.1a). Time reads are the live ones.
 */
export const ClockSyncLive = Layer.effect(
  Clock.Clock,
  Effect.clockWith((live) =>
    Effect.succeed<Clock.Clock>({
      currentTimeMillisUnsafe: () => live.currentTimeMillisUnsafe(),
      currentTimeMillis: live.currentTimeMillis,
      currentTimeNanosUnsafe: () => live.currentTimeNanosUnsafe(),
      currentTimeNanos: live.currentTimeNanos,
      monotonicTimeNanosUnsafe: () => live.monotonicTimeNanosUnsafe(),
      monotonicTimeNanos: live.monotonicTimeNanos,
      sleep: (duration) => Effect.sync(() => void Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Duration.toMillis(duration))),
    }),
  ),
);
