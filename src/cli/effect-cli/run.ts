// MSN-0480 (#400 S5.6): how every bin runs its effect/cli command (moved out of root.ts, so the slim bins do not load
// the gantry commands). Kept global flags (ADR-0064): --help and --version; --wizard, --completions and --log-level are
// not built in. --version prints the bare semver (I1). A usage error is presented on stderr only, so stdout stays
// clean for --json readers, and exits 2 (exit.ts).
import { Console, Effect, Layer } from "effect";
import { CliConfig, CliOutput, Command, GlobalFlag } from "effect/cli";
import { CliPlatformLive, runMain } from "#git/cli-platform.js";
import { CLI_VERSION } from "../version.gen.js";
import { cliTeardown } from "../exit.js";

/** Help on stdout; a usage error on stderr only; the version as the bare semver (I1). */
const presenter: CliOutput.Presenter = {
  present: (event) =>
    Effect.gen(function* () {
      if (event._tag === "Version") return yield* Console.log(event.version);
      const formatter = yield* CliOutput.Formatter;
      if (event._tag === "Help") return yield* Console.log(formatter.formatHelpDoc({ ...event.helpDoc, usage: event.helpDoc.usage.replace("[flags] <command...>", "[flags] -- <command...>") })); // I4
      yield* Console.error(formatter.formatErrors(event.errors));
      yield* Console.error(`Run ${[...event.commandPath].join(" ")} --help for usage.`);
    }),
};

const CliLive = Layer.mergeAll(CliPlatformLive, CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }), CliOutput.layerPresenter(presenter));

/** On stderr, so that a `--json` reader sees no difference; it stops nothing (MSN-0547, issue #554). */
const WINDOWS = "gantry: native Windows is not supported and not tested; use WSL2, which is Linux. The cage cannot stop every process there.\n";

/** Run `command` on `argv` after the script, rewritten by `normalize` (argv.ts; a refusal it throws is reported), under runMain with the exit mapper. */
export function runBin<Name extends string, Input, ContextInput, E>(command: Command.Command<Name, Input, ContextInput, E, never>, normalize: (args: readonly string[]) => string[]): void {
  if (process.platform === "win32") process.stderr.write(WINDOWS);
  const program = Effect.suspend(() => Command.runWith(command, { version: CLI_VERSION })(normalize(process.argv.slice(2))));
  runMain(program.pipe(Effect.provide(CliLive)), { disableErrorReporting: true, teardown: cliTeardown });
}
