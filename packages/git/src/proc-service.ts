// MSN-0415 (#400 S1.4): ProcService on both layers. The sync constructor runs spawnSync (run only); the async one runs
// over effect's ChildProcessSpawner, which platform.ts provides from platform-node-shared. `run` and `stream` keep
// spawnSync's behaviour: the child stays in this process's group (Ctrl-C reaches it) and input the child does not read
// (EPIPE) breaks the run. `spawnScoped` children lead their own process group, as today's long-lived children do
// (admission dispatch, the sandbox probe), so closing the scope kills the child and its descendants: SIGTERM, then
// SIGKILL after FORCE_KILL_AFTER. MSN-0439 (S2.7): `spawnScoped` runs on node:child_process, because platform-node-shared
// 4.1.5 cannot hand a child held fds or an argv0, and 4.2.1's spawner imports node:net, which the cage bundle must not.
import { type ChildProcess as NodeChild, spawn, spawnSync, type SpawnSyncOptions, type SpawnSyncReturns } from "node:child_process";
import type { Readable } from "node:stream";
import { Effect, Exit, Fiber, Layer, type Scope, Stream } from "effect";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import { EndsByInterrupt, ProcBroken, type ProcChunk, type ProcHandle, type ProcOptions, ProcService, SyncUnsupported } from "./services.js";

export const DEFAULT_MAX_BUFFER = 32 * 1024 * 1024;
/** How long a child may ignore SIGTERM before it gets SIGKILL (scope close and ProcHandle.kill). */
export const FORCE_KILL_AFTER = "3 seconds";

const described = (command: string, args: ReadonlyArray<string>): string => [command, ...args].join(" ");
const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));
const text = (b: Uint8Array | Buffer | string | null | undefined): string => (b == null ? "" : typeof b === "string" ? b : Buffer.from(b).toString("utf8"));
// A view over the same memory, not a copy: git output can be tens of MB (MSN-0418 review).
const bytes = (b: Uint8Array | Buffer | string | null | undefined): Uint8Array =>
  b == null ? new Uint8Array() : typeof b === "string" ? new TextEncoder().encode(b) : new Uint8Array(b.buffer, b.byteOffset, b.byteLength);

/** The spawnSync ProcService uses; tests give a wrapper that rewrites what it returns (MSN-0389 faults). */
export type SpawnSyncFn = (command: string, args: string[], options: SpawnSyncOptions) => SpawnSyncReturns<Buffer | string>;

/**
 * spawnSync: a run is broken when spawnSync throws or reports an error (ENOENT, ENOBUFS, EPIPE) or a signal (MSN-0389).
 * `spawn` is spawnSync unless a test layer passes a wrapper (packages/git/src/testing/platform-test.ts).
 */
export function makeProcSync(spawn: SpawnSyncFn = spawnSync): ProcService["Service"] {
  const unsupported = (operation: string) => new SyncUnsupported({ operation });
  return {
    run: (command, args, options = {}) =>
      Effect.suspend(() => {
        const what = described(command, args);
        let r: SpawnSyncReturns<Buffer | string>;
        try {
          r = spawn(command, [...args], {
            cwd: options.cwd,
            env: options.env,
            maxBuffer: options.maxBuffer ?? DEFAULT_MAX_BUFFER,
            ...(options.input !== undefined ? { input: options.input } : {}),
            ...(options.timeout !== undefined ? { timeout: options.timeout } : {}),
          });
        } catch (e) {
          return Effect.fail(new ProcBroken({ command: what, message: messageOf(e), stderr: "" }));
        }
        const broken = r.error ? r.error.message : r.signal ? `${command} killed by ${r.signal}` : r.status === null ? "no exit status" : null;
        const code = (r.error as NodeJS.ErrnoException | undefined)?.code;
        if (broken !== null || r.status === null) {
          return Effect.fail(new ProcBroken({ command: what, message: broken ?? "no exit status", stderr: text(r.stderr), ...(r.signal ? { signal: r.signal } : {}), ...(code ? { code } : {}) }));
        }
        return Effect.succeed({ status: r.status, stdout: bytes(r.stdout), stderr: bytes(r.stderr) });
      }),
    stream: () => Stream.die(unsupported("ProcService.stream")),
    spawnScoped: () => Effect.die(unsupported("ProcService.spawnScoped")),
  };
}

function command(cmd: string, args: ReadonlyArray<string>, options: ProcOptions): ChildProcess.Command {
  return ChildProcess.make(cmd, [...args], {
    cwd: options.cwd,
    ...(options.env !== undefined ? { env: options.env, extendEnv: false } : {}),
    // The child stays in this process's group, as spawnSync's children do.
    detached: false,
    forceKillAfter: FORCE_KILL_AFTER,
    stdin: options.input === undefined ? "ignore" : "pipe",
  });
}

