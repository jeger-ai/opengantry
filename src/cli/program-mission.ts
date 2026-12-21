import type { Command } from "commander";

export function registerMissionCommands(program: Command): void {
  // mission runs on effect/cli (MSN-0476, router.ts); description-only stubs for the root --help until S5.7.
  const mission = program.command("mission").description("Mission validation, pin and change discovery");
  mission.command("validate").description("Validate mission file (markdown or YAML) + schema");
  mission.command("pin").description("Pin the active mission for verify, runtime env and the IDE hooks (no argument = show the pin)");
  mission.command("unpin").description("Clear the active mission pin");
  mission.command("changed").description("List MSN-purity-filtered mission files changed vs a base ref");

  // runtime and context-request run on effect/cli (MSN-0478, router.ts); description-only stubs until S5.7.
  const runtime = program.command("runtime").description("Executor Runtime Contract bootstrap (`.gitagent/planner/RUNTIME.md`)");
  runtime.command("env").description("Print exportable env for executors (skill TMVC roots, EXECUTOR_LOG path)");
  runtime.command("exec").description("Run executor command with mission env + telemetry capture");
  program.command("context-request").description("Append a PENDING Context Request to EXECUTOR_LOG.md (RULES §4 TMVC expansion)");

  // contract runs on effect/cli (MSN-0477, router.ts); description-only stubs for the root --help until S5.7.
  const contract = program.command("contract").description("Mission contract (Planner-sealed cage) tools");
  contract.command("check").description("Resolve the effective cage for a mission and scan import sites against it (read-only)");
  contract.command("propose").description("Deterministically propose a mission contract from intent + repo (mission YAML is not written)");
  contract.command("show").description("Print the sealed contract block for a mission");
}
