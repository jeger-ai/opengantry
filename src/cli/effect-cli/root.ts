// MSN-0475 (#400 S5.1): the root `gantry` command on `effect/cli`, with the groups ported so far (doctor and planner, the
// pattern for the rest). The router (../router.ts) sends only these here; commander runs the others until S5.7.
// Kept global flags (ADR-0064): --help and --version, plus our --audience. --wizard, --completions and --log-level are
// not built in. --version prints the bare semver (I1). A usage error is presented on stderr only, so stdout stays
// clean for --json readers, and exits 2 (exit.ts).
import { Console, Effect, Layer } from "effect";
import { Argument, CliConfig, CliOutput, Command, Flag, GlobalFlag } from "effect/cli";
import { CliPlatformLive, runMain } from "#git/cli-platform.js";
import { CLI_NAME } from "#core/constants.js";
import { CLI_VERSION } from "../version.gen.js";
import { cliTeardown } from "../exit.js";
import { runCommandEffect, withCommandReporter } from "../output/command-boundary.js";
import { currentReporter } from "../output/reporter.js";

/** `--audience <role>` anywhere on the line, for the whole run (GANTRY_AUDIENCE when absent). */
const Audience = GlobalFlag.Setting("audience")({
  flag: Flag.String("audience").pipe(Flag.optional, Flag.withDescription("Tailor stdout/stderr: executor|planner|verifier|platform (also GANTRY_AUDIENCE env)")),
});

/** A command body in the run's reporter and the command boundary. The module is loaded only when the command runs. */
function handle(json: boolean, body: () => Promise<void>): Effect.Effect<void, never, GlobalFlag.Setting.Identifier<"audience">> {
  return Effect.flatMap(Audience, (audience) =>
    withCommandReporter({ audience: audience._tag === "Some" ? audience.value : undefined, json }, runCommandEffect({ json }, Effect.promise(body))),
  );
}

const json = (description: string) => Flag.Boolean("json").pipe(Flag.withDescription(description), Flag.withDefault(false));

const doctor = Command.make("doctor", { json: json("Emit structured report") }, (o) =>
  handle(o.json, async () => {
    const { runDoctor } = await import("../commands/doctor.js");
    runDoctor({ json: o.json, audience: currentReporter().audience });
  }),
).pipe(Command.withDescription("Active GXT readiness check (warnings do not fail exit)"));

const plannerShow = Command.make("show", { json: json("Emit structured JSON") }, (o) =>
  handle(o.json, async () => (await import("../commands/planner.js")).runPlannerShow({ json: o.json })),
).pipe(Command.withDescription("Show resolved Planner emails and source for this repository"));

const plannerSet = Command.make("set", { emails: Argument.String("emails").pipe(Argument.withDescription("One or more Planner emails (comma-separated ok)"), Argument.variadic({ min: 1 })) }, (o) =>
  handle(false, async () => (await import("../commands/planner.js")).runPlannerSet({ emails: [...o.emails] })),
).pipe(Command.withDescription("Write .gitagent/foreman/PLANNER.allowlist.local (gitignored, per-repo)"));

const planner = Command.make("planner").pipe(Command.withDescription("Repo-local Planner identity (git-proof allowlist)"), Command.withSubcommands([plannerShow, plannerSet]));

export const gantryCommand = Command.make(CLI_NAME).pipe(
  Command.withDescription("OpenGantry GXT CLI"),
  Command.withSubcommands([doctor, planner]),
  Command.withGlobalFlags([Audience]),
);

/** Help on stdout; a usage error on stderr only; the version as the bare semver (I1). */
const presenter: CliOutput.Presenter = {
  present: (event) =>
    Effect.gen(function* () {
      if (event._tag === "Version") return yield* Console.log(event.version);
      const formatter = yield* CliOutput.Formatter;
      if (event._tag === "Help") return yield* Console.log(formatter.formatHelpDoc(event.helpDoc));
      yield* Console.error(formatter.formatErrors(event.errors));
      yield* Console.error(`Run ${[...event.commandPath].join(" ")} --help for usage.`);
    }),
};

export const CliLive = Layer.mergeAll(CliPlatformLive, CliConfig.layer({ builtIns: [GlobalFlag.Help, GlobalFlag.Version] }), CliOutput.layerPresenter(presenter));

/** The `effect/cli` side of the router: process.argv through Stdio, under runMain with the exit mapper. */
export function runEffectCli(): void {
  runMain(Command.run(gantryCommand, { version: CLI_VERSION }).pipe(Effect.provide(CliLive)), { disableErrorReporting: true, teardown: cliTeardown });
}
