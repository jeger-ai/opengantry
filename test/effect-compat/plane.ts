// MSN-0411 probe (plane): TransientIo is retried with a bounded Schedule, NotFound is not (spec §4 retries).
import { Data, Effect, Schedule } from "effect";

export class TransientIo extends Data.TaggedError("TransientIo")<{ readonly path: string }> {}
export class NotFound extends Data.TaggedError("NotFound")<{ readonly path: string }> {}

export const ledgerPolicy = Schedule.max([Schedule.exponential("10 millis"), Schedule.recurs(4)]);

export const casWrite = (write: Effect.Effect<void, TransientIo | NotFound>): Effect.Effect<void, TransientIo | NotFound> =>
  write.pipe(
    Effect.retry({
      schedule: ledgerPolicy,
      while: (error) => error._tag === "TransientIo",
    }),
  );
