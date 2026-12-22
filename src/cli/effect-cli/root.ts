// MSN-0475 (#400 S5.1): the root `gantry` command on `effect/cli`, with the groups ported so far (S5.1: doctor and
// planner, the pattern; S5.2: hook, ci, perimeter, mission; S5.3: verify, adapt, contract, legislate, interrogate; S5.4: runtime, context-request, init, upgrade, migrate;
// S5.5: arch, policy, ledger, deps, npm, mcp, admission, cage-guard, read-guard). The router (../router.ts) sends only
// these here; commander runs the cage subtree (S5.6) and the root help until S5.7.
// Kept global flags (ADR-0064): --help and --version, plus our --audience. --wizard, --completions and --log-level are
// not built in. --version prints the bare semver (I1). A usage error is presented on stderr only, so stdout stays
// clean for --json readers, and exits 2 (exit.ts).
import { Console, Effect, Layer } from "effect";
import { Argument, CliConfig, CliOutput, Command, GlobalFlag } from "effect/cli";
import { CliPlatformLive, runMain } from "#git/cli-platform.js";
import { CLI_NAME } from "#core/constants.js";
import { CLI_VERSION } from "../version.gen.js";
import { cliTeardown } from "../exit.js";
import { currentReporter } from "../output/reporter.js";
import { Audience, handle, json } from "./command.js";
import { ciCommand, perimeterCommand } from "./ci.js";
import { hookCommand } from "./hook.js";
import { missionCommand } from "./mission.js";
import { adaptCommand, contractCommand, interrogateCommand, legislateCommand } from "./legislate.js";
import { verifyCommand } from "./verify.js";
import { normalizeArgv } from "./argv.js";
import { contextRequestCommand, runtimeCommand } from "./runtime.js";
import { initCommand, migrateCommand, upgradeCommand } from "./init.js";
import { archCommand } from "./arch.js";
import { depsCommand, ledgerCommand, mcpCommand, npmCommand, policyCommand } from "./org.js";
import { admissionCommand } from "./admission.js";
import { cageGuardCommand, readGuardCommand } from "./guards.js";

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
  Command.withSubcommands([doctor, planner, hookCommand, ciCommand, perimeterCommand, missionCommand, verifyCommand, adaptCommand, contractCommand, legislateCommand, interrogateCommand, runtimeCommand, contextRequestCommand, initCommand, upgradeCommand, migrateCommand, archCommand, policyCommand, ledgerCommand, depsCommand, npmCommand, mcpCommand, admissionCommand, cageGuardCommand, readGuardCommand]),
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
  // commander's value forms rewritten first (argv.ts), then parsed as effect/cli's.
  const args = normalizeArgv(process.argv.slice(2));
  runMain(Command.runWith(gantryCommand, { version: CLI_VERSION })(args).pipe(Effect.provide(CliLive)), { disableErrorReporting: true, teardown: cliTeardown });
}
