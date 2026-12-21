// MSN-0415 (#400 S1.4, ADR-0064 §4a): the two live platform layers. The only file that imports platform-node-shared
// (OWNER-EFFECT-PLATFORM). Unported sync callers pass PlatformSyncLive to runBridgeSync; async callers pass PlatformLive
// to runBridgePromise. S6.3 deletes PlatformSyncLive once no runBridgeSync remains.
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { Layer } from "effect";
import { ClockSyncLive } from "./clock-sync.js";
import { FsAsyncLive, FsSyncLive } from "./fs-service.js";
import { GitServiceLive } from "./git-service.js";
import { ProcAsyncLive, ProcSyncLive } from "./proc-service.js";

/**
 * spawnSync, node:fs and a parking sleep: `Effect.runSync` works over it. ProcService.stream and spawnScoped die with
 * SyncUnsupported.
 */
export const PlatformSyncLive = Layer.mergeAll(GitServiceLive.pipe(Layer.provideMerge(ProcSyncLive)), FsSyncLive, ClockSyncLive);

const NodeBase = Layer.merge(NodeFileSystem.layer, NodePath.layer);
const NodeSpawner = NodeChildProcessSpawner.layer.pipe(Layer.provide(NodeBase));

/** platform-node-shared: asynchronous, so only runBridgePromise and the runMain bins (S5.1) run over it. */
export const PlatformLive = Layer.mergeAll(GitServiceLive.pipe(Layer.provideMerge(ProcAsyncLive)), FsAsyncLive).pipe(
  Layer.provide(Layer.merge(NodeSpawner, NodeBase)),
);

/**
 * PlatformLive with files on node:fs calls (MSN-0470, #400 S4.3a): the cage's snapshot is many tiny lstat, open and read
 * calls that the thread pool only delays (3-4 ms a snapshot on 1500 files); processes stay asynchronous.
 */
export const CagePlatformLive = Layer.merge(PlatformLive, FsSyncLive);

/**
 * The asynchronous ProcService alone (MSN-0452, #400 S3.3b): a bridge whose git and files stay on the swappable bridge
 * platform merges it in for ProcService.spawnScoped, which the sync layer cannot run (the gate spawn).
 */
export const ProcLive = ProcAsyncLive.pipe(Layer.provide(NodeSpawner));
