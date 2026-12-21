import type { Command } from "commander";

/** `gantry arch` runs on effect/cli (MSN-0479); these entries keep commander's help until S5.7. */
export function registerArchCommands(program: Command): void {
  const arch = program.command("arch").description("Architecture pointer and secure local credentials");
  arch.command("pointer").description("Print architecture pointer summary for agents");
  arch.command("fetch").description("Fetch kind=external architecture docs (convenience; doctor stays offline)");
  arch.command("check").description("Evaluate TARGET_ARCHITECTURE.yaml import/layer rules for TypeScript paths");
  const cred = arch.command("cred").description("Git-ignored credential slots for authenticated architecture sources");
  cred.command("status").description("List stored credential slots (never prints secrets)");
  cred.command("set").description("Store credentials from stdin (pipe secrets; never use argv)");
  cred.command("unset").description("Remove a stored credential slot");
}
