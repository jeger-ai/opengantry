// MSN-0411 probe (missions): time comes from Clock, so TestClock can drive deadlines instead of Date.now/setTimeout.
import { Clock, Duration, Effect } from "effect";

export const deadlineFrom = (ttl: Duration.Input): Effect.Effect<number> =>
  Effect.map(Clock.currentTimeMillis, (now) => now + Duration.toMillis(Duration.fromInputUnsafe(ttl)));

export const isExpired = (deadline: number): Effect.Effect<boolean> =>
  Effect.map(Clock.currentTimeMillis, (now) => now >= deadline);

export const waitThenCheck = (deadline: number) => Effect.sleep("5 millis").pipe(Effect.andThen(isExpired(deadline)));
