// MSN-0411: preloaded with `node --import` by scripts/effect-measure.mjs to approximate the main CLI's cold start after
// the migration. The main package is not bundled, so "after" is today's CLI plus the load of the Effect modules it will
// use: the effect barrel, effect/Schema, effect/cli, effect/process and the six platform-node-shared modules. A
// trivial runSync exercises the runtime once.
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as NodeTerminal from "@effect/platform-node-shared/NodeTerminal";
import { Effect, Layer, Schema } from "effect";
import * as Cli from "effect/cli";
import * as Process from "effect/process";

const loaded = [NodeChildProcessSpawner, NodeFileSystem, NodePath, NodeRuntime, NodeStdio, NodeTerminal, Layer, Schema, Cli, Process];
Effect.runSync(Effect.succeed(loaded.length));
