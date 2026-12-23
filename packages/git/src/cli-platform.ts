// MSN-0475 (#400 S5.1): what an `effect/cli` program runs on, and the runner for the bins. Apart from platform.ts, the
// only module that imports platform-node-shared (OWNER-EFFECT-PLATFORM): the terminal and stdio layers stay out of the
// cage bundle, which imports platform.ts.
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import * as NodeStdio from "@effect/platform-node-shared/NodeStdio";
import * as NodeTerminal from "@effect/platform-node-shared/NodeTerminal";
import { Effect, Layer, Runtime } from "effect";

const NodeBase = Layer.merge(NodeFileSystem.layer, NodePath.layer);

/** What an effect/cli Prompt runs on (MSN-0478): the node terminal, files and paths. */
export const CliPromptLive = Layer.merge(NodeBase, NodeTerminal.layer);

/** The environment `effect/cli` asks for: files, paths, the terminal, stdio (the argv) and a process spawner. */
export const CliPlatformLive = Layer.mergeAll(NodeBase, NodeStdio.layer, NodeTerminal.layer, NodeChildProcessSpawner.layer.pipe(Layer.provide(NodeBase)));

/** The signals that end a run. SIGHUP (a closed terminal): a check in its own process group would not get it. */
const ENDING = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
let dropSignalListeners = (): void => {};

/**
 * Takes these signals back from {@link runMain} (MSN-0479) for a command that ends on its own handlers; until it
 * installs them a signal kills the process, as in 4.1. One event-loop turn first delivers a signal still pending.
 */
export const ownSignals: Effect.Effect<void> = Effect.andThen(Effect.yieldNow, Effect.sync(() => dropSignalListeners()));

/**
 * NodeRuntime.runMain, except for a signal (MSN-0476, #400 S5.2): it interrupts the program, its
 * finalizers run, and then the signal is raised again with no handler left, so the process dies by it as 4.1's did
 * (signal-exit.test.ts; git and callers see the signal, not exit 130). Otherwise the teardown's code, and
 * `process.exit` only when it is not 0, so a command's own `process.exitCode` stands.
 */
const runUntilSignal = Runtime.makeRunMain(({ fiber, teardown }) => {
  let received: NodeJS.Signals | null = null;
  const onSignal = (signal: NodeJS.Signals): void => {
    received = signal;
    fiber.interruptUnsafe(fiber.id);
  };
  for (const signal of ENDING) process.on(signal, onSignal);
  dropSignalListeners = () => {
    for (const signal of ENDING) process.off(signal, onSignal);
  };
  fiber.addObserver((exit) => {
    dropSignalListeners();
    if (received !== null) return void process.kill(process.pid, received);
    teardown(exit, (code) => {
      if (code !== 0) process.exit(code);
    });
  });
});

/** The bins' runner; it yields before the end, as ownSignals does: a program that ends can leave a server running (mcp serve). */
export const runMain = <E, A>(program: Effect.Effect<A, E>, options: { readonly disableErrorReporting: boolean; readonly teardown: Runtime.Teardown }): void =>
  runUntilSignal(Effect.ensuring(program, Effect.yieldNow), options);
