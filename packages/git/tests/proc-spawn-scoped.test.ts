// MSN-0439 (#400 S2.7): ProcService.spawnScoped on PlatformLive, the options the admission launch and dispatch spawns
// need: the process group, held and output fds, argv0, a signal that does not escalate, and the signal and spawn errno
// on ProcBroken.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { Effect, Fiber, type Scope, Stream } from "effect";
import { runBridgePromise } from "#core/run-bridge.js";
import { PlatformLive } from "../src/platform.js";
import { type ProcHandle, type ProcOptions, ProcService } from "../src/services.js";

const tmp = mkdtempSync(path.join(os.tmpdir(), "og-spawn-scoped-"));
after(() => rmSync(tmp, { recursive: true, force: true }));
const NODE = process.execPath;
const text = (s: Stream.Stream<Uint8Array, unknown>) => Effect.map(Stream.runCollect(s), (c) => Buffer.concat([...c]).toString());
const run = <A, E>(f: (p: ProcService["Service"]) => Effect.Effect<A, E, Scope.Scope>) =>
  runBridgePromise(Effect.scoped(Effect.flatMap(Effect.service(ProcService), f)), PlatformLive);
const spawned = (script: string, options: ProcOptions = {}) => (p: ProcService["Service"]) => p.spawnScoped(NODE, ["-e", script], options);
const then = <A, E>(script: string, options: ProcOptions, f: (h: ProcHandle) => Effect.Effect<A, E, Scope.Scope>) => (p: ProcService["Service"]) => Effect.flatMap(spawned(script, options)(p), f);
const pgid = (pid: number) => execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();

test("spawnScoped: a child leads its own group by default, and stays in this process's group with group: false", async () => {
  const groupOf = (options: ProcOptions) => run(then("setInterval(() => {}, 1000)", options, (h) => Effect.sync(() => [h.pid, pgid(h.pid)] as const)));
  const [own, ownGroup] = await groupOf({});
  assert.equal(ownGroup, String(own));
  assert.equal((await groupOf({ group: false }))[1], pgid(process.pid));
});

test("spawnScoped: a held fd reaches the child as fd 3, an output fd is read through output(n), argv0 is the child's", async () => {
  const file = path.join(tmp, "held.txt");
  const held = openSync(file, "w");
  try {
    const script = "require('fs').writeSync(3, 'held'); require('fs').writeSync(4, process.argv0)";
    const out = await run(then(script, { fds: [held, "output"], argv0: "fixture-name" }, (h) => Effect.zip(text(h.output(4)), h.exit)));
    assert.deepEqual(out, ["fixture-name", 0]);
  } finally {
    closeSync(held);
  }
  assert.equal(readFileSync(file, "utf8"), "held");
});

test("spawnScoped: signal() sends without escalating to SIGKILL", async () => {
  const trap = "process.on('SIGTERM', () => setTimeout(() => { process.stdout.write('done'); process.exit(0); }, 3500)); setInterval(() => {}, 1000); process.stdout.write('up')";
  const out = await run((p) =>
    Effect.gen(function* () {
      const h = yield* spawned(trap)(p);
      const chunks: string[] = [];
      const reading = yield* Effect.forkScoped(Stream.runForEach(h.stdout, (b) => Effect.sync(() => chunks.push(Buffer.from(b).toString()))));
      while (!chunks.join("").includes("up")) yield* Effect.sleep("20 millis");
      yield* h.signal("SIGTERM");
      const code = yield* h.exit;
      yield* Fiber.join(reading);
      return [code, chunks.join("")] as const;
    }),
  );
  assert.deepEqual(out, [0, "updone"]);
});

test("spawnScoped: ProcBroken names the signal that killed the child, and the errno of a spawn that failed", async () => {
  const killed = await run((p) => Effect.flip(then("process.kill(process.pid, 'SIGKILL')", {}, (h) => h.exit)(p)));
  assert.equal(killed.signal, "SIGKILL");
  const missing = await run((p) => Effect.flip(p.spawnScoped(path.join(tmp, "no-such-command"), [])));
  assert.equal(missing.code, "ENOENT");
});
