// MSN-0419 (#400 S2.2): FsService's write order and cleanup on both live file implementations:
// PlatformLive's (effect's FileSystem) and CagePlatformLive's (node:fs).
// - A2.3: writeAtomic writes a temp file in the target's directory, then renames it. A process killed between the two
//   leaves the target as it was (the temp file may stay: nothing runs after SIGKILL).
// - A2.4: after an interrupt, nothing is left: no temp directory, no lock file, no temp file.
// Also the S2.2 ports: receipt-signing keeps its temp files in one scoped 0700 directory, and repo-text reads a path
// under a file as absent, as existsSync did.
import { runTest } from "#core/testing/run-test.js";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Cause, Effect, Exit, Fiber } from "effect";
import { CagePlatformLive, PlatformLive } from "../src/platform.js";
import { verifySignatureWithAllowedSignersEffect } from "../src/receipt-signing.js";
import { readLawFileAtEffect } from "../src/repo-text.js";
import { FsService, type Platform, ProcBroken, type ProcResult } from "../src/services.js";
import { PlatformWith } from "../src/testing/platform-test.js";

const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gantry-fs-service-")));
after(() => rmSync(tmp, { recursive: true, force: true }));

const PLATFORM_JS = fileURLToPath(new URL("../src/platform.js", import.meta.url));
const SERVICES_JS = fileURLToPath(new URL("../src/services.js", import.meta.url));

const runOver = (layer: typeof PlatformLive) => <A, E>(e: Effect.Effect<A, E, Platform>): Promise<Exit.Exit<A, E>> => Effect.runPromiseExit(Effect.provide(e, layer));
const LAYERS = [
  { name: "CagePlatformLive", run: runOver(CagePlatformLive) },
  { name: "PlatformLive", run: runOver(PlatformLive) },
];

const fsOf = Effect.service(FsService);
const dirIn = (name: string) => mkdtempSync(path.join(tmp, `${name.replace(/\W/g, "-")}-`));
const tempFiles = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".tmp"));
const tagOf = (exit: Exit.Exit<unknown, unknown>) => {
  if (!Exit.isFailure(exit)) return null;
  const e = Cause.findErrorOption(exit.cause);
  return e._tag === "Some" ? (e.value as { _tag: string })._tag : null;
};

