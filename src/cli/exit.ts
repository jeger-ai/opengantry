// MSN-0475 (#400 S5.1, I5, I8): how an `effect/cli` program ends. A usage error exits 2 (I8: argv usage errors exit 2,
// not commander's 1); a refusal is reported as `[GXT_X] message` and `Fix:` and exits with its own code (I5); any other
// failure is reported and exits 1; an interrupt exits as the runtime's default teardown says (130, or the annotated code).
// A program that succeeds leaves the exit code its command set (`process.exitCode`): runMain exits only for non-zero.
import { Cause, Exit, Runtime } from "effect";
import { CliError } from "effect/cli";
import { EXIT_CODE } from "#core/exit-codes.js";
import { isGantryUserError } from "#core/user-error.js";
import { reportUserFacingError } from "./output/errors.js";

/** The exit code of a failed program; reports the failure unless effect/cli already presented it (a usage error). */
export function failureExitCode(cause: Cause.Cause<unknown>): number {
  const error = Cause.squash(cause);
  if (CliError.isCliError(error)) return EXIT_CODE.USAGE;
  reportUserFacingError(error, EXIT_CODE.FAILURE);
  return isGantryUserError(error) ? error.exitCode : EXIT_CODE.FAILURE;
}

/** The teardown for runMain: success keeps the command's exit code; failures map through {@link failureExitCode}. */
export const cliTeardown: Runtime.Teardown = (exit, onExit) => {
  if (Exit.isSuccess(exit) || Cause.hasInterruptsOnly(exit.cause)) return Runtime.defaultTeardown(exit, onExit);
  onExit(failureExitCode(exit.cause));
};
