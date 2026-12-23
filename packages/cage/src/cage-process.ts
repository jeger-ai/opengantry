import { Effect, type Scope } from "effect";
import os from "node:os";
import { ProcBroken, ProcService, type ProcHandle } from "#git/services.js";
import { CAGE_HOST_STATE_ENV } from "./cage-host-git.js";

export interface CageProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** Spawn failure (e.g. ENOENT); the command never ran. */
  spawnError: string | null;
}

/** A running caged command: its exit and a tree-wide terminate for halts and trapped signals, as Effects. */
export interface CageChild {
  pid: number | null;
  done: Effect.Effect<CageProcessResult>;
  /** SIGTERM the command and every descendant, wait `graceMs`, then SIGKILL whatever is left. */
  terminate(graceMs: number): Effect.Effect<void>;
  /** Succeeds once any termination started by a halt or a trapped signal has finished (immediately when none). */
  settled: Effect.Effect<void>;
  /** The signal the cage wrapper trapped and answered with `terminate`, or null. */
  trappedSignal: NodeJS.Signals | null;
}

export interface CageSpawnOptions {
  /** Grace between SIGTERM and SIGKILL when a trapped signal terminates the tree. */
  graceMs: number;
  /**
   * Ctrl-C semantics: when the cage runs on a terminal, SIGINT already reaches the command through the
   * shared foreground group (interactive agents use it to interrupt, not to quit), so the cage keeps
   * supervising instead of killing the tree. Off a terminal a SIGINT can only be aimed at the wrapper
   * itself and is treated like SIGTERM. Defaults to `process.stdin.isTTY`.
   */
  interactive?: boolean;
}

/** Shell convention: a child killed by signal N exits 128 + N. */
export function signalExitCode(signal: NodeJS.Signals): number {
  const n = os.constants.signals[signal];
  return typeof n === "number" ? 128 + n : 1;
}

/** Signals the wrapper traps: it must outlive the command to restore, so none of them may kill the cage. */
export const TRAPPED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/**
 * Descendants of `pid` via one `ps` listing (POSIX; empty on Windows or when `ps` fails). Enumerated
 * rather than killed as a process group: the command keeps the terminal's foreground group so
 * interactive agents are not stopped by SIGTTIN (ADR-0048 decision 7).
 */
export function listDescendantPids(pid: number): Effect.Effect<number[], never, ProcService> {
  if (process.platform === "win32") return Effect.succeed([]);
  return Effect.flatMap(Effect.service(ProcService), (proc) =>
    proc.run("ps", ["-A", "-o", "pid=,ppid="]).pipe(
      Effect.map((r) => (r.status === 0 ? descendantsIn(Buffer.from(r.stdout).toString("utf8"), pid) : [])),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a ps that cannot run lists nothing, as a failed spawnSync did
      Effect.catch(() => Effect.succeed([])),
    ),
  );
}

function descendantsIn(listing: string, pid: number): number[] {
  const children = new Map<number, number[]>();
  for (const line of listing.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const parent = Number(m[2]);
    children.set(parent, [...(children.get(parent) ?? []), Number(m[1])]);
  }
  const out: number[] = [];
  const queue = [pid];
  while (queue.length > 0) {
    for (const c of children.get(queue.shift()!) ?? []) {
      out.push(c);
      queue.push(c);
    }
  }
  return out;
}

function signalPids(pids: Iterable<number>, sig: NodeJS.Signals): void {
  for (const pid of pids) {
    try {
      process.kill(pid, sig);
    } catch {
      // already gone
    }
  }
}

const isProcBroken = (u: ProcHandle | ProcBroken): u is ProcBroken => u instanceof ProcBroken;

/** Descendants first so a parent cannot respawn what was just signalled; the command itself last. */
function treeOf(pid: number | null): Effect.Effect<number[], never, ProcService> {
  return pid ? Effect.map(listDescendantPids(pid), (d) => [...d, pid]) : Effect.succeed([]);
}

/**
 * Start the caged command with inherited stdio so interactive agents keep their TTY. The command is not
 * spawned as its own process group (see {@link listDescendantPids}); closing the scope ends it if it still runs.
 *
 * The cage must outlive the child to diff and revert, so SIGINT, SIGTERM and SIGHUP are trapped here and
 * never end the wrapper. SIGTERM, SIGHUP and a non-interactive SIGINT terminate the whole enumerated tree
 * (SIGTERM, grace, SIGKILL); the normal exit path then restores the snapshot and removes the journal.
 * An interactive SIGINT (terminal Ctrl-C) is left to the command, which already received it.
 */