/** Collect a stream, failing as soon as it passes `max` bytes. */
function collect(stream: Stream.Stream<Uint8Array, ProcBroken>, max: number, what: string): Effect.Effect<Uint8Array, ProcBroken> {
  return Stream.runFoldEffect(
    stream,
    () => ({ size: 0, parts: [] as Uint8Array[] }),
    (acc, part) =>
      acc.size + part.length > max
        ? Effect.fail(new ProcBroken({ command: what, message: `output exceeded maxBuffer (${String(max)} bytes)`, stderr: "" }))
        : Effect.succeed({ size: acc.size + part.length, parts: [...acc.parts, part] }),
  ).pipe(Effect.map(({ parts }) => new Uint8Array(Buffer.concat(parts))));
}

/** Whether a process is left in the group `pid` leads. */
function groupExists(pid: number | undefined): boolean {
  try {
    return pid !== undefined && process.kill(-pid, 0);
  } catch {
    return false;
  }
}

/** A long-lived child under a Scope: closing it signals the child (its group, when it leads one) as `kill` does. */
export const spawnScopedNode = (cmd: string, args: ReadonlyArray<string>, options: ProcOptions = {}): Effect.Effect<ProcHandle, ProcBroken, Scope.Scope> =>
  Effect.flatMap(EndsByInterrupt, (ends) => spawnNode(cmd, args, options, options.group === "on-interrupt" ? ends : (options.group ?? true)));

function spawnNode(cmd: string, args: ReadonlyArray<string>, options: ProcOptions, group: boolean): Effect.Effect<ProcHandle, ProcBroken, Scope.Scope> {
  const what = described(cmd, args);
  const broken = (message: string, extra: { signal?: NodeJS.Signals; code?: string } = {}) => new ProcBroken({ command: what, message, stderr: "", ...extra });
  const acquire = Effect.callback<{ child: NodeChild; exited: Promise<[number | null, NodeJS.Signals | null]> }, ProcBroken>((resume) => {
    let child: NodeChild;
    try {
      child = spawn(cmd, [...args], {
        cwd: options.cwd,
        env: options.env as NodeJS.ProcessEnv | undefined,
        ...(options.argv0 !== undefined ? { argv0: options.argv0 } : {}),
        detached: group,
        stdio: [...(options.stdio ?? [options.input === undefined ? "ignore" : "pipe", "pipe", "pipe"]), ...(options.fds ?? []).map((f) => (f === "output" ? "pipe" : f))],
      });
    } catch (e) {
      return resume(Effect.fail(broken(messageOf(e), { code: (e as NodeJS.ErrnoException).code })));
    }
    const exited = new Promise<[number | null, NodeJS.Signals | null]>((done) => child.once("exit", (code, signal) => done([code, signal])));
    child.once("error", (e: NodeJS.ErrnoException) => resume(Effect.fail(broken(e.message, { code: e.code }))));
    child.once("spawn", () => {
      child.on("error", () => {}); // a failed kill of a child that is gone
      if (options.input !== undefined) child.stdin?.on("error", () => {}).end(options.input);
      resume(Effect.succeed({ child, exited }));
    });
  });
  // The leader through ChildProcess.kill (a failure there is an 'error' event, handled above), never again after SIGKILL,
  // then its group.
  let killed = false;
  const send = (child: NodeChild, signal: NodeJS.Signals): void => {
    if (!killed && child.exitCode === null && child.signalCode === null) child.kill(signal);
    killed ||= signal === "SIGKILL";
    try {
      if (group && child.pid !== undefined) process.kill(-child.pid, signal);
    } catch {
      // ESRCH: nothing left in the group.
    }
  };
  // The signal, then SIGKILL once FORCE_KILL_AFTER passes without the child exiting; a group gets SIGKILL either way, for
  // the descendants that outlive their leader.
  const terminate = (child: NodeChild, exited: Promise<unknown>, signal: NodeJS.Signals) =>
    Effect.gen(function* () {
      send(child, signal);
      yield* Effect.raceFirst(Effect.promise(() => exited), Effect.sleep(FORCE_KILL_AFTER));
      if (group || (child.exitCode === null && child.signalCode === null)) send(child, "SIGKILL");
      yield* Effect.promise(() => exited);
    });
  // "on-interrupt": nothing to do for a child that ended by itself. Else the whole group gets the grace, not the leader
  // alone: a shell dies of SIGTERM at once, while what it runs may still be saving its work.
  const ended = (child: NodeChild): boolean => child.exitCode !== null || child.signalCode !== null;
  const interrupted = (child: NodeChild, exited: Promise<unknown>) =>
    Effect.gen(function* () {
      send(child, "SIGTERM");
      yield* Effect.raceFirst(Effect.repeat(Effect.sleep("20 millis"), { while: () => groupExists(child.pid) }), Effect.sleep(FORCE_KILL_AFTER));
      send(child, "SIGKILL");
      yield* Effect.promise(() => exited);
    });
  const close = (child: NodeChild, exited: Promise<unknown>, exit: Exit.Exit<unknown, unknown>) => {
    if (options.group !== "on-interrupt" || !group) return terminate(child, exited, "SIGTERM");
    return ended(child) && !Exit.hasInterrupts(exit) ? Effect.void : interrupted(child, exited);
  };
  const read = (r: Readable | null | undefined): Stream.Stream<Uint8Array, ProcBroken> =>
    r ? Stream.fromAsyncIterable(r as AsyncIterable<Buffer>, (e) => broken(messageOf(e))).pipe(Stream.map((b) => bytes(b))) : Stream.empty;
  return Effect.acquireRelease(acquire, ({ child, exited }, exit) => close(child, exited, exit)).pipe(
    Effect.map(({ child, exited }): ProcHandle => ({
      pid: child.pid ?? 0,
      stdout: read(child.stdout),
      stderr: read(child.stderr),
      exit: Effect.flatMap(Effect.promise(() => exited), ([code, signal]) =>
        code !== null ? Effect.succeed(code) : Effect.fail(broken(`${cmd} killed by ${String(signal)}`, signal ? { signal } : {})),
      ),
      kill: (signal) => terminate(child, exited, signal ?? "SIGTERM"),
      signal: (signal) => Effect.sync(() => send(child, signal)),
      output: (fd) => read(child.stdio[fd] as Readable | null | undefined),
    })),
  );
}

