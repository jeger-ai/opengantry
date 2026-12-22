// MSN-0414 (#400 S1.3), MSN-0490 (S6.3): runTest, the one way tests run Effects, returns the value and rejects with the
// original failure, over a layer that answers at once and over one that answers later.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Context, Effect, Layer } from "effect";
import { GXT_ERROR } from "../src/error-codes.js";
import { EXIT_CODE } from "../src/exit-codes.js";
import { refusal } from "../src/refusal.js";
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

for (const [name, layer] of [["a synchronous layer", SyncLayer], ["an asynchronous layer", AsyncLayer]] as const) {
  test(`runTest over ${name} resolves to the value`, async () => {
    assert.equal(await runTest(readTwice, layer), 13);
  });

  test(`runTest over ${name} rejects with the original refusal instance, with its gxtCode and exitCode`, async () => {
    await assert.rejects(runTest(refuses, layer), (e: unknown) => {
      assert.equal(e, refused);
      assert.equal((e as typeof refused).gxtCode, GXT_ERROR.RUN_RECORD_STALE);
      assert.equal((e as typeof refused).exitCode, EXIT_CODE.USAGE);
      return true;
    });
  });
}

test("runTest rejects with a defect as is, and with a failure from building the layer", async () => {
  const bug = new TypeError("bug");
  await assert.rejects(runTest(Effect.die(bug), Layer.empty), (e: unknown) => e === bug);
  const broken = Layer.effect(Probe, Effect.fail(refused));
  await assert.rejects(runTest(readTwice, broken), (e: unknown) => e === refused);
});

test("runTest needs the layer when the effect needs services (a compile-time check)", async () => {
  // @ts-expect-error readTwice needs Probe, so runTest without a layer must not compile.
  const missing = () => runTest(readTwice);
  assert.equal(typeof missing, "function");
  assert.equal(await runTest(readTwice, SyncLayer), 13);
});
