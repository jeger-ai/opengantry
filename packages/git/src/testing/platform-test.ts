// MSN-0415 (#400 S1.4, G11): test layers for ProcService, FsService and GitService. Only tests import from testing/
// (OWNER-TESTING-LAYERS), and no tarball ships it (A1.10). They pass the same contract suite as the live layers
// (packages/git/tests/platform-contract.test.ts).
import { createHash } from "node:crypto";
import { Effect, Layer, type Scope, Stream } from "effect";
import { GitServiceLive } from "../git-service.js";
import { PlatformLive } from "../platform.js";
import { FsFailed, FsService, Locked, NotFound, type Platform, ProcBroken, type ProcChunk, type ProcHandle, type ProcOptions, type ProcResult, ProcService } from "../services.js";

/** What a scripted child does: exit with output, break, or run until killed. */
export type ProcScript = (command: string, args: ReadonlyArray<string>, options: ProcOptions) => ProcResult | { readonly broken: string } | { readonly runsUntilKilled: true };

/**
 * ProcService answering from `script`; an unscripted command is broken. `onKill` hears every kill of a long-lived child,
 * explicit or by its scope closing, as the live layers kill one.
 */
export function ProcTest(script: ProcScript, onKill: (command: string, signal: string) => void = () => {}): Layer.Layer<ProcService> {
  const answer = (command: string, args: ReadonlyArray<string>, options: ProcOptions = {}) => script(command, args, options);
  const brokenOf = (command: string, message: string) => new ProcBroken({ command, message, stderr: "" });
  const tooBig = (a: ProcResult, options: ProcOptions = {}) => {
    const max = options.maxBuffer ?? 32 * 1024 * 1024;
    return a.stdout.length > max || a.stderr.length > max;
  };
  return Layer.succeed(
    ProcService,
    ProcService.of({
      run: (command, args, options) =>
        Effect.suspend(() => {
          const a = answer(command, args, options);
          if ("broken" in a) return Effect.fail(brokenOf(command, a.broken));
          if ("runsUntilKilled" in a) return Effect.fail(brokenOf(command, "a long-lived child cannot be run to completion"));
          if (tooBig(a, options)) return Effect.fail(brokenOf(command, "output exceeded maxBuffer"));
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
        Effect.suspend((): Effect.Effect<ProcHandle, ProcBroken, Scope.Scope> => {
          const a = answer(command, args, options);
          if ("broken" in a) return Effect.fail(brokenOf(command, a.broken));
          if (!("runsUntilKilled" in a)) {
            return Effect.succeed({ pid: 0, stdout: Stream.make(a.stdout), stderr: Stream.make(a.stderr), exit: Effect.succeed(a.status), kill: () => Effect.void, signal: () => Effect.void, output: () => Stream.empty });
          }
          let killed: string | null = null;
          const kill = (signal: string) =>
            Effect.sync(() => {
              if (killed !== null) return;
              killed = signal;
              onKill(command, signal);
            });
          const handle = {
            pid: 0,
            stdout: Stream.empty,
            stderr: Stream.empty,
            exit: Effect.suspend(() => (killed !== null ? Effect.fail(brokenOf(command, `killed by ${killed}`)) : Effect.never)),
            kill: (signal: NodeJS.Signals = "SIGTERM") => kill(signal),
            signal: (signal: NodeJS.Signals) => kill(signal),
            output: () => Stream.empty,
          };
          // As the live layers: closing the scope kills a child that is still running.
          return Effect.acquireRelease(Effect.succeed(handle), () => kill("SIGTERM"));
        }),
    }),
  );
}

/** FsTest's info, readTail and write sink over the in-memory map. */
function fileInfoTest(
  files: Map<string, string>,
  hasDir: (d: string) => boolean,
  parent: (p: string) => string,
  text: (d: string | Uint8Array) => string,
): Pick<FsService["Service"], "info" | "readTail" | "openWriteScoped"> {
  return {
    openWriteScoped: (path) =>
      hasDir(parent(path))
        ? Effect.acquireRelease(
            Effect.sync(() => {
              files.set(path, "");
              return (data: Uint8Array) => Effect.sync(() => void files.set(path, `${files.get(path) ?? ""}${text(data)}`));
            }),
            () => Effect.void,
          )
        : Effect.fail(new NotFound({ path, message: `ENOENT: ${parent(path)}` })),
    info: (path) => {
      const t = files.get(path);
      if (t !== undefined) return Effect.succeed({ kind: "file", uid: process.getuid?.() ?? -1, size: new TextEncoder().encode(t).length, mtimeMs: 0, mode: 0o644 });
      return Effect.succeed(hasDir(path) ? { kind: "directory", uid: process.getuid?.() ?? -1, size: 0, mtimeMs: 0, mode: 0o755 } : null);
    },
    readTail: (path, maxBytes) => {
      const t = files.get(path);
      if (t === undefined) return Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` }));
      const bytes = new TextEncoder().encode(t);
      return Effect.succeed(bytes.subarray(Math.max(0, bytes.length - maxBytes)));
    },
  };
}

/** FsTest's append handle over the in-memory map (fd -1). */
function appendTest(files: Map<string, string>, hasDir: (d: string) => boolean, parent: (p: string) => string, text: (d: string | Uint8Array) => string, path: string) {
  if (!hasDir(parent(path))) return Effect.fail(new NotFound({ path, message: `ENOENT: ${parent(path)}` }));
  const bytes = () => new TextEncoder().encode(files.get(path) ?? "");
  return Effect.acquireRelease(
    Effect.sync(() => {
      if (!files.has(path)) files.set(path, "");
      return {
        fd: -1,
        size: Effect.sync(() => bytes().length),
        write: (data: Uint8Array, offset: number) =>
          Effect.sync(() => {
            files.set(path, `${files.get(path) ?? ""}${text(data.subarray(offset))}`);
            return data.length - offset;
          }),
        sync: Effect.void,
        truncate: (length: number) => Effect.sync(() => void files.set(path, text(bytes().subarray(0, length)))),
      };
    }),
    () => Effect.void,
  );
}

/** FsTest's remove and move: a path and everything under it. */
function treeTest(files: Map<string, string>, dirs: Set<string>, hasDir: (d: string) => boolean): Pick<FsService["Service"], "remove" | "move" | "chmod"> {
  const under = (k: string, p: string) => k === p || k.startsWith(`${p}/`);
  return {
    chmod: (path) => (files.has(path) || hasDir(path) ? Effect.void : Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` }))),
    remove: (path, options = {}) =>
      Effect.sync(() => {
        for (const k of [...files.keys()]) if (k === path || (options.recursive === true && under(k, path))) files.delete(k);
        for (const d of [...dirs]) if (d === path || (options.recursive === true && under(d, path))) dirs.delete(d);
      }),
    move: (from, to) => {
      if (!files.has(from) && !hasDir(from)) return Effect.fail(new NotFound({ path: from, message: `ENOENT: ${from}` }));
      return Effect.sync(() => {
        for (const [k, v] of [...files]) {
          if (!under(k, from)) continue;
          files.delete(k);
          files.set(to + k.slice(from.length), v);
        }
        for (const d of [...dirs]) {
          if (!under(d, from)) continue;
          dirs.delete(d);
          dirs.add(to + d.slice(from.length));
        }
      });
    },
  };
}