for (const { name, run } of LAYERS) {
  describe(`FsService on ${name}`, () => {
    test("writeAtomic replaces the target and leaves no temp file; a failed rename removes the temp and keeps the target", async () => {
      const dir = dirIn(name);
      const target = path.join(dir, "law.yaml");
      writeFileSync(target, "old\n");
      assert.ok(Exit.isSuccess(await run(Effect.flatMap(fsOf, (fs) => fs.writeAtomic(target, "new\n")))));
      assert.equal(readFileSync(target, "utf8"), "new\n");
      assert.deepEqual(tempFiles(dir), []);
      // A directory in the target's place: the temp file is written, the rename fails, the temp file goes.
      const blocked = path.join(dir, "blocked");
      mkdirSync(path.join(blocked, "inside"), { recursive: true });
      const exit = await run(Effect.flatMap(fsOf, (fs) => fs.writeAtomic(blocked, "x")));
      assert.equal(tagOf(exit), "FsFailed");
      assert.ok(statSync(blocked).isDirectory());
      assert.deepEqual(tempFiles(dir), []);
    });

    test("A2.3: killed between the temp write and the rename, the target keeps its old bytes", () => {
      const dir = dirIn(name);
      const target = path.join(dir, "state.json");
      writeFileSync(target, "old\n");
      // The child kills itself at the rename. platform-node-shared binds fs.rename when it loads, so the patch comes
      // first and the modules load after it, through require (a dynamic import would be one the contract refuses).
      const script = `
        import fs from "node:fs";
        import { createRequire, syncBuiltinESMExports } from "node:module";
        const die = () => process.kill(process.pid, "SIGKILL");
        fs.renameSync = die;
        fs.rename = die;
        syncBuiltinESMExports();
        const load = createRequire(${JSON.stringify(import.meta.url)});
        const { Effect } = load("effect");
        const { FsService } = load(${JSON.stringify(SERVICES_JS)});
        const write = Effect.flatMap(Effect.service(FsService), (fs) => fs.writeAtomic(${JSON.stringify(target)}, "new\\n".repeat(1000)));
        await Effect.runPromise(Effect.provide(write, load(${JSON.stringify(PLATFORM_JS)})[${JSON.stringify(name)}]));
        process.exit(0);
      `;
      const r = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
      assert.equal(r.signal, "SIGKILL", r.stderr);
      assert.equal(readFileSync(target, "utf8"), "old\n");
      // The temp file sits beside the target, already complete: the bytes were written before the rename was tried.
      const temps = tempFiles(dir);
      assert.equal(temps.length, 1);
      assert.ok(temps[0]?.startsWith("state.json."));
      assert.equal(readFileSync(path.join(dir, temps[0] ?? ""), "utf8"), "new\n".repeat(1000));
    });

    test("A2.4: an interrupt inside the scope removes the temp directory and releases the lock", async () => {
      const dir = dirIn(name);
      const lock = path.join(dir, "run.lock");
      let held = "";
      const exit = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* fsOf;
            held = yield* fs.mkdtempScoped("held-", dir);
            yield* fs.writeAtomic(path.join(held, "file"), "x");
            yield* fs.lockScoped(lock);
            assert.ok(existsSync(lock));
            return yield* Effect.interrupt;
          }),
        ),
      );
      assert.ok(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause));
      assert.ok(held !== "" && !existsSync(held), "the temp directory is gone");
      assert.ok(!existsSync(lock), "the lock is released");
      assert.deepEqual(readdirSync(dir), []);
    });

    test("lockScoped: a held lock is Locked, never taken over; released, it can be taken again", async () => {
      const lock = path.join(dirIn(name), "run.lock");
      const second = await run(
        Effect.scoped(
          Effect.gen(function* () {
            const fs = yield* fsOf;
            yield* fs.lockScoped(lock);
            return yield* Effect.exit(Effect.scoped(fs.lockScoped(lock)));
          }),
        ),
      );
      assert.ok(Exit.isSuccess(second) && tagOf(second.value) === "Locked");
      assert.ok(!existsSync(lock));
      assert.ok(Exit.isSuccess(await run(Effect.scoped(Effect.flatMap(fsOf, (fs) => fs.lockScoped(lock))))));
      assert.ok(!existsSync(lock));
    });

    test("lockScoped: a lock whose write fails (disk full) is not left behind; another run's lock is (MSN-0549)", { skip: process.platform === "win32" ? "ulimit" : false }, () => {
      const dir = dirIn(name);
      const [full, held] = [path.join(dir, "full.lock"), path.join(dir, "held.lock")];
      writeFileSync(held, "someone else");
      const script = `
        import { createRequire } from "node:module";
        process.on("SIGXFSZ", () => {});
        const load = createRequire(${JSON.stringify(import.meta.url)});
        const { Effect } = load("effect");
        const { FsService } = load(${JSON.stringify(SERVICES_JS)});
        const layer = load(${JSON.stringify(PLATFORM_JS)})[${JSON.stringify(name)}];
        const tags = ${JSON.stringify([full, held])}.map((lock) => Effect.runPromise(Effect.provide(Effect.flip(Effect.scoped(Effect.flatMap(Effect.service(FsService), (fs) => fs.lockScoped(lock)))), layer)));
        process.stdout.write((await Promise.all(tags)).map((e) => e._tag).join(" "));
      `;
      const r = spawnSync("sh", ["-c", 'ulimit -f 0; exec "$NODE_BIN" --input-type=module -'], { input: script, encoding: "utf8", env: { ...process.env, NODE_BIN: process.execPath } });
      assert.equal(r.stdout, "FsFailed Locked", r.stderr);
      assert.deepEqual(readdirSync(dir), ["held.lock"]);
      assert.equal(readFileSync(held, "utf8"), "someone else");
    });

    test("readText: a missing path and a path under a file are NotFound", async () => {
      const dir = dirIn(name);
      writeFileSync(path.join(dir, "file"), "x");
      for (const p of [path.join(dir, "absent"), path.join(dir, "file", "child")]) {
        assert.equal(tagOf(await run(Effect.flatMap(fsOf, (fs) => fs.readText(p)))), "NotFound", p);
      }
    });
  });
}

test("A2.4 on PlatformLive: a writeAtomic interrupted in flight leaves the target as it was and no temp file", async () => {
  const dir = dirIn("interrupted-write");
  const target = path.join(dir, "big.bin");
  writeFileSync(target, "old\n");
  const big = new Uint8Array(64 * 1024 * 1024).fill(97);
  const program = Effect.gen(function* () {
    const fs = yield* fsOf;
    const fiber = yield* Effect.forkChild(fs.writeAtomic(target, big));
    yield* Effect.sleep("5 millis");
    yield* Fiber.interrupt(fiber);
  });
  assert.ok(Exit.isSuccess(await Effect.runPromiseExit(Effect.provide(program, PlatformLive))));
  const now = readFileSync(target);
  assert.ok(now.equals(Buffer.from("old\n")) || now.length === big.length, "the target is the old or the whole new file");
  assert.deepEqual(tempFiles(dir), []);
});

