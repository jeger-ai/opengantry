import type { Command } from "commander";

/** cage, cage-guard and read-guard run on effect/cli (MSN-0479, MSN-0480); these entries keep commander's help until S5.7. */
export function registerCageCommands(program: Command): void {
  const cage = program.command("cage").description("Zero-config: run a command and restore changes to protected files while it runs and at exit");
  cage.command("check").description("Check commits in base..head for protected-path changes, with the cage rules committed at base (pre-push, CI)");
  cage.command("watch").description("Watch protected files on disk; you accept or reject every change in this terminal");
  cage.command("suggest").description("Propose .cage.yaml protect entries for review (setup step; refused inside a cage session)");
  cage.command("policy").description("Print the agent's sandbox and permission settings built from the cage's rules, for review");
  program.command("cage-guard", { hidden: true }).description("Internal: checks run by the cage session git hooks").command("pre-push").description("Refuse a push whose outgoing commits change protected paths");
  program.command("read-guard").description("Agent hook (Claude Code PreToolUse, Cursor beforeReadFile/beforeShellExecution): refuse tool calls that would read secret files");
}
