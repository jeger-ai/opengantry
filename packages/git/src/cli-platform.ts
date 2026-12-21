// MSN-0475 (#400 S5.1): what an `effect/cli` program runs on, and the runner for the bins. Apart from platform.ts, the
// only module that imports platform-node-shared (OWNER-EFFECT-PLATFORM): the terminal and stdio layers stay out of the
// cage bundle, which imports platform.ts.
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as NodeTerminal from "@effect/platform-node-shared/NodeTerminal";
import { Layer } from "effect";

const NodeBase = Layer.merge(NodeFileSystem.layer, NodePath.layer);

/** The environment `effect/cli` asks for: files, paths, the terminal, stdio (the argv) and a process spawner. */
export const CliPlatformLive = Layer.mergeAll(NodeBase, NodeStdio.layer, NodeTerminal.layer, NodeChildProcessSpawner.layer.pipe(Layer.provide(NodeBase)));

/** NodeRuntime.runMain: SIGINT and SIGTERM interrupt the program; `process.exit` only for a failure or a signal. */
export const runMain = NodeRuntime.runMain;
