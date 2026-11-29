// MSN-0414 (#400 S1.3): how tests run Effects. A ported test keeps its inputs and expected values and switches from a
// sync call or `assert.throws(GantryUserError)` to `await runTest(effect)` or `await expectRefusal(effect, code)`.
// Test-only: S1.4 keeps packages/*/src/testing/ out of the tarballs (A1.10).
import { Cause, Effect, Exit, Layer } from "effect";
import type { GxtErrorCode } from "../error-codes.js";
import { isRefusal, type RefusalOf } from "../refusal.js";

function provided<A, E, R, RE>(effect: Effect.Effect<A, E, R>, layer?: Layer.Layer<R, RE>): Effect.Effect<A, E | RE> {
  return Effect.provide(effect, layer ?? (Layer.empty as unknown as Layer.Layer<R, RE>));
}

async function exitOf<A, E, R, RE>(effect: Effect.Effect<A, E, R>, layer?: Layer.Layer<R, RE>): Promise<Exit.Exit<A, E | RE>> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the test kit reads the exit to rethrow or assert the failure itself
  return Effect.runPromiseExit(provided(effect, layer));
}

/** Run `effect` (with `layer` when it needs services) and resolve to its value; reject with the original failure. */
export function runTest<A, E>(effect: Effect.Effect<A, E, never>): Promise<A>;
export function runTest<A, E, R, RE>(effect: Effect.Effect<A, E, R>, layer: Layer.Layer<R, RE>): Promise<A>;
export async function runTest<A, E, R, RE>(effect: Effect.Effect<A, E, R>, layer?: Layer.Layer<R, RE>): Promise<A> {
  const exit = await exitOf(effect, layer);
  if (Exit.isSuccess(exit)) return exit.value;
  const failure = Cause.findErrorOption(exit.cause);
  throw failure._tag === "Some" ? failure.value : Cause.squash(exit.cause);
}

/** Resolve to the refusal `effect` fails with; throw when it succeeds, dies, or refuses with another code. */
export function expectRefusal<C extends GxtErrorCode, A, E>(effect: Effect.Effect<A, E, never>, gxtCode: C): Promise<RefusalOf<C>>;
export function expectRefusal<C extends GxtErrorCode, A, E, R, RE>(effect: Effect.Effect<A, E, R>, gxtCode: C, layer: Layer.Layer<R, RE>): Promise<RefusalOf<C>>;
export async function expectRefusal<C extends GxtErrorCode, A, E, R, RE>(
  effect: Effect.Effect<A, E, R>,
  gxtCode: C,
  layer?: Layer.Layer<R, RE>,
): Promise<RefusalOf<C>> {
  const exit = await exitOf(effect, layer);
  if (Exit.isSuccess(exit)) throw new Error(`expected a ${gxtCode} refusal, but the effect succeeded`);
  const failure = Cause.findErrorOption(exit.cause);
  if (failure._tag !== "Some" || !isRefusal(failure.value) || Cause.hasDies(exit.cause)) {
    throw new Error(`expected a ${gxtCode} refusal, got ${Cause.pretty(exit.cause)}`);
  }
  if (failure.value.gxtCode !== gxtCode) throw new Error(`expected a ${gxtCode} refusal, got ${failure.value.gxtCode}: ${failure.value.message}`);
  return failure.value as RefusalOf<C>;
}
