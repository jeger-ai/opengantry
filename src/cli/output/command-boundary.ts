import { Cause, Effect } from "effect";
import { EXIT_CODE } from "#core/exit-codes.js";
import { CLI_NAME } from "#core/constants.js";
import { isRefusal } from "#core/refusal.js";
import { errorMessage } from "#core/user-error.js";
import { logError, logInfo, setExitCode, writeStdout } from "./cli-io.js";
import { getRepoRoot } from "#git/git.js";
import { type FsService, GitService, type ProcService } from "#git/services.js";
import { reportUserFacingError } from "./errors.js";
import { userFacingErrorToJson } from "#missions/error-payloads.js";
import { reporterFromArgv, resetReporter, setReporter, type ReporterArgv } from "./reporter.js";

/**
 * Command-boundary error helpers: commands resolve their repo root and report
 * boundary failures through one place instead of hand-rolled try/catch copies.
 */

export interface CliFailureEnvelope {
  status: "failed";
  error_code: string;
  message: string;
  fix_hints: string[];
  exit_code: number;
}

/** Sole serializer for stdout JSON from commands (success and failure). */
export function emitCliJson(payload: unknown): void {
  writeStdout(JSON.stringify(payload, null, 2));
}

export function cliFailureEnvelope(e: unknown): CliFailureEnvelope {
  const json = userFacingErrorToJson(e);
  return {
    status: "failed",
    error_code: json.error_code,
    message: json.message,
    fix_hints: json.hint ? [json.hint] : [],
    exit_code: json.exit_code,
  };
}

/** How a command runs its body: JSON on stdout or human lines; `exitCode` for an error that carries none. */
export interface CommandRunOptions {
  json?: boolean;
  exitCode?: number;
}

function exitCodeFor(thrown: unknown, fallback: number): number {
  const e = thrown;
  if (isRefusal(e)) return e.exitCode;
  return fallback;
}

function reportCommandFailure(opts: CommandRunOptions, e: unknown): void {
  const fallback = opts.exitCode ?? EXIT_CODE.FAILURE;
  if (opts.json) {
    emitCliJson(cliFailureEnvelope(e));
    setExitCode(exitCodeFor(e, fallback));
  } else {
    reportUserFacingError(e, fallback);
  }
}

export type CommandPresentation = {
  json: unknown;
  human?: string | readonly string[];
};

function presentCommand(opts: { json?: boolean }, view: CommandPresentation): void {
  if (opts.json) {
    emitCliJson(view.json);
    return;
  }
  const raw = view.human;
  const lines = raw === undefined ? [] : typeof raw === "string" ? [raw] : [...raw];
  for (const line of lines) {
    if (line.length > 0) logInfo(line);
  }
}

/** Run a sync command body with one JSON-aware error and success boundary. */
export function runUserCommand(opts: CommandRunOptions, fn: () => CommandPresentation | void): void {
  try {
    const view = fn();
    if (view !== undefined) presentCommand(opts, view);
  } catch (e) {
    reportCommandFailure(opts, e);
  }
}

/** Async variant of {@link runUserCommand}. */
export async function runUserCommandAsync(
  opts: CommandRunOptions,
  fn: () => Promise<CommandPresentation | void>,
): Promise<void> {
  try {
    const view = await fn();
    if (view !== undefined) presentCommand(opts, view);
  } catch (e) {
    reportCommandFailure(opts, e);
  }
}

/** The services a command runs over: PlatformLive in the bins (MSN-0485, effect-cli/command.ts), a test's layer in tests. */
export type CommandEnv = GitService | FsService | ProcService;
/** A command after its boundary: what failed is reported and the exit code set, so it never fails. */
export type CommandEffect = Effect.Effect<void, never, CommandEnv>;

/**
 * {@link runUserCommandAsync} for `effect/cli` handlers (MSN-0475): the body's result is presented, and a failure, a
 * refusal or a thrown error alike, is reported once as the `--json` failure envelope or the stderr lines (I5) and sets
 * the exit code. The handler then succeeds, so the exit mapper sees only what no command boundary caught.
 */
export function runCommandEffect<R>(opts: CommandRunOptions, body: Effect.Effect<CommandPresentation | void, unknown, R>): Effect.Effect<void, never, R> {
  return body.pipe(
    Effect.flatMap((view) => Effect.sync(() => (view === undefined ? undefined : presentCommand(opts, view)))),
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the refusal is reported here, as the envelope or stderr, with its exit code
    Effect.catchCause((cause) => (Cause.hasInterruptsOnly(cause) ? Effect.interrupt : Effect.sync(() => reportCommandFailure(opts, Cause.squash(cause))))),
  );
}

/**
 * The reporter of one `effect/cli` command run, --audience, then
 * GANTRY_AUDIENCE; --json for a structured mode. An invalid audience is reported and exits 2 without running the body.
 * The plain human reporter is back afterwards, also when the body fails or is interrupted.
 */
export function withCommandReporter<R>(argv: ReporterArgv, body: Effect.Effect<void, never, R>): Effect.Effect<void, never, R> {
  return Effect.suspend(() => {
    const built = reporterFromArgv(argv);
    if ("invalidAudience" in built) {
      logError(`invalid --audience "${built.invalidAudience}" (expected executor|planner|verifier|platform)`);
      setExitCode(EXIT_CODE.USAGE);
      return Effect.void;
    }
    return Effect.acquireUseRelease(
      Effect.sync(() => setReporter(built.reporter)),
      () => body,
      () => Effect.sync(resetReporter),
    );
  });
}

/** Report a command-boundary failure: log the message and set the exit code once. */
export function reportCommandError(e: unknown, exitCode: number = EXIT_CODE.USAGE): void {
  logError(errorMessage(e));
  setExitCode(exitCode);
}

/**
 * Resolve the git repo root at the command boundary.
 * On failure logs the message (stripping the CLI prefix `logError` re-adds) and exits 2.
 */
export function resolveRepoRootAtBoundary(cwd?: string): string | null {
  try {
    return getRepoRoot(cwd);
  } catch (e) {
    logError(e instanceof Error ? e.message.replace(`${CLI_NAME}: `, "") : String(e));
    setExitCode(EXIT_CODE.USAGE);
    return null;
  }
}

/** {@link resolveRepoRootAtBoundary} as an Effect (MSN-0485): the repo root, or null once the failure is logged and exit 2 set. */
export const repoRootAtBoundary = (cwd: string = process.cwd()): Effect.Effect<string | null, never, GitService> =>
  Effect.flatMap(Effect.service(GitService), (git) =>
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the failure is logged here and sets exit 2, as resolveRepoRootAtBoundary does
    Effect.catch(git.repoRoot(cwd), (e) =>
      Effect.sync(() => {
        logError(e.message.replace(`${CLI_NAME}: `, ""));
        setExitCode(EXIT_CODE.USAGE);
        return null;
      }),
    ),
  );

/** `body`'s value, or null once `report` has told its failure, a refusal or a defect alike (MSN-0486). An interrupt stays one. */
export const reportedBy = <A, E, R>(body: Effect.Effect<A, E, R>, report: (e: unknown) => void): Effect.Effect<A | null, never, R> =>
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the failure is told by `report`, which sets the exit code
  Effect.catchCause(body, (cause) =>
    Cause.hasInterruptsOnly(cause)
      ? Effect.interrupt
      : Effect.sync(() => {
          report(Cause.squash(cause));
          return null;
        }),
  );
