// MSN-0414 (#400 S1.3, ADR-0064 §4a): the only way unported code runs ported code. The layer is an argument, so core
// imports no I/O and no git layer (RULE-CORE-NO-GIT-LAYER). Both bridges rethrow the original failure instance, so an
// unported caller that tests gxtCode or exitCode sees the refusal itself, never a FiberFailure or a Cause. Each
// bridge is deleted with the PR that ports its last caller (the `bridges` inventory row is 0 at S6.8).
import { Cause, Effect, Exit, type Layer } from "effect";

function rethrow<E>(cause: Cause.Cause<E>): never {
  const failure = Cause.findErrorOption(cause);
  if (failure._tag === "Some") throw failure.value;
  // A defect (including the AsyncFiberError of runSync over an async layer) or an interruption.
  throw Cause.squash(cause);
}

/**
 * Run `effect` synchronously with `layer` (PlatformSyncLive) and return its value, or throw its original failure.
 * Over an async layer it throws the AsyncFiberError defect: the caller must use runBridgePromise instead.
 */
export function runBridgeSync<A, E, R, RE>(effect: Effect.Effect<A, E, R>, layer: Layer.Layer<R, RE>): A {
  const exit = Effect.runSyncExit(Effect.provide(effect, layer));
  if (Exit.isSuccess(exit)) return exit.value;
  return rethrow(exit.cause);
}

/** Run `effect` with `layer` (PlatformLive) and resolve to its value, or reject with its original failure. */
export async function runBridgePromise<A, E, R, RE>(effect: Effect.Effect<A, E, R>, layer: Layer.Layer<R, RE>): Promise<A> {
  const exit = await Effect.runPromiseExit(Effect.provide(effect, layer));
  if (Exit.isSuccess(exit)) return exit.value;
  return rethrow(exit.cause);
}