export function startCaged(
  argv: readonly string[],
  cwd: string,
  extraEnv: NodeJS.ProcessEnv = {},
  opts: CageSpawnOptions = { graceMs: 2000 },
): Effect.Effect<CageChild, never, ProcService | Scope.Scope> {
  return Effect.gen(function* () {
    const [command, ...args] = argv;
    const env = { ...process.env, ...extraEnv };
    delete env[CAGE_HOST_STATE_ENV];
    const interactive = opts.interactive ?? process.stdin.isTTY === true;
    const proc = yield* Effect.service(ProcService);
    const context = yield* Effect.context<ProcService>();
    // Trapped before the command starts, so a signal in between is not lost: it is handled once the command runs.
    let early: NodeJS.Signals | null = null;
    let onSignal = (sig: NodeJS.Signals): void => void (early ??= sig);
    const trap = (sig: NodeJS.Signals): void => onSignal(sig);
    yield* Effect.acquireRelease(
      Effect.sync(() => TRAPPED_SIGNALS.forEach((sig) => process.on(sig, trap))),
      () => Effect.sync(() => TRAPPED_SIGNALS.forEach((sig) => process.off(sig, trap))),
    );
    const spawned = yield* proc.spawnScoped(command!, args, { cwd, env, stdio: ["inherit", "inherit", "inherit"], group: false }).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a command that cannot start is the spawnError result, as before
      Effect.catch((e: ProcBroken) => Effect.succeed(e)),
    );
    if (isProcBroken(spawned)) {
      const failed: CageProcessResult = { code: null, signal: null, spawnError: spawned.message };
      return { pid: null, done: Effect.succeed(failed), terminate: () => Effect.void, settled: Effect.void, trappedSignal: null };
    }
    const pid = spawned.pid;
    let exited = false;
    let pending: Promise<void> = Promise.resolve();

    const terminateTree = (graceMs: number): Effect.Effect<void, never, ProcService> =>
      Effect.gen(function* () {
        if (exited) return;
        // The first listing is kept: once the command dies, its orphans are reparented and would be missed.
        const first = yield* treeOf(pid);
        signalPids(first, "SIGTERM");
        yield* Effect.sleep(graceMs);
        // Even when the command itself is gone by now, descendants that ignored SIGTERM may not be.
        if (process.platform === "win32" && !exited) {
          // eslint-disable-next-line no-restricted-syntax -- refusal-ok: taskkill is best effort, as the unchecked spawnSync was
          yield* Effect.ignore(proc.run("taskkill", ["/pid", String(pid), "/T", "/F"]));
          return;
        }
        signalPids(new Set([...(yield* treeOf(pid)), ...first]), "SIGKILL");
      });
    // Terminations run one after another, as the promise chain did; a trapped signal starts one from a listener.
    const chain = (graceMs: number): Promise<void> => {
      pending = pending.then(() => Effect.runPromiseWith(context)(terminateTree(graceMs)));
      return pending;
    };

    const exit: Effect.Effect<CageProcessResult> = spawned.exit.pipe(
      Effect.map((code): CageProcessResult => ({ code, signal: null, spawnError: null })),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a command killed by a signal is the signal result, as the exit event gave it
      Effect.catch((e: ProcBroken) => Effect.succeed<CageProcessResult>({ code: null, signal: e.signal ?? null, spawnError: null })),
      // The traps stay until the scope closes: a second signal during the grace period must not skip the restore.
      Effect.tap(() => Effect.sync(() => void (exited = true))),
    );
    const finished = Effect.runPromise(exit);
    const result: CageChild = {
      pid,
      done: Effect.promise(() => finished),
      trappedSignal: null,
      terminate: (graceMs) => Effect.promise(() => chain(graceMs)),
      settled: Effect.promise(() => pending),
    };
    onSignal = (sig) => {
      if (sig === "SIGINT" && interactive) return;
      result.trappedSignal ??= sig;
      void chain(opts.graceMs);
    };
    if (early) onSignal(early);
    // Closing the scope while the command runs (an interrupt) ends the whole enumerated tree, not just the command
    // (MSN-0468, A4.2); after a normal exit this does nothing.
    yield* Effect.addFinalizer(() => Effect.promise(() => chain(opts.graceMs)));
    return result;
  });
}
