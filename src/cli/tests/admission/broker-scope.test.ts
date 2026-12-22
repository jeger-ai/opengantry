import { runTest } from "#core/testing/run-test.js";
import { PlatformLive } from "#git/platform.js";
import { runBridgePromise } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { runBridgeSync } from "#core/run-bridge.js";
// MSN-0438 (#400 S2.6): the admission broker's socket lives in a Scope (A2.9, trust row "admission broker socket
// peers": no listener or socket file survives the scope, and no request is served after close), on raw node:net in
// packages/git/src/broker-socket-live.ts only (the cage bundles platform.ts), so nothing reachable from serve.ts loads ws, NodeSocket or NodeSocketServer (A2.10b).
import test, { after, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Effect, Exit, Fiber, type Layer, Scope } from "effect";
import { gitChildEnv } from "#git/git-env.js";
import { BrokerSocketLive } from "#git/broker-socket-live.js";
import { BrokerSocket, SocketFailed } from "#git/services.js";
import { BrokerSocketTest } from "#git/testing/broker-socket-test.js";
import { admissionJournalPath } from "#missions/admission/journal-file.js";
import { sendBrokerMessage, sendBrokerRaw } from "#missions/admission/client.js";
import { BrokerSetupError } from "#missions/admission/serve.js";
import { CONTRACT_DIGEST, brokerRepo, openBroker, spawnMessage, writePolicy, runningBroker } from "./fixtures.js";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../..");

// sun_path holds 107 bytes: socket directories go under /tmp, not the test temp dir.
const socketDirs: string[] = [];
after(() => socketDirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true })));
function socketPath(): string {
  const dir = fs.mkdtempSync("/tmp/gxt-scope-");
  socketDirs.push(dir);
  return path.join(dir, "b.sock");
}

function brokerOptions() {
  const { root, outside } = brokerRepo();
  const stateDir = path.join(outside, "state");
  return {
    root,
    harness: "claude-code",
    contractDigest: CONTRACT_DIGEST,
    policy: writePolicy(path.join(outside, "policy.json")),
    socket: socketPath(),
    assumePlatform: "ubuntu-26.04-x64",
    env: gitChildEnv({ GANTRY_STATE_DIR: stateDir }),
  };
}

const refusedConnect = (e: unknown): boolean => e instanceof SocketFailed && e.code === "ENOENT";

test("close() leaves no socket file and no lock, and nothing is served after it", async () => {
  const opts = brokerOptions();
  const running = await runningBroker(opts);
  assert.equal(fs.statSync(opts.socket).mode & 0o777, 0o600, "the socket is the user's alone");
  assert.equal((await runTest(sendBrokerMessage(opts.socket, { type: "capabilities" }), PlatformLive) as { ok?: boolean }).ok, true);
  await running.close();
  assert.equal(fs.existsSync(opts.socket), false, "the socket file went with the scope");
  await assert.rejects(runTest(sendBrokerRaw(opts.socket, '{"type":"capabilities"}\n'), PlatformLive), refusedConnect);
  const again = await runningBroker(opts);
  await again.close();
});

test("a startup refused after the socket directory was prepared leaves no socket and no lock", async () => {
  const opts = brokerOptions();
  const journal = runBridgeSync(admissionJournalPath(opts.root), bridgePlatform())!;
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, "not a journal\n");
  await assert.rejects(runningBroker(opts), (e: unknown) => e instanceof BrokerSetupError && e.code === "journal" && e._tag === "TraceRefusal");
  assert.equal(fs.existsSync(path.dirname(opts.socket)), true, "the socket directory was prepared");
  assert.equal(fs.existsSync(opts.socket), false);
  fs.rmSync(journal);
  const running = await runningBroker(opts);
  await running.close();
});

test("interrupting a listening scope stops the listener and removes the socket file", async () => {
  const socket = socketPath();
  const listening = Effect.gen(function* () {
    // Like the broker, read the connection to its end, or the server's close would wait for it.
    yield* (yield* BrokerSocket).listen(socket, (c) => {
      c.resume();
      c.end("served\n");
    });
    return yield* Effect.never;
  });
  const fiber = Effect.runFork(Effect.provide(Effect.scoped(listening), BrokerSocketLive));
  for (let i = 0; i < 200 && !fs.existsSync(socket); i += 1) await new Promise((r) => setTimeout(r, 10));
  assert.equal(await runTest(sendBrokerRaw(socket, "x\n"), PlatformLive), "served\n");
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(fs.existsSync(socket), false);
  await assert.rejects(runTest(sendBrokerRaw(socket, "x\n"), PlatformLive), refusedConnect);
});