/**
 * FsService over an in-memory map of path to text; `files` is the map, so a test can inspect or seed it. As on disk, a
 * write needs its directory: `/tmp`, a directory from mkdtempScoped, or the directory of a seeded file.
 */
export function FsTest(files: Map<string, string> = new Map()): Layer.Layer<FsService> {
  let next = 0;
  const dirs = new Set(["/tmp"]);
  const parent = (p: string) => p.slice(0, Math.max(0, p.lastIndexOf("/")));
  const hasDir = (d: string) => dirs.has(d) || [...files.keys()].some((k) => parent(k) === d);
  const text = (data: string | Uint8Array) => (typeof data === "string" ? data : new TextDecoder().decode(data));
  return Layer.succeed(
    FsService,
    FsService.of({
      readText: (path) => {
        const t = files.get(path);
        return t === undefined ? Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` })) : Effect.succeed(t);
      },
      readBytes: (path) => {
        const t = files.get(path);
        return t === undefined ? Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` })) : Effect.succeed(new TextEncoder().encode(t));
      },
      makeDirectory: (path) =>
        Effect.sync(() => {
          for (let d = path; d !== "" && !dirs.has(d); d = parent(d)) dirs.add(d);
        }),
      realPath: (path) => (hasDir(path) || files.has(path) ? Effect.succeed(path) : Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` }))),
      stat: (path) => Effect.succeed(files.has(path) ? "file" : hasDir(path) ? "directory" : null),
      ...fileInfoTest(files, hasDir, parent, text),
      readDirectory: (path) => {
        if (!hasDir(path)) return Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` }));
        const names = [...files.keys(), ...dirs].filter((k) => parent(k) === path).map((k) => k.slice(path.length + 1));
        return Effect.succeed([...new Set(names)].sort());
      },
      // No links in the map: every entry is a file or a directory (MSN-0469).
      readDirectoryEntries: (path) => {
        if (!hasDir(path)) return Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` }));
        const names = [...new Set([...files.keys(), ...dirs].filter((k) => parent(k) === path))];
        return Effect.succeed(names.map((k) => ({ name: k.slice(path.length + 1), kind: files.has(k) ? ("file" as const) : ("directory" as const) })));
      },
      readLink: (path) => Effect.fail(new FsFailed({ path, message: `EINVAL: ${path} is not a symbolic link` })),
      makeSymlink: (_target, path) => Effect.fail(new FsFailed({ path, message: `ENOTSUP: FsTest holds no symbolic links` })),
      openRegularScoped: (path) => {
        const t = files.get(path);
        if (t === undefined) return Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` }));
        const bytes = new TextEncoder().encode(t);
        return Effect.succeed({ size: bytes.length, mode: 0o644, read: Effect.succeed(bytes), sha256: Effect.sync(() => createHash("sha256").update(bytes).digest("hex")) });
      },
      writeAtomic: (path, data) =>
        hasDir(parent(path)) ? Effect.sync(() => void files.set(path, text(data))) : Effect.fail(new NotFound({ path, message: `ENOENT: ${parent(path)}` })),
      mkdtempScoped: (prefix, directory = "/tmp") =>
        Effect.acquireRelease(
          Effect.sync(() => {
            const dir = `${directory}/${prefix}${String(next++)}`;
            dirs.add(dir);
            return dir;
          }),
          (dir) =>
            Effect.sync(() => {
              dirs.delete(dir);
              for (const k of [...files.keys()]) if (k.startsWith(`${dir}/`)) files.delete(k);
            }),
        ),
      lockScoped: (path) => {
        const owner = `test-owner-${String(next++)}`;
        const acquire = Effect.suspend((): Effect.Effect<void, Locked | NotFound> => {
          if (files.has(path)) return Effect.fail(new Locked({ path, message: `${path} is held` }));
          if (!hasDir(parent(path))) return Effect.fail(new NotFound({ path, message: `ENOENT: ${parent(path)}` }));
          return Effect.sync(() => void files.set(path, owner));
        });
        return Effect.acquireRelease(acquire, () => Effect.sync(() => void (files.get(path) === owner && files.delete(path))));
      },
      openAppendScoped: (path) => appendTest(files, hasDir, parent, text, path),
      syncDirectory: (path) => (hasDir(path) ? Effect.void : Effect.fail(new NotFound({ path, message: `ENOENT: ${path}` }))),
      ...treeTest(files, dirs, hasDir),
    }),
  );
}

