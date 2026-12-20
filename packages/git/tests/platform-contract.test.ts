// MSN-0415 (#400 S1.4, A1.9b): one contract suite for ProcService, FsService and GitService, run on PlatformSyncLive,
// PlatformLive and the test layers. Streaming and long-lived children are async-only: on the sync layer the suite
// asserts the SyncUnsupported defect. GitService is one implementation over ProcService, so its cases run on the two
// live layers, where a real git answers; the test layer's ProcService answers the same process cases from a script.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { Cause, Effect, Exit, type Layer, type Scope, Stream } from "effect";
import { PlatformLive, PlatformSyncLive } from "../src/platform.js";
import { FsService, GitService, type Platform, type ProcOptions, type ProcResult, ProcService } from "../src/services.js";
import { type ProcScript, PlatformTest } from "../src/testing/platform-test.js";

const NODE = process.execPath;
const enc = (s: string) => new TextEncoder().encode(s);
const dec = (b: Uint8Array) => new TextDecoder().decode(b);

interface ProcCase {
  readonly name: string;
  readonly args: ReadonlyArray<string>;
  readonly options?: ProcOptions;
  readonly expect: { readonly status: number; readonly stdout: string; readonly stderr: string } | "broken";
}

const CASES: ReadonlyArray<ProcCase> = [
  { name: "stdout", args: ["-e", "process.stdout.write('hi')"], expect: { status: 0, stdout: "hi", stderr: "" } },
  { name: "stderr and exit 3", args: ["-e", "process.stderr.write('e');process.exit(3)"], expect: { status: 3, stdout: "", stderr: "e" } },
  { name: "stdin", args: ["-e", "process.stdin.pipe(process.stdout)"], options: { input: "in\n" }, expect: { status: 0, stdout: "in\n", stderr: "" } },
  { name: "whole env", args: ["-e", "process.stdout.write(String(process.env.PROBE)+':'+String(process.env.HOME))"], options: { env: { PROBE: "x" } }, expect: { status: 0, stdout: "x:undefined", stderr: "" } },
  { name: "killed by a signal", args: ["-e", "process.kill(process.pid,'SIGKILL')"], expect: "broken" },
  { name: "output over maxBuffer", args: ["-e", "process.stdout.write('x'.repeat(100))"], options: { maxBuffer: 10 }, expect: "broken" },
  { name: "input the child does not read (EPIPE)", args: ["-e", "process.exit(0)"], options: { input: "x".repeat(8 * 1024 * 1024) }, expect: "broken" },
  { name: "a NUL in an argument", args: ["-e", "0", "a\0b"], expect: "broken" },
  { name: "past its timeout", args: ["-e", "setTimeout(() => {}, 10000)"], options: { timeout: 200 }, expect: "broken" },
];
const LONG = ["-e", "setInterval(() => {}, 1000)"];

/** The test layer's script: the expected answers, so the fake is held to the same cases as the live layers. */
const script: ProcScript = (command, args) => {
  if (command === NODE && JSON.stringify(args) === JSON.stringify(LONG)) return { runsUntilKilled: true };
  const c = CASES.find((x) => command === NODE && JSON.stringify(x.args) === JSON.stringify(args));
  // The fake must find the overflow itself, from real output, as the live layers do.
  if (c?.name === "output over maxBuffer") return { status: 0, stdout: enc("x".repeat(100)), stderr: enc("") };
  if (c === undefined || c.expect === "broken") return { broken: c === undefined ? "ENOENT" : c.name };
  return { status: c.expect.status, stdout: enc(c.expect.stdout), stderr: enc(c.expect.stderr) } satisfies ProcResult;
};

/** Kills of the fake's long-lived children, so the contract can check scope-close cleanup on the test layer too. */
const fakeKills: string[] = [];
const LAYERS: ReadonlyArray<{ name: string; layer: Layer.Layer<Platform>; async: boolean; live: boolean }> = [
  { name: "PlatformSyncLive", layer: PlatformSyncLive, async: false, live: true },
  { name: "PlatformLive", layer: PlatformLive, async: true, live: true },
  { name: "PlatformTest", layer: PlatformTest(script, undefined, (_command, signal) => fakeKills.push(signal)), async: true, live: false },
];

type Env = Platform | Scope.Scope;
const exitOf = <A, E>(layer: Layer.Layer<Platform>, effect: Effect.Effect<A, E, Env>) =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the contract asserts on the whole exit
  Effect.runPromiseExit(Effect.scoped(effect).pipe(Effect.provide(layer)));
