// MSN-0411 probe (git): our own service tag with the two live layers of spec §4a. The sync layer is built with
// Effect.sync over node:child_process so Effect.runSync works; the async layer runs effect/process ChildProcess over
// the platform-node-shared layers (only the six allowed subpaths, never the barrel; ADR-0064 D1).
import { execFileSync } from "node:child_process";
import * as NodeChildProcessSpawner from "@effect/platform-node-shared/NodeChildProcessSpawner";
import * as NodeFileSystem from "@effect/platform-node-shared/NodeFileSystem";
import * as NodePath from "@effect/platform-node-shared/NodePath";
import { Context, Data, Effect, Layer } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

export class GitBroken extends Data.TaggedError("GitBroken")<{
  readonly gxtCode: string;
  readonly message: string;
  readonly exitCode: number;
}> {}

export class GitService extends Context.Service<
  GitService,
  {
    readonly output: (cwd: string, args: ReadonlyArray<string>) => Effect.Effect<string, GitBroken>;
  }
>()("opengantry/GitService") {}

const broken = (message: string) => new GitBroken({ gxtCode: "GXT_GIT_BROKEN", message, exitCode: 1 });

export const PlatformSyncLive: Layer.Layer<GitService> = Layer.sync(GitService, () => ({
  output: (cwd, args) =>
    Effect.sync(() => {
      try {
        return { ok: true as const, stdout: execFileSync("git", [...args], { cwd, encoding: "utf8" }) };
      } catch (error) {
        return { ok: false as const, message: String(error) };
      }
    }).pipe(Effect.flatMap((r) => (r.ok ? Effect.succeed(r.stdout) : Effect.fail(broken(r.message))))),
}));

const NodePlatform = NodeChildProcessSpawner.layer.pipe(
  Layer.provideMerge(Layer.mergeAll(NodeFileSystem.layer, NodePath.layer)),
);

export const PlatformLive: Layer.Layer<GitService> = Layer.effect(
  GitService,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    return {
      output: (cwd: string, args: ReadonlyArray<string>) =>
        spawner.string(ChildProcess.make("git", [...args], { cwd })).pipe(Effect.mapError((e) => broken(e.message))),
    };
  }),
).pipe(Layer.provide(NodePlatform));

const head = Effect.gen(function* () {
  const git = yield* GitService;
  return yield* git.output(".", ["rev-parse", "HEAD"]);
});

export const headSync = (): string => Effect.runSync(head.pipe(Effect.provide(PlatformSyncLive)));
export const headAsync = (): Promise<string> => Effect.runPromise(head.pipe(Effect.provide(PlatformLive)));