/** GitService (the shared implementation) over ProcTest, plus FsTest. */
export function PlatformTest(script: ProcScript, files?: Map<string, string>, onKill?: (command: string, signal: string) => void) {
  return Layer.mergeAll(GitServiceLive.pipe(Layer.provideMerge(ProcTest(script, onKill))), FsTest(files));
}

type Run = ProcService["Service"]["run"];

/**
 * PlatformLive with every `ProcService.run` going through `wrap` (MSN-0490): a test hands a call on to `live`, changes
 * its options or answers itself. GitService is the live one over it, so every git call goes through `wrap`,
 * `rev-parse --show-toplevel` included: a broad fault matcher also breaks repository-root lookups.
 */
export function PlatformWith(wrap: (live: Run) => Run): Layer.Layer<Platform> {
  const proc = Layer.effect(
    ProcService,
    Effect.map(ProcService, (live) => ProcService.of({ ...live, run: wrap(live.run) })),
  );
  // fresh: PlatformLive holds a GitServiceLive over the live ProcService, and one build shares a layer by reference.
  return Layer.merge(PlatformLive, Layer.fresh(GitServiceLive).pipe(Layer.provideMerge(proc), Layer.provide(PlatformLive)));
}

/**
 * PlatformLive, except for the runs `match` picks. They run for real, then: "fail" reports exit 128 with no output, as a
 * git that refuses; `{ cut: n }` gives them a `maxBuffer` of n bytes, so the live layer itself meets the overflow.
 */
export function PlatformFaulty(match: (args: ReadonlyArray<string>) => boolean, fault: "fail" | { readonly cut: number }): Layer.Layer<Platform> {
  const refused: ProcResult = { status: 128, stdout: new Uint8Array(), stderr: new TextEncoder().encode("fatal: injected failure\n") };
  return PlatformWith((live) => (command, args, options) => {
    if (!match(args)) return live(command, args, options);
    return fault === "fail" ? Effect.as(live(command, args, options), refused) : live(command, args, { ...options, maxBuffer: fault.cut });
  });
}
