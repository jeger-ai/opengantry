// MSN-0438 (#400 S2.6): the admission broker's socket lives in a Scope (A2.9, trust row "admission broker socket
// peers": no listener or socket file survives the scope, and no request is served after close), on raw node:net in
// packages/git/src/broker-socket-live.ts only (the cage bundles platform.ts), so nothing reachable from serve.ts loads ws, NodeSocket or NodeSocketServer (A2.10b).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { Effect, Exit, Fiber, type Layer, Scope } from "effect";
import { gitChildEnv } from "#git/git.js";
import { BrokerSocketLive } from "#git/broker-socket-live.js";
import { BrokerSocket, SocketFailed } from "#git/services.js";
import { BrokerSocketTest } from "#git/testing/broker-socket-test.js";
import { admissionJournalPath } from "#missions/admission/journal-file.js";
import { sendBrokerMessage, sendBrokerRaw } from "#missions/admission/client.js";
import { BrokerSetupError, startBroker } from "#missions/admission/serve.js";
import { CONTRACT_DIGEST, brokerRepo, writePolicy } from "./fixtures.js";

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
  const running = await startBroker(opts);
  assert.equal(fs.statSync(opts.socket).mode & 0o777, 0o600, "the socket is the user's alone");
  assert.equal((await sendBrokerMessage(opts.socket, { type: "capabilities" }) as { ok?: boolean }).ok, true);
  await running.close();
  assert.equal(fs.existsSync(opts.socket), false, "the socket file went with the scope");
  await assert.rejects(sendBrokerRaw(opts.socket, '{"type":"capabilities"}\n'), refusedConnect);
  const again = await startBroker(opts);
  await again.close();
});

test("a startup refused after the socket directory was prepared leaves no socket and no lock", async () => {
  const opts = brokerOptions();
  const journal = admissionJournalPath(opts.root)!;
  fs.mkdirSync(path.dirname(journal), { recursive: true });
  fs.writeFileSync(journal, "not a journal\n");
  await assert.rejects(startBroker(opts), (e: unknown) => e instanceof BrokerSetupError && e.code === "journal" && e._tag === "TraceRefusal");
  assert.equal(fs.existsSync(path.dirname(opts.socket)), true, "the socket directory was prepared");
  assert.equal(fs.existsSync(opts.socket), false);
  fs.rmSync(journal);
  const running = await startBroker(opts);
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
  assert.equal(await sendBrokerRaw(socket, "x\n"), "served\n");
  await Effect.runPromise(Fiber.interrupt(fiber));
  assert.equal(fs.existsSync(socket), false);
  await assert.rejects(sendBrokerRaw(socket, "x\n"), refusedConnect);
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
