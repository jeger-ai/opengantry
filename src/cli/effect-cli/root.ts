// MSN-0475 (#400 S5.1): the root `gantry` command on `effect/cli`, with the groups ported so far (S5.1: doctor and
// planner, the pattern; S5.2: hook, ci, perimeter, mission; S5.3: verify, adapt, contract, legislate, interrogate; S5.4: runtime, context-request, init, upgrade, migrate;
// S5.5: arch, policy, ledger, deps, npm, mcp, admission, cage-guard, read-guard; S5.6: cage). The router (../router.ts) sends only
// these here; commander keeps the root help and unknown commands until S5.7. The global flags are in run.ts, plus our
// --audience.
import { Argument, Command } from "effect/cli";
import { CLI_NAME } from "#core/constants.js";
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
import { cageCommand } from "./cage.js";
import { runBin } from "./run.js";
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
  Command.withSubcommands([doctor, planner, hookCommand, ciCommand, perimeterCommand, missionCommand, verifyCommand, adaptCommand, contractCommand, legislateCommand, interrogateCommand, runtimeCommand, contextRequestCommand, initCommand, upgradeCommand, migrateCommand, archCommand, policyCommand, ledgerCommand, depsCommand, npmCommand, mcpCommand, admissionCommand, cageCommand, cageGuardCommand, readGuardCommand]),
  Command.withGlobalFlags([Audience]),
);

/** The `effect/cli` side of the router: process.argv with commander's value forms rewritten (argv.ts). */
export function runEffectCli(): void {
  runBin(gantryCommand, normalizeArgv);
}
