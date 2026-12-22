// MSN-0475 (#400 S5.1, A5.2): the temporary router between the two parsers, and the only module that loads both. The
// commands ported to `effect/cli` and a bare --version go there; everything else, including no arguments, an unknown
// command and the root --help, stays on commander until S5.7 deletes it and this file. Each side is loaded only when
// it runs, so a hook run never loads effect/cli and --version loads neither the commander program nor the commands.
import { LAW_FILES } from "#core/law-file.js";

/**
 * The commands `effect/cli` runs (effect-cli/root.ts): a group with its subcommands, or null for a leaf command; a
 * nested group has its own row (`arch cred`). An
 * unknown or missing subcommand stays on commander (MSN-0476, owner decision), so the argv-error goldens keep
 * commander's text until S5.7 re-goldens them.
 */
export const EFFECT_CLI_ROUTES: ReadonlyMap<string, ReadonlySet<string> | null> = new Map<string, ReadonlySet<string> | null>([
  ["doctor", null],
  ["planner", new Set(["show", "set"])],
  ["hook", new Set(["pre-commit", "pre-push", "post-checkout", "install", "uninstall", "status"])],
  ["ci", new Set(["msn-range", "verify-missions", "trusted-automation", "upgrade-tmp"])],
  ["perimeter", null],
  ["mission", new Set(["validate", "pin", "unpin", "changed"])],
  ["verify", null],
  ["adapt", null],
  ["contract", new Set(["check", "propose", "show"])],
  ["legislate", null],
  ["interrogate", null],
  ["runtime", new Set(["env", "exec"])],
  ["context-request", null],
  ["init", null],
  ["upgrade", new Set(["plan", "apply"])],
  ["migrate", new Set(Object.keys(LAW_FILES))],
  ["arch", new Set(["pointer", "fetch", "check"])],
  ["arch cred", new Set(["status", "set", "unset"])],
  ["policy", new Set(["pull", "status", "diff"])],
  ["ledger", new Set(["append", "verify", "list", "export", "push", "fetch"])],
  ["deps", new Set(["fetch", "check"])],
  ["npm", new Set(["ci"])],
  ["mcp", new Set(["serve"])],
  ["admission", new Set(["capabilities", "probe", "serve", "launch", "stop", "reconcile"])],
  ["cage", null],
  ["cage-guard", new Set(["pre-push"])],
  ["read-guard", null],
]);

/** The command groups `effect/cli` runs. */
export const EFFECT_CLI_GROUPS: ReadonlySet<string> = new Set([...EFFECT_CLI_ROUTES.keys()].map((k) => k.split(" ")[0]!));

/** Which parser runs `args` (process.argv after the script): the first word after the global --audience decides, and for a group the word after it. */
export function cliRoute(args: readonly string[]): "effect" | "commander" {
  let version = false;
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--audience") i += 1;
    else if (a.startsWith("--audience=")) continue;
    else if (a === "--version") version = true;
    else if (a.startsWith("-")) return "commander";
    else {
      const subs = EFFECT_CLI_ROUTES.get(a);
      if (subs === undefined) return "commander";
      const sub = args[i + 1] ?? "";
      return subs === null || subs.has(sub) || EFFECT_CLI_ROUTES.get(`${a} ${sub}`)?.has(args[i + 2] ?? "") ? "effect" : "commander";
    }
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