const LAYERS: readonly (readonly [string, () => Layer.Layer<BrokerSocket>])[] = [
  ["live", () => BrokerSocketLive],
  ["test", BrokerSocketTest],
];

for (const [name, layer] of LAYERS) {
  test(`BrokerSocket (${name}): a connection is served while the listener's scope is open, refused with SocketFailed after`, async () => {
    const socket = socketPath();
    const exchange = Effect.scoped(
      Effect.gen(function* () {
        const connection = yield* (yield* BrokerSocket).connect(socket);
        return yield* Effect.promise(
          () =>
            new Promise<string>((resolve) => {
              let text = "";
              connection.on("data", (c: Buffer) => (text += c.toString("utf8")));
              connection.on("end", () => resolve(text));
              connection.end("ping\n");
            }),
        );
      }),
    );
    const program = Effect.gen(function* () {
      const scope = yield* Scope.make();
      yield* Scope.provide(scope)((yield* BrokerSocket).listen(socket, (c) => c.once("data", () => c.end("pong\n"))));
      const answered = yield* exchange;
      yield* Scope.close(scope, Exit.void);
      const refused = yield* Effect.flip(exchange);
      return { answered, refused };
    });
    const { answered, refused } = await Effect.runPromise(Effect.provide(program, layer()));
    assert.equal(answered, "pong\n");
    assert.ok(refusedConnect(refused), String(refused));
  });
}

test("A2.10b: nothing reachable from serve.ts loads ws, NodeSocket or NodeSocketServer", async () => {
  const result = await build({
    entryPoints: [path.join(ROOT, "dist/packages/missions/src/admission/serve.js")],
    bundle: true,
    platform: "node",
    format: "esm",
    write: false,
    metafile: true,
    logLevel: "silent",
  });
  const inputs = Object.keys(result.metafile.inputs);
  assert.ok(inputs.some((i) => i.endsWith("packages/git/src/broker-socket-live.js")), "the broker socket's live module is reached");
  assert.deepEqual(inputs.filter((i) => /node_modules\/ws\/|NodeSocket(Server)?\.js$/.test(i)), []);
});

// MSN-0439 (#400 S2.7, A2.11): a dispatch's workload runs in its own process group under a Scope, so nothing it started
// outlives the dispatch: neither when it ends normally nor when it is revoked mid-run, with the host's cgroup and
// without a delegated one (the dispatcher then finds no cgroup line; descendant-stop.test.ts covers the cgroup leaf).
const gone = async (pid: number): Promise<boolean> => {
  for (let i = 0; i < 200; i++) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    await new Promise((r) => setTimeout(r, 25));
  }
  return false;
};

for (const cgroup of ["the host's cgroup", "no delegated cgroup"] as const) for (const ending of ["exits", "is revoked"] as const) {
  test(`A2.11: no process of a dispatch's workload is left after it ${ending} (${cgroup})`, { skip: process.platform !== "linux" && "the broker dispatches on Linux only" }, async () => {
    const read = fs.readFileSync;
    const noCgroup = cgroup === "no delegated cgroup"
      ? mock.method(fs, "readFileSync", ((file: fs.PathOrFileDescriptor, ...rest: unknown[]) => (file === "/proc/self/cgroup" ? "" : (read as (...a: unknown[]) => unknown)(file, ...rest))) as typeof fs.readFileSync)
      : null;
    const { root, outside } = brokerRepo();
    const { broker } = openBroker(root, writePolicy(path.join(outside, "policy.json")));
    try {
      const ready = path.join(root, "ready");
      const script = `sleep 30 >/dev/null 2>&1 & echo "$$ $!" > ready.tmp && mv ready.tmp ready; ${ending === "exits" ? "exit 0" : "wait"}`;
      const running = runBridgePromise(broker.handle(spawnMessage(broker, root, ["/bin/sh", "-c", script])), PlatformLive);
      for (let i = 0; i < 400 && !fs.existsSync(ready); i++) await new Promise((r) => setTimeout(r, 10));
      const [shell, sleeper] = fs.readFileSync(ready, "utf8").trim().split(" ").map(Number);
      if (ending === "is revoked") broker.revoke();
      const result = await running;
      assert.equal(result.state, ending === "exits" ? "confirmed" : "unknown", String(result.detail));
      assert.ok(await gone(shell!), `the workload ${String(shell)} still runs`);
      assert.ok(await gone(sleeper!), `its descendant ${String(sleeper)} still runs`);
      if (noCgroup) assert.equal(result.result?.descendantCleanup ?? "none", ending === "exits" ? "none" : "unknown");
    } finally {
      noCgroup?.mock.restore();
      broker.revoke();
      fs.rmSync(root, { recursive: true, force: true });
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
}
