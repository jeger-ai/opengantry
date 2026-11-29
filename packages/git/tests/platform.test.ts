// MSN-0415 (#400 S1.4): the bridge cases of S1.3 on the real layers (A1.8), what only the live layers can show
// (no temp file left behind, a closed scope kills its child, a replaced lock is left alone), and A1.9.
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Cause, Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { runBridgePromise, runBridgeSync } from "#core/run-bridge.js";
import { PlatformLive, PlatformSyncLive } from "../src/platform.js";
import { FsService, GitService, ProcService } from "../src/services.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gantry-platform-")));
after(() => rmSync(tmp, { recursive: true, force: true }));
const repoRootOf = (cwd: string) => Effect.flatMap(Effect.service(GitService), (g) => g.repoRoot(cwd));

test("A1.8: runBridgeSync over PlatformSyncLive returns the value; over PlatformLive it fails with the AsyncFiberError", () => {
  assert.equal(runBridgeSync(repoRootOf(ROOT), PlatformSyncLive), realpathSync(ROOT).replace(/\/$/, ""));
  assert.throws(() => runBridgeSync(repoRootOf(ROOT), PlatformLive), (e: unknown) => Cause.isAsyncFiberError(e));
});

test("A1.8: runBridgePromise over PlatformLive returns the value, and both bridges rethrow the original refusal", async () => {
  assert.equal(await runBridgePromise(repoRootOf(ROOT), PlatformLive), realpathSync(ROOT).replace(/\/$/, ""));
  const r = refusal(GXT_ERROR.VERIFY_FAILED, "no");
  const refuses = Effect.flatMap(repoRootOf(ROOT), () => Effect.fail(r));
  assert.throws(() => runBridgeSync(refuses, PlatformSyncLive), (e: unknown) => e === r);
  await assert.rejects(runBridgePromise(refuses, PlatformLive), (e: unknown) => e === r);
});

for (const [name, bridge] of [
  ["PlatformSyncLive", (e: Effect.Effect<unknown, unknown, FsService>) => Promise.resolve().then(() => runBridgeSync(e, PlatformSyncLive))],
  ["PlatformLive", (e: Effect.Effect<unknown, unknown, FsService>) => runBridgePromise(e, PlatformLive)],
] as const) {
  test(`${name}: writeAtomic leaves no temp file, and a failed write leaves the target as it was`, async () => {
    const dir = mkdtempSync(path.join(tmp, "atomic-"));
    const target = path.join(dir, "state.json");
    writeFileSync(target, "before");
    await bridge(Effect.flatMap(Effect.service(FsService), (f) => f.writeAtomic(target, "after", { durable: true })));
    assert.deepEqual(readdirSync(dir), ["state.json"]);
    assert.equal(readFileSync(target, "utf8"), "after");
    const intoMissingDir = path.join(dir, "missing", "x.json");
    await assert.rejects(bridge(Effect.flatMap(Effect.service(FsService), (f) => f.writeAtomic(intoMissingDir, "x"))), (e: unknown) => (e as { _tag?: string })._tag === "NotFound");
    assert.deepEqual(readdirSync(dir), ["state.json"]);
  });

  test(`${name}: a lock another holder replaced is left in place when the scope closes`, async () => {
    const lock = path.join(mkdtempSync(path.join(tmp, "lock-")), "x.lock");
    await bridge(Effect.scoped(Effect.flatMap(Effect.service(FsService), (f) => Effect.flatMap(f.lockScoped(lock), () => Effect.sync(() => writeFileSync(lock, "someone else\n"))))));
    assert.equal(readFileSync(lock, "utf8"), "someone else\n");
  });
}

test("PlatformLive: closing the scope kills a child that is still running", async () => {
  const pid = await runBridgePromise(
    Effect.scoped(Effect.flatMap(Effect.service(ProcService), (p) => Effect.map(p.spawnScoped(process.execPath, ["-e", "setInterval(() => {}, 1000)"]), (h) => h.pid))),
    PlatformLive,
  );
  const deadline = Date.now() + 5000;
  const alive = () => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(alive(), false, `child ${String(pid)} still runs after its scope closed`);
});

test("ProcService.run on both layers: cwd is the child's working directory", async () => {
  const cwdOf = Effect.flatMap(Effect.service(ProcService), (p) => p.run(process.execPath, ["-e", "process.stdout.write(process.cwd())"], { cwd: tmp }));
  assert.equal(new TextDecoder().decode(runBridgeSync(cwdOf, PlatformSyncLive).stdout), tmp);
  assert.equal(new TextDecoder().decode((await runBridgePromise(cwdOf, PlatformLive)).stdout), tmp);
});

test("A1.9: only packages/git/src/platform.ts imports @effect/platform-node-shared", () => {
  const offenders: string[] = [];
  const walk = (rel: string): void => {
    for (const d of readdirSync(path.join(ROOT, rel), { withFileTypes: true })) {
      const child = path.posix.join(rel, d.name);
      if (d.isDirectory()) {
        if (d.name !== "tests" && d.name !== "node_modules") walk(child);
      } else if (d.name.endsWith(".ts") && /["']@effect\/platform-node-shared[/"']/.test(readFileSync(path.join(ROOT, child), "utf8"))) offenders.push(child);
    }
  };
  for (const rel of ["src/cli", ...readdirSync(path.join(ROOT, "packages")).map((p) => `packages/${p}/src`)]) if (existsSync(path.join(ROOT, rel))) walk(rel);
  assert.deepEqual(offenders, ["packages/git/src/platform.ts"]);
});
