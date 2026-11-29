// MSN-0415 (#400 S1.4, G11): test layers for ProcService, FsService and GitService. Only tests import from testing/
// (OWNER-TESTING-LAYERS), and no tarball ships it (A1.10). They pass the same contract suite as the live layers
// (packages/git/tests/platform-contract.test.ts).
import { Effect, Layer, Stream } from "effect";
import { GitServiceLive } from "../git-service.js";
import { FsService, Locked, NotFound, ProcBroken, type ProcChunk, type ProcOptions, type ProcResult, ProcService } from "../services.js";

/** What a scripted child does: exit with output, break, or run until killed. */
export type ProcScript = (command: string, args: ReadonlyArray<string>, options: ProcOptions) => ProcResult | { readonly broken: string } | { readonly runsUntilKilled: true };

/** ProcService answering from `script`; an unscripted command is broken. */
export function ProcTest(script: ProcScript): Layer.Layer<ProcService> {
  const answer = (command: string, args: ReadonlyArray<string>, options: ProcOptions = {}) => script(command, args, options);
  const brokenOf = (command: string, message: string) => new ProcBroken({ command, message });
  return Layer.succeed(
    ProcService,
    ProcService.of({
      run: (command, args, options) =>
        Effect.suspend(() => {
          const a = answer(command, args, options);
          if ("broken" in a) return Effect.fail(brokenOf(command, a.broken));
          if ("runsUntilKilled" in a) return Effect.fail(brokenOf(command, "a long-lived child cannot be run to completion"));
          return Effect.succeed(a);
        }),
      stream: (command, args, options) =>
        Stream.suspend(() => {
          const a = answer(command, args, options);
          if ("broken" in a) return Stream.fail(brokenOf(command, a.broken));
          if ("runsUntilKilled" in a) return Stream.never;
          const chunks: ProcChunk[] = [];
          if (a.stdout.length > 0) chunks.push({ _tag: "Stdout", bytes: a.stdout });
          if (a.stderr.length > 0) chunks.push({ _tag: "Stderr", bytes: a.stderr });
          return Stream.fromIterable([...chunks, { _tag: "Exit", status: a.status }]);
        }),
      spawnScoped: (command, args, options) =>
        Effect.suspend(() => {
          const a = answer(command, args, options);
          if ("broken" in a) return Effect.fail(brokenOf(command, a.broken));
          let killed: string | null = null;
          const long = "runsUntilKilled" in a;
          return Effect.succeed({
            pid: 0,
            stdout: long ? Stream.empty : Stream.make(a.stdout),
            stderr: long ? Stream.empty : Stream.make(a.stderr),
            exit: long
              ? Effect.suspend(() => (killed !== null ? Effect.fail(brokenOf(command, `killed by ${killed}`)) : Effect.never))
              : Effect.succeed(a.status),
            kill: (signal = "SIGTERM") => Effect.sync(() => void (killed = signal)),
          });
        }),
    }),
  );
}

/** FsService over an in-memory map of path to text; `files` is the map, so a test can inspect or seed it. */
export function FsTest(files: Map<string, string> = new Map()): Layer.Layer<FsService> {
  let next = 0;
  const text = (data: string | Uint8Array) => (typeof data === "string" ? data : new TextDecoder().decode(data));
  return Layer.succeed(
    FsService,
    FsService.of({
      readText: (path) => {
        const t = files.get(path);
        return t === undefined ? Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` })) : Effect.succeed(t);
      },
      writeAtomic: (path, data) => Effect.sync(() => void files.set(path, text(data))),
      mkdtempScoped: (prefix, directory = "/tmp") =>
        Effect.acquireRelease(Effect.sync(() => `${directory}/${prefix}${String(next++)}`), (dir) =>
          Effect.sync(() => {
            for (const k of [...files.keys()]) if (k.startsWith(`${dir}/`)) files.delete(k);
          }),
        ),
      lockScoped: (path) => {
        const owner = `test-owner-${String(next++)}`;
        const acquire = Effect.suspend(() =>
          files.has(path) ? Effect.fail(new Locked({ path, message: `${path} is held` })) : Effect.sync(() => void files.set(path, owner)),
        );
        return Effect.acquireRelease(acquire, () => Effect.sync(() => void (files.get(path) === owner && files.delete(path))));
      },
    }),
  );
}

/** GitService (the shared implementation) over ProcTest, plus FsTest. */
export function PlatformTest(script: ProcScript, files?: Map<string, string>) {
  return Layer.mergeAll(GitServiceLive.pipe(Layer.provideMerge(ProcTest(script))), FsTest(files));
}
