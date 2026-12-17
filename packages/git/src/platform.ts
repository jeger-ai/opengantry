// MSN-0415 (#400 S1.4, ADR-0064 §4a): the two live platform layers. The only file that imports platform-node-shared
// (OWNER-EFFECT-PLATFORM). Unported sync callers pass PlatformSyncLive to runBridgeSync; async callers pass PlatformLive
// to runBridgePromise. S6.3 deletes PlatformSyncLive once no runBridgeSync remains.
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import fs from "node:fs";
import net from "node:net";
import { Effect, Layer } from "effect";
import { FsAsyncLive, FsSyncLive } from "./fs-service.js";
import { GitServiceLive } from "./git-service.js";
import { ProcAsyncLive, ProcSyncLive } from "./proc-service.js";
import { BrokerSocket, SocketFailed } from "./services.js";

/** spawnSync and node:fs: `Effect.runSync` works over it. ProcService.stream and spawnScoped die with SyncUnsupported. */
export const PlatformSyncLive = Layer.mergeAll(GitServiceLive.pipe(Layer.provideMerge(ProcSyncLive)), FsSyncLive);

const NodeBase = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const NodeSpawner = NodeChildProcessSpawner.layer.pipe(Layer.provide(NodeBase));

/** platform-node-shared: asynchronous, so only runBridgePromise and the runMain bins (S5.1) run over it. */
export const PlatformLive = Layer.mergeAll(GitServiceLive.pipe(Layer.provideMerge(ProcAsyncLive)), FsAsyncLive).pipe(
  Layer.provide(Layer.merge(NodeSpawner, NodeBase)),
);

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
            fs.chmodSync(path, 0o600);
            resume(Effect.succeed(server));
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
