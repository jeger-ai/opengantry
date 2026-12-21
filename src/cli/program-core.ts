import type { Command } from "commander";
import { runInit } from "./commands/init.js";
import { runUpgrade, type UpgradeOptions } from "./commands/upgrade.js";

export function registerCoreCommands(program: Command): void {
  // doctor and planner run on effect/cli (MSN-0475, router.ts); these stubs keep them in the root --help until S5.7.
  program.command("doctor").description("Active GXT readiness check (warnings do not fail exit)");
  program
    .command("init")
    .description("Bootstrap OpenGantry substrate assets into current git repository")
    .option("--force", "Overwrite managed assets on conflict without prompting")
    .option("--yes", "Use default profile without interactive wizard")
    .option("--dry-run", "Print planned writes without applying")
    .option("--ides <csv>", "Comma-separated IDE keys (cursor, claude-code, …)")
    .option("--docs-path <path>", "Repo-relative integrations doc path")
    .option("--skills <preset>", "Skills preset: minimal | specimen")
    .option("--hooks", "Install git hooks")
    .option("--no-hooks", "Skip git hooks")
    .option("--ci", "Install CI workflow")
    .option("--no-ci", "Skip CI workflow")
    .option("--arch-source <kind>", "Architecture source: unset | file | directory | external")
    .option("--arch-location <path>", "Architecture file path, folder, or external URL")
    .option("--tutorial", "After init, run guided first mission graph (Planner stamp + verify walkthrough)")
    .action(runInit);

  const upgrade = program.command("upgrade").description("Plan or apply substrate upgrades from the installed gantry package (Tier-3)");
  upgrade
    .command("plan")
    .description("Preview upgrade file changes; with --stage, write the staging dir and draft the upgrade mission")
    .option("--json", "Emit stable structured JSON (schema_version 1)")
    .option("--msn <id>", "Mission id for the upgrade mission (default: next MSN in 9000-9099 band)")
    .option("--stage", `Stage managed files under .gitagent/.upgrade-tmp/ and write the upgrade mission YAML`)
    .action((options: UpgradeOptions & { stage?: boolean }) => runUpgrade({ ...options, dryRun: options.stage !== true }));
  upgrade
    .command("apply")
    .description("Apply a Teacher-signed upgrade mission after hash verification")
    .option("--json", "Emit structured JSON")
    .option("--mission <path>", "Signed upgrade mission YAML (required unless pinned)")
    .action((options: UpgradeOptions) => runUpgrade({ ...options, apply: true }));

  const planner = program.command("planner").description("Repo-local Planner identity (git-proof allowlist)");
  planner.command("show").description("Show resolved Planner emails and source for this repository");
  planner.command("set").description(`Write ${".gitagent/foreman/PLANNER.allowlist.local"} (gitignored, per-repo)`);
}
