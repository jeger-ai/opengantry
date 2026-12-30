// MSN-0438 (#400 S2.6, D1): the admission broker's socket over raw node:net, in its own module so that only the broker
// and its client load node:net (the cage bundles platform.ts and stays network-clean).
import fs from "node:fs";
import net from "node:net";
import { Effect, Layer } from "effect";
import { BrokerSocket, SocketFailed } from "./services.js";

const socketFailed = (path: string, err: unknown): SocketFailed =>
  new SocketFailed({ path, code: (err as NodeJS.ErrnoException).code, message: err instanceof Error ? err.message : String(err) });

/**
 * The admission broker's socket over raw node:net (S2.6): the one network exception D1 allows, and only in this file.
 * No NodeSocket or NodeSocketServer (they reach `ws` and any host).
 */
export const BrokerSocketLive = Layer.succeed(
  BrokerSocket,
  BrokerSocket.of({
    listen: (path, onConnection) =>
      Effect.acquireRelease(
        Effect.callback<net.Server, SocketFailed>((resume) => {
          const server = net.createServer({ allowHalfOpen: true }, onConnection);
          const oldMask = process.umask(0o177);
          server.once("error", (err) => {
            process.umask(oldMask);
            resume(Effect.fail(socketFailed(path, err)));
          });
          server.listen(path, () => {
            process.umask(oldMask);
            try {
              fs.chmodSync(path, 0o600);
              resume(Effect.succeed(server));
            } catch (err) {
              server.close(() => resume(Effect.fail(socketFailed(path, err))));
            }
          });
        }),
        (server) =>
          Effect.callback<void>((resume) => {
            server.close(() => {
              fs.rmSync(path, { force: true });
              resume(Effect.void);
            });
          }),
      ).pipe(Effect.asVoid),
    connect: (path) =>
      Effect.acquireRelease(
        Effect.callback<net.Socket, SocketFailed>((resume) => {
          const socket = net.createConnection(path);
          const failed = (err: Error) => resume(Effect.fail(socketFailed(path, err)));
          socket.once("error", failed);
          socket.once("connect", () => {
            socket.off("error", failed);
            // Until the caller listens, an error stays readable as socket.errored and must not crash the process.
            socket.on("error", () => {});
            resume(Effect.succeed(socket));
          });
        }),
        (socket) => Effect.sync(() => socket.destroy()),
      ),
  }),
);
