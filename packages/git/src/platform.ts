// MSN-0415 (#400 S1.4, ADR-0064 §4a): the live platform layers. The only file that imports platform-node-shared
// (OWNER-EFFECT-PLATFORM), with cli-platform.ts for the bins.
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { Layer } from "effect";
import { FsAsyncLive, FsSyncLive } from "./fs-service.js";
import { GitServiceLive } from "./git-service.js";
import { ProcAsyncLive } from "./proc-service.js";

const NodeBase = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const NodeSpawner = NodeChildProcessSpawner.layer.pipe(Layer.provide(NodeBase));

/** platform-node-shared: asynchronous. The bins run over it, and so do the tests (S6.3). */
export const PlatformLive = Layer.mergeAll(GitServiceLive.pipe(Layer.provideMerge(ProcAsyncLive)), FsAsyncLive).pipe(
  Layer.provide(Layer.merge(NodeSpawner, NodeBase)),
);

/**
 * PlatformLive with files on node:fs calls (MSN-0470, #400 S4.3a): the cage's snapshot is many tiny lstat, open and read
 * calls that the thread pool only delays (3-4 ms a snapshot on 1500 files); processes stay asynchronous.
 */
export const CagePlatformLive = Layer.merge(PlatformLive, FsSyncLive);
