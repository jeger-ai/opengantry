import type { Command } from "commander";

export function registerCoreCommands(program: Command): void {
  // doctor and planner run on effect/cli (MSN-0475, router.ts); these stubs keep them in the root --help until S5.7.
  program.command("doctor").description("Active GXT readiness check (warnings do not fail exit)");
  // init and upgrade run on effect/cli (MSN-0478, router.ts); description-only stubs for the root --help until S5.7.
  program.command("init").description("Bootstrap OpenGantry substrate assets into current git repository");
  const upgrade = program.command("upgrade").description("Plan or apply substrate upgrades from the installed gantry package (Tier-3)");
  upgrade.command("plan").description("Preview upgrade file changes; with --stage, write the staging dir and draft the upgrade mission");
  upgrade.command("apply").description("Apply a Teacher-signed upgrade mission after hash verification");

  const planner = program.command("planner").description("Repo-local Planner identity (git-proof allowlist)");
  planner.command("show").description("Show resolved Planner emails and source for this repository");
  planner.command("set").description(`Write ${".gitagent/foreman/PLANNER.allowlist.local"} (gitignored, per-repo)`);
}