const value = async <A, E>(layer: Layer.Layer<Platform>, effect: Effect.Effect<A, E, Env>): Promise<A> => {
  const exit = await exitOf(layer, effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw new Error(Cause.pretty(exit.cause));
};
const failureTag = async <A, E>(layer: Layer.Layer<Platform>, effect: Effect.Effect<A, E, Env>): Promise<string> => {
  const exit = await exitOf(layer, effect);
  assert.ok(Exit.isFailure(exit), "expected a failure");
  const e = Cause.findErrorOption(exit.cause);
  return e._tag === "Some" ? (e.value as { _tag: string })._tag : `defect:${String((Cause.squash(exit.cause) as { _tag?: string })._tag)}`;
};

for (const { name, layer, async, live } of LAYERS) {
  describe(`contract: ${name}`, () => {
    for (const c of CASES) {
      test(`ProcService.run: ${c.name}`, async () => {
        const run = Effect.flatMap(Effect.service(ProcService), (p) => p.run(NODE, c.args, c.options));
        if (c.expect === "broken") return assert.equal(await failureTag(layer, run), "ProcBroken");
        const r = await value(layer, run);
        assert.deepEqual({ status: r.status, stdout: dec(r.stdout), stderr: dec(r.stderr) }, c.expect);
      });
    }

    if (live) {
      test("ProcService.run: a child past its timeout is killed and broken with code ETIMEDOUT", async () => {
        const started = Date.now();
        const run = Effect.flatMap(Effect.service(ProcService), (p) => Effect.flip(p.run(NODE, ["-e", "setTimeout(() => {}, 10000)"], { timeout: 200 })));
        assert.equal((await value(layer, run)).code, "ETIMEDOUT");
        assert.ok(Date.now() - started < 8000, "the run ended at its timeout, not with the child");
      });
    }

    test("ProcService.run: a command that does not exist is broken", async () => {
      assert.equal(await failureTag(layer, Effect.flatMap(Effect.service(ProcService), (p) => p.run("gantry-no-such-command-xyz", []))), "ProcBroken");
    });

    test(`ProcService.stream: ${async ? "chunks then the exit" : "SyncUnsupported"}`, async () => {
      const stream = Effect.flatMap(Effect.service(ProcService), (p) => Stream.runCollect(p.stream(NODE, CASES[1].args)));
      if (!async) return assert.equal(await failureTag(layer, stream), "defect:SyncUnsupported");
      const chunks = [...(await value(layer, stream))];
      assert.deepEqual(chunks.at(-1), { _tag: "Exit", status: 3 });
      assert.equal(chunks.filter((x) => x._tag === "Stderr").map((x) => ("bytes" in x ? dec(x.bytes) : "")).join(""), "e");
    });

    if (async) {
      test("ProcService.stream and spawnScoped: input reaches the child without awaiting the exit first", async () => {
        const stdin = CASES[2];
        const streamed = await value(layer, Effect.flatMap(Effect.service(ProcService), (p) => Stream.runCollect(p.stream(NODE, stdin.args, stdin.options))));
        assert.equal([...streamed].map((x) => (x._tag === "Stdout" ? dec(x.bytes) : "")).join(""), "in\n");
        const spawned = await value(
          layer,
          Effect.gen(function* () {
            const h = yield* (yield* ProcService).spawnScoped(NODE, stdin.args, stdin.options);
            const out = dec(new Uint8Array(Buffer.concat([...(yield* Stream.runCollect(h.stdout))])));
            return [out, yield* h.exit, yield* h.exit] as const;
          }),
        );
        assert.deepEqual(spawned, ["in\n", 0, 0]);
      });
    }

    if (async) {
      test("ProcService.spawnScoped: closing the scope kills a long-lived child", async () => {
        const before = fakeKills.length;
        const pid = await value(layer, Effect.scoped(Effect.map((Effect.flatMap(Effect.service(ProcService), (p) => p.spawnScoped(NODE, LONG))), (h) => h.pid)));
        if (!live) return assert.deepEqual(fakeKills.slice(before), ["SIGTERM"]);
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
    }

    test(`ProcService.spawnScoped: ${async ? "kill ends a long-lived child" : "SyncUnsupported"}`, async () => {
      const killed = Effect.gen(function* () {
        const h = yield* (yield* ProcService).spawnScoped(NODE, LONG);
        yield* h.kill("SIGTERM");
        return yield* h.exit;
      });
      assert.equal(await failureTag(layer, killed), async ? "ProcBroken" : "defect:SyncUnsupported");
    });

    test("FsService: write, read, overwrite, lock contention and release, temp dir removed with its scope", async () => {
      const file = await value(
        layer,
        Effect.gen(function* () {
          const fsys = yield* FsService;
          const dir = yield* fsys.mkdtempScoped("gantry-contract-");
          const f = `${dir}/a.txt`;
          assert.equal((yield* Effect.flip(fsys.readText(f)))._tag, "NotFound");
          yield* fsys.writeAtomic(f, "one");
          assert.equal(yield* fsys.readText(f), "one");
          yield* fsys.writeAtomic(f, enc("two"), { durable: true, mode: 0o600 });
          assert.equal(yield* fsys.readText(f), "two");
          assert.deepEqual(yield* fsys.readBytes(f), enc("two"));
          assert.equal((yield* Effect.flip(fsys.readBytes(`${dir}/none`)))._tag, "NotFound");
          yield* fsys.makeDirectory(`${dir}/d/e`);
          yield* fsys.makeDirectory(`${dir}/d/e`);
          yield* fsys.writeAtomic(`${dir}/d/b.json`, "b");
          yield* fsys.writeAtomic(`${dir}/d/a.json`, "a");
          assert.deepEqual(yield* fsys.readDirectory(`${dir}/d`), ["a.json", "b.json", "e"]);
          assert.equal((yield* Effect.flip(fsys.readDirectory(`${dir}/none`)))._tag, "NotFound");
          assert.equal(yield* fsys.realPath(`${dir}/d/a.json`), `${yield* fsys.realPath(dir)}/d/a.json`);
          assert.equal((yield* Effect.flip(fsys.realPath(`${dir}/none`)))._tag, "NotFound");
          yield* Effect.scoped(
            Effect.gen(function* () {
              const write = yield* fsys.openWriteScoped(`${dir}/log.txt`);
              yield* write(enc("one "));
              yield* write(enc("two"));
            }),
          );
          assert.equal(yield* fsys.readText(`${dir}/log.txt`), "one two");
          assert.equal(dec(yield* fsys.readTail(`${dir}/log.txt`, 3)), "two");
          assert.equal(dec(yield* fsys.readTail(`${dir}/log.txt`, 100)), "one two");
          assert.equal((yield* Effect.flip(fsys.readTail(`${dir}/none`, 3)))._tag, "NotFound");
          assert.equal((yield* Effect.flip(Effect.scoped(fsys.openWriteScoped(`${dir}/missing/x.txt`))))._tag, "NotFound");
          const appended = yield* Effect.scoped(
            Effect.gen(function* () {
              const h = yield* fsys.openAppendScoped(`${dir}/journal.jsonl`);
              assert.equal(yield* h.write(enc("abcdef"), 2), 4, "from the offset to the end");
              yield* h.sync;
              const size = yield* h.size;
              yield* h.write(enc("xyz"), 0);
              yield* h.truncate(size);
              return yield* h.size;
            }),
          );
          assert.equal(appended, 4);
          assert.equal(yield* fsys.readText(`${dir}/journal.jsonl`), "cdef", "a write cut back to the last good size");
          yield* fsys.syncDirectory(dir);
          const info = yield* fsys.info(`${dir}/journal.jsonl`);
          assert.deepEqual(info && { kind: info.kind, size: info.size }, { kind: "file", size: 4 });
          assert.equal(info?.uid, process.getuid?.() ?? -1);
          assert.equal(yield* fsys.info(`${dir}/none`), null);
          assert.equal((yield* Effect.flip(fsys.syncDirectory(`${dir}/none`)))._tag, "NotFound");
          if (live) {
            yield* Effect.sync(() => symlinkSync("journal.jsonl", `${dir}/link.jsonl`));
            assert.equal((yield* Effect.flip(Effect.scoped(fsys.openAppendScoped(`${dir}/link.jsonl`))))._tag, "FsFailed", "never through a symlink (ELOOP)");
          }
          assert.equal(yield* fsys.stat(`${dir}/d/a.json`), "file");
          assert.equal(yield* fsys.stat(`${dir}/d`, { follow: true }), "directory");
          assert.equal(yield* fsys.stat(`${dir}/none`), null);
          assert.equal(yield* fsys.stat(`${dir}/d/a.json/x`), null, "a file as a parent: nothing is there");
          if (live) {
            yield* Effect.sync(() => symlinkSync("a.json", `${dir}/d/l`));
            assert.equal(yield* fsys.stat(`${dir}/d/l`), "symlink");
            assert.equal(yield* fsys.stat(`${dir}/d/l`, { follow: true }), "file");
          }
          assert.equal((yield* Effect.flip(fsys.writeAtomic(`${dir}/missing/x.txt`, "x")))._tag, "NotFound");
          const lock = `${dir}/l.lock`;
          yield* Effect.scoped(
            Effect.gen(function* () {
              yield* fsys.lockScoped(lock);
              assert.equal((yield* Effect.flip(Effect.scoped(fsys.lockScoped(lock))))._tag, "Locked");
            }),
          );
          yield* Effect.scoped(fsys.lockScoped(lock));
          yield* fsys.makeDirectory(`${dir}/t/n`);
          yield* fsys.writeAtomic(`${dir}/t/n/x.txt`, "x");
          yield* fsys.move(`${dir}/t`, `${dir}/u`);
          assert.equal(yield* fsys.readText(`${dir}/u/n/x.txt`), "x", "a moved tree keeps its contents");
          assert.equal(yield* fsys.stat(`${dir}/t`), null);
          assert.equal((yield* Effect.flip(fsys.move(`${dir}/t`, `${dir}/v`)))._tag, "NotFound");
          yield* fsys.remove(`${dir}/u`, { recursive: true });
          assert.equal(yield* fsys.stat(`${dir}/u`), null);
          yield* fsys.remove(`${dir}/u`);
          yield* fsys.chmod(`${dir}/d/a.json`, 0o600);
          if (live) assert.equal(statSync(`${dir}/d/a.json`).mode & 0o777, 0o600);
          assert.equal((yield* Effect.flip(fsys.chmod(`${dir}/none`, 0o600)))._tag, "NotFound");
          return f;
        }),
      );
      assert.equal(await failureTag(layer, Effect.flatMap(Effect.service(FsService), (fsys) => fsys.readText(file))), "NotFound");
    });

    if (live) {
      liveGitCases(layer);
      liveCageFsCases(layer);
    }
  });
}

/** The cage snapshot's file operations (MSN-0469), on the live layers: both run the same node:fs helpers. */
function liveCageFsCases(layer: Layer.Layer<Platform>): void {
  const fsys = <A, E>(f: (s: FsService["Service"]) => Effect.Effect<A, E, Env>) => Effect.flatMap(Effect.service(FsService), f);
  test("FsService: readLink, makeSymlink, readDirectoryEntries kinds and info.mode", async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "og-contract-cagefs-")));
    writeFileSync(path.join(dir, "f.txt"), "x", { mode: 0o640 });
    mkdirSync(path.join(dir, "sub"));
    await value(layer, fsys((s) => s.makeSymlink("f.txt", path.join(dir, "ln"))));
    assert.equal(await value(layer, fsys((s) => s.readLink(path.join(dir, "ln")))), "f.txt");
    const kinds = await value(layer, fsys((s) => s.readDirectoryEntries(dir)));
    assert.deepEqual([...kinds].sort((a, b) => a.name.localeCompare(b.name)), [
      { name: "f.txt", kind: "file" },
      { name: "ln", kind: "symlink" },
      { name: "sub", kind: "directory" },
    ]);
    assert.equal((await value(layer, fsys((s) => s.info(path.join(dir, "f.txt")))))?.mode, 0o640);
    assert.equal(await failureTag(layer, fsys((s) => s.readLink(path.join(dir, "f.txt")))), "FsFailed");
  });
  test("FsService: openRegularScoped reads bytes and a streamed sha256 through one fd; noFollow refuses a link", async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "og-contract-cagefs-")));
    writeFileSync(path.join(dir, "f.txt"), "hello", { mode: 0o600 });
    symlinkSync("f.txt", path.join(dir, "ln"));
    const got = await value(layer, fsys((s) => Effect.flatMap(s.openRegularScoped(path.join(dir, "f.txt"), { noFollow: true }), (f) => Effect.all({ size: Effect.succeed(f.size), mode: Effect.succeed(f.mode), sha: f.sha256 }))));
    assert.deepEqual(got, { size: 5, mode: 0o600, sha: "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824" });
    assert.equal(dec(await value(layer, fsys((s) => Effect.flatMap(s.openRegularScoped(path.join(dir, "ln")), (f) => f.read)))), "hello");
    assert.equal(await failureTag(layer, fsys((s) => s.openRegularScoped(path.join(dir, "ln"), { noFollow: true }))), "FsFailed");
    assert.equal(await failureTag(layer, fsys((s) => s.openRegularScoped(dir))), "FsFailed");
  });
  test("FsService: writeAtomic exactMode sets the mode past the umask", async () => {
    const dir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "og-contract-cagefs-")));
    const previous = process.umask(0o077);
    try {
      await value(layer, fsys((s) => s.writeAtomic(path.join(dir, "x"), "x", { mode: 0o755, exactMode: true })));
    } finally {
      process.umask(previous);
    }
    assert.equal(statSync(path.join(dir, "x")).mode & 0o777, 0o755);
  });
}

