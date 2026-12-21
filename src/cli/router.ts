// MSN-0475 (#400 S5.1, A5.2): the temporary router between the two parsers, and the only module that loads both. The
// groups ported to `effect/cli` and a bare --version go there; everything else, including no arguments, an unknown
// command and the root --help, stays on commander until S5.7 deletes it and this file. Each side is loaded only when
// it runs, so a hook run never loads effect/cli and --version loads neither the commander program nor the commands.

/** The command groups `effect/cli` runs (effect-cli/root.ts). */
export const EFFECT_CLI_GROUPS: ReadonlySet<string> = new Set(["doctor", "planner"]);

/** Which parser runs `args` (process.argv after the script): the first word after the global --audience decides. */
export function cliRoute(args: readonly string[]): "effect" | "commander" {
  let version = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--audience") i += 1;
    else if (a.startsWith("--audience=")) continue;
    else if (a === "--version") version = true;
    else if (a.startsWith("-")) return "commander";
    else return EFFECT_CLI_GROUPS.has(a) ? "effect" : "commander";
  }
  return version ? "effect" : "commander";
}

export async function runCli(argv: readonly string[] = process.argv): Promise<void> {
  if (cliRoute(argv.slice(2)) === "effect") {
    (await import("./effect-cli/root.js")).runEffectCli();
    return;
  }
  const { runCommander } = await import("./program.js");
  await runCommander(argv);
}
