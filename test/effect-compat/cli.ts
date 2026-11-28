// MSN-0411 probe (cli): an effect/cli command run through NodeRuntime.runMain with the platform-node-shared layers
// the Command environment needs (FileSystem, Path, Terminal, ChildProcessSpawner, Stdio).
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeRuntime from "@effect/platform-node-shared/NodeRuntime";
import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as NodeTerminal from "@effect/platform-node-shared/NodeTerminal";
import { Console, Effect, Layer } from "effect";
import { Command, Flag } from "effect/cli";

const doctor = Command.make("doctor", { json: Flag.Boolean("json") }, ({ json }) =>
  Console.log(json ? JSON.stringify({ ok: true }) : "doctor: OK"),
);

export const gantry = Command.make("gantry").pipe(Command.withSubcommands([doctor]));

const FsAndPath = Layer.mergeAll(NodeFileSystem.layer, NodePath.layer);
export const CliLive = Layer.mergeAll(
  FsAndPath,
  NodeStdio.layer,
  NodeTerminal.layer,
  NodeChildProcessSpawner.layer.pipe(Layer.provide(FsAndPath)),
);

export const main = (): void =>
  Command.run(gantry, { version: "5.0.0" }).pipe(Effect.provide(CliLive), NodeRuntime.runMain);
