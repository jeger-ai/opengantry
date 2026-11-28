// MSN-0411 probe (cage): a scoped resource (a temp directory) under acquireRelease; the finalizer runs when the scope
// closes, on success, failure or interruption (spec §4 signals).
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect, Exit, Scope } from "effect";

export const tempDirScoped: Effect.Effect<string, never, Scope.Scope> = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(path.join(os.tmpdir(), "cage-probe-"))),
  (dir) => Effect.sync(() => rmSync(dir, { recursive: true, force: true })),
);

export const withTempDir = <A, E, R>(use: (dir: string) => Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.scoped(Effect.flatMap(tempDirScoped, use));

export const manualScope = Effect.gen(function* () {
  const scope = yield* Scope.make();
  const dir = yield* Scope.provide(scope)(tempDirScoped);
  yield* Scope.close(scope, Exit.void);
  return dir;
});