const done = (status: number, stdout = ""): ProcResult => ({ status, stdout: new TextEncoder().encode(stdout), stderr: new Uint8Array() });
const broken = (command: string, message: string) => new ProcBroken({ command, message, stderr: "" });

test("receipt-signing: the signature file sits in a 0700 scoped directory that is gone afterwards", async () => {
  const seen: string[] = [];
  const faulty = PlatformWith((live) => (command, args, options) => {
    if (command !== "ssh-keygen" || !args.includes("find-principals")) return live(command, args, options);
    return Effect.sync(() => {
      const sig = args[args.indexOf("-s") + 1] ?? "";
      seen.push(sig);
      assert.equal(readFileSync(sig, "base64"), Buffer.from("sig").toString("base64"));
      assert.equal(statSync(path.dirname(sig)).mode & 0o777, 0o700);
      return done(1);
    });
  });
  const v = await runTest(verifySignatureWithAllowedSignersEffect("m", { kind: "ssh", signature_b64: Buffer.from("sig").toString("base64") }, path.join(tmp, "signers")), faulty);
  assert.deepEqual(v, { status: "bad", principal: null });
  assert.equal(seen.length, 1);
  assert.ok(path.basename(path.dirname(seen[0] ?? "")).startsWith("gxt-receipt-verify-"));
  assert.ok(!existsSync(path.dirname(seen[0] ?? "")), "the directory is removed");
});

test("receipt-signing: a run that cannot start is 'bad', as a failed spawnSync was, and leaves nothing", async () => {
  let dir = "";
  const faulty = PlatformWith(() => (command, args) =>
    Effect.suspend(() => {
      dir = path.dirname(args[args.indexOf("-s") + 1] ?? "");
      return Effect.fail(broken(command, `spawn ${command} ENOENT`));
    }),
  );
  assert.deepEqual(await runTest(verifySignatureWithAllowedSignersEffect("m", { kind: "ssh", signature_b64: "c2ln" }, path.join(tmp, "signers")), faulty), { status: "bad", principal: null });
  assert.ok(dir !== "" && !existsSync(dir));
});

test("receipt-signing: a verify run that breaks fails that principal only; the next one is tried, as in 4.x", async () => {
  const verified: string[] = [];
  const faulty = PlatformWith(() => (command, args) =>
    Effect.suspend(() => {
      if (args.includes("find-principals")) return Effect.succeed(done(0, "first@x\nsecond@x\n"));
      const principal = args[args.indexOf("-I") + 1] ?? "";
      verified.push(principal);
      return principal === "first@x" ? Effect.fail(broken(command, `${command} killed by SIGKILL`)) : Effect.succeed(done(0));
    }),
  );
  assert.deepEqual(await runTest(verifySignatureWithAllowedSignersEffect("m", { kind: "ssh", signature_b64: "c2ln" }, path.join(tmp, "signers")), faulty), { status: "good", principal: "second@x" });
  assert.deepEqual(verified, ["first@x", "second@x"]);
});

test("repo-text: a law file that is not there reads as absent; one that cannot be read fails (MSN-0489)", async () => {
  const read = (root: string) => runTest(readLawFileAtEffect(root, "config"), PlatformLive);
  const root = dirIn("repo-text");
  assert.equal(await read(root), null, "no .gitagent");
  writeFileSync(path.join(root, ".gitagent"), "a file, not a directory");
  assert.equal(await read(root), null, "a path under a file");
  rmSync(path.join(root, ".gitagent"));
  mkdirSync(path.join(root, ".gitagent", "config.yaml"), { recursive: true });
  await assert.rejects(read(root), /EISDIR/);
});

test("repo-text: a law file in an unsearchable directory fails, it is not absent (MSN-0489)", { skip: process.getuid?.() === 0 ? "root can search any directory" : false }, async () => {
  const root = dirIn("repo-text-locked");
  mkdirSync(path.join(root, ".gitagent"));
  writeFileSync(path.join(root, ".gitagent", "config.yaml"), "{}\n");
  chmodSync(path.join(root, ".gitagent"), 0o000);
  try {
    await assert.rejects(runTest(readLawFileAtEffect(root, "config"), PlatformLive), /EACCES/);
  } finally {
    chmodSync(path.join(root, ".gitagent"), 0o700);
  }
});
