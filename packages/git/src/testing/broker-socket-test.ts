// MSN-0438 (#400 S2.6, G11): an in-memory BrokerSocket. A connection is a stream pair (node:stream duplexPair), keyed
// by path; no file is created. It keeps the live layer's lifetime rules: a connect with no listener, or after the
// listener's scope closed, fails with SocketFailed (ENOENT); closing a connection's scope destroys it.
import { duplexPair, type Duplex } from "node:stream";
import { Effect, Layer } from "effect";
import { BrokerSocket, SocketFailed } from "../services.js";

export function BrokerSocketTest(): Layer.Layer<BrokerSocket> {
  const listeners = new Map<string, (connection: Duplex) => void>();
  return Layer.succeed(
    BrokerSocket,
    BrokerSocket.of({
      listen: (path, onConnection) =>
        Effect.acquireRelease(
          Effect.suspend(() =>
            listeners.has(path)
              ? Effect.fail(new SocketFailed({ path, code: "EADDRINUSE", message: `listen EADDRINUSE: address already in use ${path}` }))
              : Effect.sync(() => void listeners.set(path, onConnection)),
          ),
          () => Effect.sync(() => void listeners.delete(path)),
        ),
      connect: (path) =>
        Effect.acquireRelease(
          Effect.suspend(() => {
            const onConnection = listeners.get(path);
            if (onConnection === undefined) return Effect.fail(new SocketFailed({ path, code: "ENOENT", message: `connect ENOENT ${path}` }));
            const [client, server] = duplexPair();
            onConnection(server);
            return Effect.succeed(client);
          }),
          (client) => Effect.sync(() => client.destroy()),
        ),
    }),
  );
}