function liveGitCases(layer: Layer.Layer<Platform>): void {
  const tmp = realpathSync(mkdtempSync(path.join(os.tmpdir(), "gantry-contract-git-")));
  after(() => rmSync(tmp, { recursive: true, force: true }));
  const repo = path.join(tmp, "repo");
  mkdirSync(path.join(repo, "sub"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe", env: { ...process.env, GIT_DIR: undefined } });
  git("init", "-q");
  git("config", "user.email", "probe@example.invalid");
  git("config", "user.name", "probe");
  writeFileSync(path.join(repo, "sub", "a.txt"), "alpha\n");
  git("add", ".");
  git("-c", "commit.gpgsign=false", "commit", "-q", "-m", "init");
  const svc = <A, E>(f: (g: GitService["Service"]) => Effect.Effect<A, E>) => Effect.flatMap(Effect.service(GitService), f);

  test("GitService: run, output, blobAt and repoRoot keep git.ts semantics", async () => {
    assert.equal((await value(layer, svc((g) => g.run(repo, ["rev-parse", "--is-inside-work-tree"])))).stdout, "true\n");
    const bytes = await value(layer, svc((g) => g.runBytes(repo, ["cat-file", "blob", "HEAD:sub/a.txt"])));
    assert.deepEqual([bytes.ok, dec(bytes.stdout)], [true, "alpha\n"]);
    const missing = await value(layer, svc((g) => g.run(repo, ["rev-parse", "--verify", "nope^{commit}"])));
    assert.deepEqual([missing.ok, missing.status !== 0], [false, true]);
    const failed = await exitOf(layer, svc((g) => g.output(repo, ["rev-parse", "--verify", "nope^{commit}"], { code: "GIT_PROBE" })));
    const err = Exit.isFailure(failed) ? Cause.findErrorOption(failed.cause) : null;
    assert.ok(err?._tag === "Some" && err.value._tag === "GitFailed" && err.value.code === "GIT_PROBE" && /git rev-parse --verify nope\^\{commit\} failed: /.test(err.value.message));
    assert.equal(await value(layer, svc((g) => g.blobAt(repo, "HEAD", "sub/a.txt"))), "alpha\n");
    assert.equal(await value(layer, svc((g) => g.blobAt(repo, "HEAD", "sub/none.txt"))), null);
    assert.equal(await failureTag(layer, svc((g) => g.blobAt(repo, "HEAD", "./sub/a.txt"))), "GitFailed");
    assert.equal(await failureTag(layer, svc((g) => g.blobAt(repo, "HEAD", "sub"))), "GitFailed");
    assert.equal(await value(layer, svc((g) => g.repoRoot(path.join(repo, "sub")))), repo);
    assert.equal(await failureTag(layer, svc((g) => g.repoRoot(tmp))), "NotARepository");
  });

  test("GitService: a GIT_DIR in this process does not reach git (MSN-0266)", async () => {
    const saved = process.env.GIT_DIR;
    process.env.GIT_DIR = path.join(tmp, "elsewhere.git");
    try {
      assert.equal(await value(layer, svc((g) => g.repoRoot(path.join(repo, "sub")))), repo);
      assert.equal((await value(layer, svc((g) => g.run(repo, ["rev-parse", "--is-inside-work-tree"])))).ok, true);
    } finally {
      if (saved === undefined) delete process.env.GIT_DIR;
      else process.env.GIT_DIR = saved;
    }
  });
}
