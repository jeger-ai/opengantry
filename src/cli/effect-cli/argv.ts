// MSN-0477 (#400 S5.3, owner decision): commander's value forms that callers write, rewritten to effect/cli's before
// parsing, per command. An optional value (`--sign keyless`, `--contract gate.json`) becomes `--sign=keyless` when the
// next word is not a flag; a variadic option (`--path a b c`) becomes one flag per value, up to the next flag, as
// commander read it. Docs, templates and our tools keep their syntax.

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
  const forms = command === undefined ? undefined : FORMS.get(command);
  if (!forms) return [...args];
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