/** effect's ChildProcessSpawner; every PlatformError becomes ProcBroken, including a signal at exit. */
export const ProcAsyncLive = Layer.effect(
  ProcService,
  Effect.gen(function* () {
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const spawnIn = (cmd: string, args: ReadonlyArray<string>, options: ProcOptions) => {
      const what = described(cmd, args);
      const broken = (e: unknown) => new ProcBroken({ command: what, message: messageOf(e), stderr: "" });
      return Effect.gen(function* () {
        const h = yield* spawner.spawn(command(cmd, args, options)).pipe(Effect.mapError(broken));
        // The input is written once, as soon as the child runs, through the handle's sink: a child that stops reading
        // (EPIPE) fails `exit`, as with spawnSync, and reading stdout first cannot stall it.
        const feed = options.input === undefined ? Effect.void : Stream.run(Stream.make(new TextEncoder().encode(options.input)), h.stdin).pipe(Effect.mapError(broken));
        const fed = yield* Effect.forkScoped(feed);
        const exitCode = h.exitCode.pipe(Effect.map(Number), Effect.mapError(broken));
        return {
          stdout: h.stdout.pipe(Stream.mapError(broken)),
          stderr: h.stderr.pipe(Stream.mapError(broken)),
          exit: Effect.all([Fiber.join(fed), exitCode], { concurrency: "unbounded" }).pipe(Effect.map(([, status]) => status)),
        };
      });
    };
    return ProcService.of({
      spawnScoped: spawnScopedNode,
      run: (cmd, args, options = {}) => {
        const what = described(cmd, args);
        const run = Effect.scoped(
          Effect.gen(function* () {
            const h = yield* options.group === "on-interrupt" ? spawnScopedNode(cmd, args, options) : spawnIn(cmd, args, options);
            const max = options.maxBuffer ?? DEFAULT_MAX_BUFFER;
            const [stdout, stderr, status] = yield* Effect.all([collect(h.stdout, max, what), collect(h.stderr, max, what), h.exit], { concurrency: "unbounded" });
            return { status, stdout, stderr };
          }),
        );
        // Interrupting the run closes its scope, which kills the child, as spawnSync's timeout does.
        const timedOut = () => Effect.fail(new ProcBroken({ command: what, message: `timed out after ${String(options.timeout)} ms`, stderr: "", code: "ETIMEDOUT" }));
        return options.timeout === undefined ? run : Effect.timeoutOrElse(run, { duration: options.timeout, orElse: timedOut });
      },
      stream: (cmd, args, options = {}) =>
        Stream.unwrap(
          spawnIn(cmd, args, options).pipe(
            Effect.map((h) =>
              Stream.merge(
                h.stdout.pipe(Stream.map((bytes): ProcChunk => ({ _tag: "Stdout", bytes }))),
                h.stderr.pipe(Stream.map((bytes): ProcChunk => ({ _tag: "Stderr", bytes }))),
              ).pipe(Stream.concat(Stream.fromEffect(h.exit.pipe(Effect.map((status): ProcChunk => ({ _tag: "Exit", status })))))),
            ),
          ),
        ),
    });
  }),
);

export const ProcSyncLive = Layer.succeed(ProcService, makeProcSync());
