// MSN-0477 (#400 S5.3, owner decision): commander's value forms that callers write, rewritten to effect/cli's before
// parsing, per command. An optional value (`--sign keyless`, `--contract gate.json`) becomes `--sign=keyless` when the
// next word is not a flag; a variadic option (`--path a b c`) becomes one flag per value, up to the next flag, as
// commander read it. Docs, templates and our tools keep their syntax.

import { EXIT_CODE } from "#core/exit-codes.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal } from "#core/refusal.js";

interface ArgvForms {
  readonly optionalValue: ReadonlySet<string>;
  readonly variadic: ReadonlySet<string>;
}

const FORMS: ReadonlyMap<string, ArgvForms> = new Map([
  ["verify", { optionalValue: new Set(["--contract", "--sign"]), variadic: new Set<string>() }],
  ["legislate", { optionalValue: new Set<string>(), variadic: new Set(["--path"]) }],
  ["interrogate", { optionalValue: new Set<string>(), variadic: new Set(["--path"]) }],
  ["contract", { optionalValue: new Set<string>(), variadic: new Set(["--path", "--file"]) }],
  ["context-request", { optionalValue: new Set<string>(), variadic: new Set(["--path", "--proposed"]) }],
]);

const isFlag = (word: string | undefined): boolean => word === undefined || word.startsWith("-");

/** `args` (after the script) in effect/cli's forms; the command is the first word after the global --audience. */
export function normalizeArgv(args: readonly string[]): string[] {
  const command = args.find((a, i) => !a.startsWith("-") && args[i - 1] !== "--audience");
  if (command === "cage") {
    const at = args.indexOf("cage") + 1;
    return [...args.slice(0, at), ...cageWords(args.slice(at), "gantry cage", CAGE_SUBCOMMANDS)];
  }
  const forms = command === undefined ? undefined : FORMS.get(command);
  return forms ? rewrite(args, forms) : [...args];
}

/** The gantry-verify bin's argv: `--sign keyless`. */
export const verifyBinArgv = (args: readonly string[]): string[] => rewrite(args, FORMS.get("verify")!);

/** The gantry-cage bin's argv: every word is the cage's own. */
export const cageBinArgv = (args: readonly string[]): string[] => cageWords(args, "gantry-cage", new Set(["cage-guard", "read-guard"]));

function rewrite(args: readonly string[], forms: ArgvForms): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i]!;
    if (a === "--") {
      out.push(...args.slice(i));
      break;
    }
    if (forms.optionalValue.has(a) && !isFlag(args[i + 1])) {
      out.push(`${a}=${args[i + 1]!}`);
      i += 1;
    } else if (forms.variadic.has(a)) {
      if (isFlag(args[i + 1])) out.push(a);
      while (!isFlag(args[i + 1])) {
        out.push(a, args[i + 1]!);
        i += 1;
      }
    } else out.push(a);
  }
  return out;
}

const CAGE_SUBCOMMANDS: ReadonlySet<string> = new Set(["check", "watch", "suggest", "policy"]);
/** The session options that take a value, and the ones that also go before a subcommand and carry over to it. */
const CAGE_VALUE_FLAGS: ReadonlySet<string> = new Set(["--watch-interval-ms", "--max-file-bytes", "--contest-limit", "--allow-override", "--allow-only", "--allow-new", "--audience"]);
const CAGE_INHERITED: ReadonlySet<string> = new Set(["--json", "--lock-deps", "--allow-only", "--allow-new"]);

/**
 * The words after `gantry cage` (MSN-0480, owner decisions). Before `--` stand only options or a subcommand: another
 * word there is a command given without `--`, refused so that none of its flags is read as the cage's. `--json`,
 * `--lock-deps`, `--allow-only` and `--allow-new` before a subcommand move behind it; effect/cli refuses any other option there.
 */
function cageWords(words: readonly string[], prog: string, subcommands: ReadonlySet<string>): string[] {
  const inherited: string[] = [];
  const own: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === "--") break;
    if (!word.startsWith("-")) {
      if (subcommands.has(word)) return [...own, word, ...inherited, ...words.slice(i + 1)];
      throw refusal(GXT_ERROR.INVALID_ARGUMENT, `${prog}: put the command after --: ${prog} ${[...words.slice(0, i), "--", ...words.slice(i)].join(" ")}`, { exitCode: EXIT_CODE.USAGE });
    }
    const [name] = word.split("=", 1) as [string];
    const to = CAGE_INHERITED.has(name) ? inherited : own;
    to.push(word);
    if (CAGE_VALUE_FLAGS.has(word) && words[i + 1] !== undefined && words[i + 1] !== "--") to.push(words[(i += 1)]!);
  }
  return [...words];
}
