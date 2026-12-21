import type { Command } from "commander";

/**
 * legislate, interrogate, verify, adapt and perimeter run on effect/cli (MSN-0476, MSN-0477; router.ts); these
 * description-only stubs keep them in the root --help until S5.7.
 */
export function registerWorkflowCommands(program: Command): void {
  program.command("legislate").description("Scaffold YAML mission under .gitagent/missions/ using explicit MSN (Planner still commits)");
  program.command("interrogate").description("Deterministic gap analysis before legislation (one question at a time)");
  program.command("verify").description("Git-proof (Planner + MSN) + deterministic gate + hard-stop trace mapping vs EXECUTOR_LOG.md");
  program.command("adapt").description("Turn another framework's plan into a verify.yaml and the cage scope for its step (deterministic, no model)");
  program.command("perimeter").description("Governance perimeter: protected-file guard");
}
