// MSN-0414 (#400 S1.3, A1.8): the bridges keep the failure's identity; runBridgeSync works over a sync layer and fails
// loudly over an async one. PlatformSyncLive and PlatformLive arrive in S1.4, which re-runs these cases on them; here
// a stand-in service has a sync layer (Effect.sync) and an async one (Effect.promise), the shapes the two layers have.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Cause, Context, Effect, Layer } from "effect";
import { GXT_ERROR } from "../src/error-codes.js";
import { EXIT_CODE } from "../src/exit-codes.js";
import { refusal } from "../src/refusal.js";
import { runBridgePromise, runBridgeSync } from "../src/run-bridge.js";
import { runTest } from "../src/testing/run-test.js";

class Probe extends Context.Service<Probe, { readonly read: (n: number) => Effect.Effect<number> }>()("test/Probe") {}

const SyncLayer = Layer.succeed(Probe, { read: (n) => Effect.sync(() => n + 1) });
const AsyncLayer = Layer.succeed(Probe, { read: (n) => Effect.promise(() => Promise.resolve(n + 1)) });
const readTwice = Effect.gen(function* () {
  const probe = yield* Probe;
  return (yield* probe.read(1)) + (yield* probe.read(10));
});
const refused = refusal(GXT_ERROR.RUN_RECORD_STALE, "stale run record", { hint: "re-record", exitCode: EXIT_CODE.USAGE });
const refuses = Effect.gen(function* () {
  yield* (yield* Probe).read(0);
  return yield* Effect.fail(refused);
});

test("runBridgeSync over the sync layer returns the value", () => {
  assert.equal(runBridgeSync(readTwice, SyncLayer), 13);
});

test("runBridgeSync rethrows the original refusal instance, with its gxtCode and exitCode", () => {
  assert.throws(() => runBridgeSync(refuses, SyncLayer), (e: unknown) => {
    assert.equal(e, refused);
    assert.equal((e as typeof refused).gxtCode, GXT_ERROR.RUN_RECORD_STALE);
    assert.equal((e as typeof refused).exitCode, EXIT_CODE.USAGE);
    return true;
  });
});

test("runBridgeSync rethrows a defect as is, and a failure from building the layer", () => {
  const bug = new TypeError("bug");
  assert.throws(() => runBridgeSync(Effect.die(bug), Layer.empty), (e: unknown) => e === bug);
  const broken = Layer.effect(Probe, Effect.fail(refused));
  assert.throws(() => runBridgeSync(readTwice, broken), (e: unknown) => e === refused);
});

test("runBridgeSync over the async layer fails loudly with the AsyncFiberError", () => {
  assert.throws(() => runBridgeSync(readTwice, AsyncLayer), (e: unknown) => Cause.isAsyncFiberError(e));
});

test("runBridgePromise over the async layer resolves, and rejects with the original refusal instance", async () => {
  assert.equal(await runBridgePromise(readTwice, AsyncLayer), 13);
  assert.equal(await runBridgePromise(readTwice, SyncLayer), 13);
  await assert.rejects(runBridgePromise(refuses, AsyncLayer), (e: unknown) => e === refused);
  const bug = new RangeError("bug");
  await assert.rejects(runBridgePromise(Effect.die(bug), Layer.empty), (e: unknown) => e === bug);
});

test("runTest needs the layer when the effect needs services (a compile-time check)", async () => {
  // @ts-expect-error readTwice needs Probe, so runTest without a layer must not compile.
  const missing = () => runTest(readTwice);
  assert.equal(typeof missing, "function");
  assert.equal(await runTest(readTwice, SyncLayer), 13);
});
