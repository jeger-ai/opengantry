// MSN-0505: what the broker does while its journal writes, when a message is dropped, and with a FIFO as the executable.
import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Effect, Fiber } from "effect";
import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { withAdmissionJournalLock } from "#missions/admission/journal-file.js";
import { brokerRepo, journalTrail, openBroker, spawnMessage, writeMessage, writePolicy } from "./fixtures.js";

const later = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

async function setup() {
  const { root, outside } = brokerRepo();
  return { root, outside, ...(await openBroker(root, writePolicy(path.join(outside, "policy.json")))) };
}

/** Hold the journal's lock, as `gantry verify --record` does, until the returned function runs. */
async function holdJournal(file: string): Promise<() => Promise<void>> {
  let release = (): void => {};
  const until = new Promise<void>((r) => (release = r));
  let held = (): void => {};
  const holding = new Promise<void>((r) => (held = r));
  const done = runTest(withAdmissionJournalLock(file, Effect.andThen(Effect.sync(() => held()), Effect.promise(() => until))), PlatformLive);
  await holding;
  return async () => (release(), void (await done));
}

const openIn = (root: string): string[] =>
  fs.readdirSync("/proc/self/fd").flatMap((fd) => {
    try {
      const target = fs.readlinkSync(`/proc/self/fd/${fd}`);
      return target.startsWith(root) ? [target] : [];
    } catch {
      return [];
    }
  });

test("a revocation while the decision is written voids the request; without one the write happens", async () => {
  for (const revoke of [false, true]) {
    const { root, broker, journalFile } = await setup();
    const release = await holdJournal(journalFile);
    const answer = runTest(broker.handle(writeMessage(broker, root, "a.txt", "x")), PlatformLive);
    await later(100);
    if (revoke) broker.revoke();
    await release();
    const res = await answer;
    assert.equal(res.state, revoke ? "expired" : "confirmed", JSON.stringify(res));
    assert.equal(res.refusal, revoke ? "authority_changed" : null);
    assert.equal(fs.existsSync(path.join(root, "a.txt")), !revoke);
  }
});

test("an interrupted dispatch releases what its check held", { skip: process.platform !== "linux" }, async () => {
  const { root, broker, journalFile } = await setup();
  const msg = writeMessage(broker, root, "a.txt", "x");
  const auth = await runTest(broker.authorize(msg.request, msg.args), PlatformLive);
  assert.ok(auth.kind === "pending");
  const release = await holdJournal(journalFile);
  const fiber = Effect.runFork(Effect.provide(broker.dispatch(auth.pendingId), PlatformLive));
  await later(100);
  assert.deepEqual(openIn(root).filter((f) => !f.includes(".git")), [root], "the parent directory is held while the intent is written");
  const ended = Effect.runPromise(Fiber.interrupt(fiber));
  await later(50);
  await release();
  await ended;
  assert.deepEqual(openIn(root).filter((f) => !f.includes(".git")), []);
  assert.deepEqual(journalTrail(journalFile), ["decision:allow", "effect:dispatch-intent", "effect:failed"], "the write never began");
  assert.equal(fs.existsSync(path.join(root, "a.txt")), false);
});

test("a dispatch cancelled while its command runs is journaled as unknown", { skip: process.platform !== "linux" }, async () => {
  const { root, broker, journalFile } = await setup();
  const msg = spawnMessage(broker, root, ["/bin/sh", "-c", "echo x > started; sleep 30"]);
  const auth = await runTest(broker.authorize(msg.request, msg.args), PlatformLive);
  assert.ok(auth.kind === "pending", JSON.stringify(auth));
  const fiber = Effect.runFork(Effect.provide(broker.dispatch(auth.pendingId), PlatformLive));
  for (let i = 0; i < 100 && !fs.existsSync(path.join(root, "started")); i++) await later(50);
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.deepEqual(journalTrail(journalFile), ["decision:allow", "effect:dispatch-intent", "effect:unknown"]);
});

test("a message effect that never runs does not hold up the end of the broker", async () => {
  const { broker } = await setup();
  void broker.handle({ type: "capabilities" });
  const drained = await Promise.race([runTest(broker.drain(), PlatformLive).then(() => true), later(2000).then(() => false)]);
  assert.equal(drained, true);
});

test("a FIFO as the executable is refused instead of stopping the broker", { skip: process.platform !== "linux" }, () => {
  const { root, outside } = brokerRepo();
  const fifo = path.join(outside, "tool");
  execFileSync("mkfifo", ["-m", "755", fifo]);
  // In a child process: an open that blocks cannot be timed out in this one.
  const here = path.dirname(fileURLToPath(import.meta.url));
  const script = `
    const { checkProcessSpawn } = await import(${JSON.stringify(path.join(here, "../../../packages/missions/src/admission/dispatch.js"))});
    const ref = (p) => ({ path: p, identity: { device: "0", inode: "0" } });
    const r = checkProcessSpawn({ resourceIdentity: { executable: ref(${JSON.stringify(fifo)}), executableDigest: "0".repeat(64), cwd: ref(${JSON.stringify(root)}) } }, { argv: ["tool"], env: {} }, 1000, ${JSON.stringify(outside)}, new AbortController().signal);
    console.log(JSON.stringify(r));`;
  const run = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 15_000 });
  assert.equal(run.error, undefined, "the open did not return");
  assert.match(run.stdout + run.stderr, /tool is not a regular file/);
});
