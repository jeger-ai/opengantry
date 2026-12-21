// MSN-0415 (#400 S1.4): the bridge cases of S1.3 on the real layers (A1.8), what only the live layers can show
// (no temp file left behind, a closed scope kills its child, a replaced lock is left alone), and A1.9.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Cause, Effect, Layer, Stream } from "effect";
import { systemError } from "effect/PlatformError";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";
import { runBridgePromise, runBridgeSync } from "#core/run-bridge.js";
import { PlatformLive, PlatformSyncLive } from "../src/platform.js";
import { fromPlatform } from "../src/fs-service.js";
import { GitServiceLive } from "../src/git-service.js";
import { FsService, GitService, ProcBroken, ProcService } from "../src/services.js";

const ROOT = fileURLToPath(new URL("../../../../", import.meta.url));
const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gantry-platform-")));
after(() => rmSync(tmp, { recursive: true, force: true }));
const repoRootOf = (cwd: string) => Effect.flatMap(Effect.service(GitService), (g) => g.repoRoot(cwd));

test("A1.8: runBridgeSync over PlatformSyncLive returns the value; over PlatformLive it fails with the AsyncFiberError", () => {
  assert.equal(runBridgeSync(repoRootOf(ROOT), PlatformSyncLive), realpathSync(ROOT).replace(/\/$/, ""));
  assert.throws(() => runBridgeSync(repoRootOf(ROOT), PlatformLive), (e: unknown) => Cause.isAsyncFiberError(e));
});

test("PlatformSyncLive's Clock sleeps by parking the thread, so a delay runs under runBridgeSync; the default Clock cannot (MSN-0446)", () => {
  const started = Date.now();
  assert.equal(runBridgeSync(Effect.as(Effect.sleep("40 millis"), "woke"), PlatformSyncLive), "woke");
  assert.ok(Date.now() - started >= 40, "the sleep was not skipped");
  assert.throws(() => runBridgeSync(Effect.sleep("1 millis"), Layer.empty), /async|fiber/i);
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

// MSN-0475 (#400 S5.1): cli-platform.ts is the second owner, with the effect/cli environment and runMain, so the cage
// bundle (which imports platform.ts) stays without the terminal and stdio layers.
test("A1.9: only packages/git/src/platform.ts and cli-platform.ts import @effect/platform-node-shared", () => {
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
  assert.deepEqual(offenders.sort(), ["packages/git/src/cli-platform.ts", "packages/git/src/platform.ts"]);
});

const pgidOf = (pid: number) => execFileSync("ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim();

test("both layers keep the child in this process group, so Ctrl-C reaches it (as spawnSync)", async () => {
  const own = pgidOf(process.pid);
  const probe = Effect.flatMap(Effect.service(ProcService), (p) => p.run("sh", ["-c", "ps -o pgid= -p $$"]));
  assert.equal(new TextDecoder().decode(runBridgeSync(probe, PlatformSyncLive).stdout).trim(), own);
  assert.equal(new TextDecoder().decode((await runBridgePromise(probe, PlatformLive)).stdout).trim(), own);
});

test("PlatformLive: closing the scope SIGKILLs a child that ignores SIGTERM, within the force-kill delay", async () => {
  const started = Date.now();
  const trap = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)";
  const pid = await runBridgePromise(
    Effect.scoped(Effect.flatMap(Effect.service(ProcService), (p) => Effect.flatMap(p.spawnScoped(process.execPath, ["-e", trap]), (h) => Effect.as(Effect.sleep("200 millis"), h.pid)))),
    PlatformLive,
  );
  assert.ok(Date.now() - started < 8000, `the scope took ${String(Date.now() - started)} ms to close`);
  assert.throws(() => process.kill(pid, 0));
});

test("PlatformLive: an interrupted writeAtomic leaves no temp file and the target as it was", async () => {
  const dir = mkdtempSync(path.join(tmp, "interrupt-"));
  const target = path.join(dir, "big.bin");
  writeFileSync(target, "before");
  const write = Effect.flatMap(Effect.service(FsService), (f) => f.writeAtomic(target, new Uint8Array(64 * 1024 * 1024), { durable: true }));
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the test interrupts the write on purpose
  await runBridgePromise(Effect.timeoutOption(write, "5 millis"), PlatformLive);
  assert.deepEqual(readdirSync(dir), ["big.bin"]);
});

test("PlatformLive maps EMFILE and the other retryable errnos to TransientIo, as the sync layer does", () => {
  const e = systemError({ _tag: "Unknown", module: "FileSystem", method: "readFile", cause: Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" }) });
  const mapped = fromPlatform("/x", e);
  assert.equal(mapped._tag, "TransientIo");
  assert.match(mapped.message, /EMFILE/);
  assert.equal(fromPlatform("/x", systemError({ _tag: "NotFound", module: "FileSystem", method: "readFile" }))._tag, "NotFound");
});

test("GitBroken keeps git's stderr after the broken reason, as gitRunBytes did", () => {
  const broken = Layer.succeed(ProcService, ProcService.of({
    run: (command) => Effect.fail(new ProcBroken({ command, message: "killed by SIGKILL", stderr: "fatal: partial" })),
    stream: () => Effect.die("unused") as never,
    spawnScoped: () => Effect.die("unused"),
  }));
  const layer = GitServiceLive.pipe(Layer.provide(broken));
  assert.throws(() => runBridgeSync(Effect.flatMap(Effect.service(GitService), (g) => g.run(tmp, ["status"])), layer), (e: unknown) => (e as { message: string }).message === "killed by SIGKILL\nfatal: partial");
});

test("both layers: a temp directory that cannot be removed does not fail the run", async () => {
  if (process.getuid?.() === 0) return; // root can remove it anyway
  for (const bridge of [(e: Effect.Effect<string, unknown, FsService>) => Promise.resolve(runBridgeSync(e, PlatformSyncLive)), (e: Effect.Effect<string, unknown, FsService>) => runBridgePromise(e, PlatformLive)]) {
    const kept = await bridge(
      Effect.scoped(
        Effect.flatMap(Effect.service(FsService), (f) =>
          Effect.map(f.mkdtempScoped("stuck-", tmp), (dir) => {
            mkdirSync(path.join(dir, "ro"));
            writeFileSync(path.join(dir, "ro", "f"), "x");
            chmodSync(path.join(dir, "ro"), 0o500);
            return dir;
          }),
        ),
      ),
    );
    chmodSync(path.join(kept, "ro"), 0o700);
  }
});

test("PlatformLive: closing a spawnScoped scope also kills the child's descendants (its process group)", async () => {
  const grandchild = await runBridgePromise(
    Effect.scoped(
      Effect.gen(function* () {
        const h = yield* (yield* ProcService).spawnScoped("sh", ["-c", "sleep 41 & echo $!; wait"]);
        const first = yield* Stream.runHead(h.stdout);
        return Number(new TextDecoder().decode(first._tag === "Some" ? first.value : new Uint8Array()).trim());
      }),
    ),
    PlatformLive,
  );
  assert.ok(grandchild > 0);
  const deadline = Date.now() + 5000;
  const alive = () => {
    try {
      process.kill(grandchild, 0);
      return true;
    } catch {
      return false;
    }
  };
  while (alive() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  assert.equal(alive(), false, `grandchild ${String(grandchild)} still runs after the scope closed`);
});

