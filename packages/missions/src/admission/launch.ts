/**
 * `gantry admission launch -- <harness…>` (issue #356, MSN-0394): one broker for one harness run. It starts the broker
 * (the same `startBroker` as `gantry admission serve`, on its Unix socket outside the work tree, the git dir and the
 * state dir), runs the harness with `GANTRY_BROKER_SOCKET` naming that socket, and stops the broker once the harness has
 * exited. The harness's exit status is the launcher's (128+n for a harness killed by signal n).
 *
 * Signals. The harness runs in the launcher's process group, so a terminal's Ctrl-C already reaches it: the launcher
 * swallows SIGINT (passing it on would deliver it twice, and Claude Code exits on a second Ctrl-C) and keeps running
 * until the harness exits. SIGTERM and SIGHUP, which are usually sent to the launcher alone, are passed on. A signal
 * that arrives while the broker is still starting stops it before any harness runs; the launcher then exits 128+n.
 * A launcher killed with SIGKILL cannot clean up: remove `broker.lock`, `broker.json` and the socket by hand.
 *
 * The harness's MCP server reads the variable and relays (`relay.ts`). Sandboxed shell commands see the variable too,
 * but with srt's Unix-socket filter they cannot create a socket to connect with (owner decision 2026-11-17: every Unix
 * socket stays blocked in the sandbox).
 *
 * Inherited fds (MSN-0396). The harness inherits no fd above 2: it is started through `/bin/bash --posix` that closes
 * every fd listed in `/proc/self/fd` above 2 and then execs it, argv, environment and stdio unchanged (`close-fds.ts`).
 * Node marks fds close-on-exec only up to the first closed fd above 15, so without this an fd the launcher inherited
 * past such a gap would reach the harness and, through it, srt's sandbox (PR #379 review). The broker runs inside this
 * process, so no other child needs it. The trampoline execs, so the harness keeps its pid and the signal rules above.
 *
 * MSN-0439 (#400 S2.7): the harness runs through ProcService.spawnScoped (in this process's group, stdio inherited) under
 * a Scope that closes before the broker stops: a launch interrupted while the harness runs sends it SIGTERM, then SIGKILL.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Effect } from "effect";
import { fdClosingSpawn } from "#core/close-fds.js";
import { type FsService, type GitService, type ProcHandle, ProcService } from "#git/services.js";
import { BrokerSetupError, startBroker, type RunningBroker, type ServeOptions } from "./serve.js";

const HANDLED: NodeJS.Signals[] = ["SIGINT", "SIGTERM", "SIGHUP"];
const FORWARDED = new Set<NodeJS.Signals>(["SIGTERM", "SIGHUP"]);

/** The shell convention for a process ended by `signal`: 128 + its number on this platform. */
function signalExitCode(signal: NodeJS.Signals): number {
  return 128 + (os.constants.signals[signal] ?? 0);
}

interface LaunchResult {
  exitCode: number;
  socket: string;
  brokerId: string;
  /** Set when a signal arrived during broker startup: no harness ran. */
  interrupted?: NodeJS.Signals;
}

const executable = (file: string): boolean => {
  try {
    fs.accessSync(file, fs.constants.X_OK);
    return fs.statSync(file).isFile();
  } catch {
    return false;
  }
};

/**
 * Refuse a harness that cannot start before the trampoline runs, with the error a direct spawn would give: execvp's
 * search, a name with a slash relative to `cwd`, a bare name on the child's PATH.
 */
function assertStartable(file: string, cwd: string, env: NodeJS.ProcessEnv): Effect.Effect<void, BrokerSetupError> {
  const found = file.includes("/") ? executable(path.resolve(cwd, file)) : (env.PATH ?? "").split(path.delimiter).some((d) => d !== "" && executable(path.join(path.resolve(cwd, d), file)));
  return found ? Effect.void : Effect.fail(new BrokerSetupError("config", `the harness command ${file} could not start: not found or not executable`));
}

/** Start the broker, run `command` under it, stop the broker; the harness's exit status. */
export function launchWithBroker(opts: ServeOptions & { command: string[]; onReady?: (running: RunningBroker) => void }): Effect.Effect<LaunchResult, Error, FsService | GitService | ProcService> {
  const [file, ...args] = opts.command;
  if (file === undefined || file === "") return Effect.fail(new BrokerSetupError("config", "name the harness command after --, e.g. gantry admission launch … -- claude"));
  let child: ProcHandle | null = null;
  let early: NodeJS.Signals | null = null;
  const onSignal = (sig: NodeJS.Signals): void => {
    if (child === null) early ??= sig;
    else if (FORWARDED.has(sig)) Effect.runFork(child.signal(sig));
  };
  const underBroker = Effect.gen(function* () {
    const running = yield* startBroker(opts);
    const { plan, broker } = running;
    const started = { socket: plan.socket, brokerId: broker.brokerId };
    if (early !== null) return { exitCode: signalExitCode(early), ...started, interrupted: early };
    opts.onReady?.(running);
    const env = { ...(opts.env ?? process.env), GANTRY_BROKER_SOCKET: plan.socket };
    yield* assertStartable(file, plan.root, env);
    const trampoline = fdClosingSpawn([file, ...args], [], "gantry-admission-launch");
    const harness = Effect.gen(function* () {
      const proc = yield* (yield* ProcService)
        .spawnScoped(trampoline.command, trampoline.args, { cwd: plan.root, env, group: false, stdio: ["inherit", "inherit", "inherit"] })
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a harness that cannot start is the config refusal, as before
        .pipe(Effect.mapError((err) => new BrokerSetupError("config", `the harness command ${file} could not start: ${trampoline.command}, which closes inherited fds before it, failed: ${err.message}`)));
      child = proc;
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a harness killed by a signal exits 128+n, as before
      return yield* proc.exit.pipe(Effect.catchTag("ProcBroken", (e) => Effect.succeed(e.signal ? signalExitCode(e.signal) : 1)));
    });
    return { exitCode: yield* Effect.scoped(harness), ...started };
  });
  return Effect.acquireUseRelease(
    // Installed before the broker starts and removed only after it is stopped: no signal kills the launcher holding the lock.
    Effect.sync(() => HANDLED.forEach((sig) => process.on(sig, onSignal))),
    () =>
      Effect.scoped(underBroker).pipe(
        // A startup that failed after a signal: what started is already released (the broker's scope is closed).
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the signal is the result; without one the failure stands
        Effect.catchCause((cause) => (early !== null && child === null ? Effect.succeed({ exitCode: signalExitCode(early), socket: "", brokerId: "", interrupted: early }) : Effect.failCause(cause))),
      ),
    () => Effect.sync(() => HANDLED.forEach((sig) => process.off(sig, onSignal))),
  );
}
