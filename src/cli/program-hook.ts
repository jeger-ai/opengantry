import type { Command } from "commander";

/**
 * `gantry hook <name>` runs on effect/cli (MSN-0476, router.ts); these description-only stubs keep it in the root --help,
 * and an unknown subcommand gets commander's error, until S5.7.
 */
export function registerHookCommands(program: Command): void {
  const hook = program.command("hook").description("Git hook entry points; the tracked .githooks/* scripts call these");
  hook.command("pre-commit").description("TMVC guard on the staged index (blocks when strict is armed), then an advisory contract import scan");
  hook.command("pre-push").description("Reads git's ref lines on stdin; per pushed range: verify --pre-push on changed missions, perimeter advisory, manifest check");
  hook.command("post-checkout").description("Creates EXECUTOR_LOG.md from the template on the first checkout of a feature branch");
  hook.command("install").description("Arm the strict TMVC pre-commit guard via local git config");
  hook.command("uninstall").description("Clear local gantry.tmvcGuardStrict; leave core.hooksPath unchanged");
  hook.command("status").description("Show whether strict TMVC pre-commit is armed and which hooks path Git uses");
}
