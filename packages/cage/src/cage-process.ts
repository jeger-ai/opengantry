import { Effect, type Scope } from "effect";
import fs from "node:fs";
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
interface CageChild {
  pid: number | null;
  done: Effect.Effect<CageProcessResult>;
  /** SIGTERM the command and every descendant, wait `graceMs`, then SIGKILL whatever is left. */
  terminate(graceMs: number): Effect.Effect<void>;
  /** Succeeds once any termination started by a halt or a trapped signal has finished (immediately when none). */
  settled: Effect.Effect<void>;
  /** The signal the cage wrapper trapped and answered with `terminate`, or null. */
  trappedSignal: NodeJS.Signals | null;
}

interface CageSpawnOptions {
  /** Grace between SIGTERM and SIGKILL when a trapped signal terminates the tree. */
  graceMs: number;
  /**
   * Ctrl-C semantics: when the cage runs on a terminal, SIGINT already reaches the command through the
   * shared foreground group (interactive agents use it to interrupt, not to quit), so the cage keeps
   * supervising instead of killing the tree. Off a terminal a SIGINT can only be aimed at the wrapper
   * itself and is treated like SIGTERM. Defaults to `process.stdin.isTTY`.
   */
  interactive?: boolean;
  /** Called in the moment the cage's own signal traps are on. */
  onTrapped?: () => void;
}

/** Shell convention: a child killed by signal N exits 128 + N. */
export function signalExitCode(signal: NodeJS.Signals): number {
  const n = os.constants.signals[signal];
  return typeof n === "number" ? 128 + n : 1;
}

/** Signals the wrapper traps: it must outlive the command to restore, so none of them may kill the cage. */
export const TRAPPED_SIGNALS: readonly NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];

/** What the cage knows of a process. `start` with its number names one process for good; a number alone is used again. */
interface CageProcess {
  pid: number;
  ppid: number;
  start: string;
}

/** One process from `/proc/<pid>/stat`; the name in brackets may itself hold spaces and brackets. Null when it is gone. */
function procStat(pid: number, boot: string): CageProcess | null {
  try {
    const stat = fs.readFileSync(`/proc/${String(pid)}/stat`, "latin1");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    return { pid, ppid: Number(fields[1]), start: `proc:${boot}:${fields[19]!}` };
  } catch {
    return null;
  }
}

/** Every process from `/proc`: a slim container has no `ps`. Null where there is no `/proc` (macOS always has `ps`). */
function procListing(): CageProcess[] | null {
  try {
    const boot = fs.readFileSync("/proc/sys/kernel/random/boot_id", "latin1").trim();
    return fs.readdirSync("/proc").filter((name) => /^\d+$/.test(name)).flatMap((name) => procStat(Number(name), boot) ?? []);
  } catch {
    return null;
  }
}

/**
 * Every process, from one `ps` listing or else from `/proc`; null when neither works (and on Windows). `like` is a start
 * time recorded earlier: the two sources write it differently, so it is only compared with the one it came from.
 */
export function listProcesses(like?: string): Effect.Effect<CageProcess[] | null, never, ProcService> {
  if (process.platform === "win32") return Effect.succeed(null);
  if (like?.startsWith("proc:")) return Effect.sync(procListing);
  return Effect.flatMap(Effect.service(ProcService), (proc) =>
    proc.run("ps", ["-A", "-o", "pid=,ppid=,lstart="]).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a ps that cannot run lists nothing, as a failed spawnSync did
      Effect.catch(() => Effect.succeed(null)),
      Effect.map((r) => {
        if (r?.status !== 0) return like === undefined ? procListing() : null;
        return Buffer.from(r.stdout).toString("utf8").split("\n").flatMap((line) => {
          const m = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
          return m ? [{ pid: Number(m[1]), ppid: Number(m[2]), start: m[3]! }] : [];
        });
      }),
    ),
  );
}

/**
 * The descendants of `pid`, parents first. Enumerated rather than killed as a process group: the command keeps the
 * terminal's foreground group so interactive agents are not stopped by SIGTTIN (ADR-0048 decision 7).
 */
export function descendantsOf(all: readonly CageProcess[], pid: number): CageProcess[] {
  const out: CageProcess[] = [];
  for (let from = [pid]; from.length > 0; ) {
    const next = all.filter((p) => from.includes(p.ppid) && !out.includes(p));
    out.push(...next);
    from = next.map((p) => p.pid);
  }
  return out;
}

export const listDescendantPids = (pid: number): Effect.Effect<number[], never, ProcService> =>
  Effect.map(listProcesses(), (all) => descendantsOf(all ?? [], pid).map((p) => p.pid));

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
      Effect.sync(() => (TRAPPED_SIGNALS.forEach((sig) => process.on(sig, trap)), opts.onTrapped?.())),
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
