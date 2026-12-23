// MSN-0478 (#400 S5.4, owner decision): the interactive prompts of `init`, the init tutorial and `verify --fix` run on
// effect/cli's Prompt over the node terminal, in place of @clack/prompts. The call shapes the flows used stay
// (confirm, select, multiselect, text; intro, note, outro, cancel), so the flows change their import only. A prompt
// the user quits (Ctrl-C, Escape) answers CANCEL, as clack's cancel symbol did.
import { Effect } from "effect";
import { Prompt } from "effect/cli";
import { CliPromptLive } from "#git/cli-platform.js";

export const CANCEL: unique symbol = Symbol("gantry.prompt.cancel");
export type Cancel = typeof CANCEL;

export const isCancel = (value: unknown): value is Cancel => value === CANCEL;

/** A prompt as the flows yield it (MSN-0486): it runs over its own terminal layer and never fails. */
export type Asked<A> = Effect.Effect<A | Cancel>;

const ask = <A>(prompt: Prompt.Prompt<A>): Asked<A> =>
  Prompt.run(prompt).pipe(
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a quit prompt is the user's cancel, answered as CANCEL
    Effect.catchTag("QuitError", () => Effect.succeed<A | Cancel>(CANCEL)),
    Effect.provide(CliPromptLive),
  );

export interface Choice<T> {
  readonly value: T;
  readonly label: string;
  readonly hint?: string;
}

export function confirm(o: { message: string; initialValue?: boolean }): Asked<boolean> {
  return ask(Prompt.Confirm({ message: o.message, initial: o.initialValue ?? true }));
}

export function select<T>(o: { message: string; options: readonly Choice<T>[]; initialValue?: T }): Asked<T> {
  return ask(Prompt.Select({ message: o.message, choices: o.options.map((c) => ({ title: c.label, value: c.value, selected: c.value === o.initialValue, ...(c.hint ? { description: c.hint } : {}) })) }));
}

export function multiselect<T>(o: { message: string; options: readonly Choice<T>[]; initialValues?: readonly T[]; required?: boolean }): Asked<T[]> {
  const chosen = new Set(o.initialValues ?? []);
  return ask(
    Prompt.MultiSelect({
      message: o.message,
      choices: o.options.map((c) => ({ title: c.label, value: c.value, selected: chosen.has(c.value), ...(c.hint ? { description: c.hint } : {}) })),
      ...(o.required ? { min: 1 } : {}),
    }),
  );
}

export function text(o: { message: string; initialValue?: string; placeholder?: string; validate?: (value: string) => string | undefined }): Asked<string> {
  const validate = o.validate;
  return ask(
    Prompt.String({
      message: o.message,
      ...(o.initialValue !== undefined ? { default: o.initialValue } : {}),
      ...(validate ? { validate: (v: string) => { const problem = validate(v); return problem === undefined ? Effect.succeed(v) : Effect.fail(problem); } } : {}),
    }),
  );
}

const out = (line: string): void => void process.stdout.write(`${line}\n`);

export const intro = (title: string): void => out(`┌  ${title}`);
export const outro = (message: string): void => out(`└  ${message}`);
export const cancel = (message: string): void => out(`■  ${message}`);
export function note(body: string, title?: string): void {
  if (title) out(`◇  ${title}`);
  for (const line of body.split("\n")) out(`│  ${line}`);
}

/** clack's log lines: one marked line each, on stdout (warn and error on stderr, as clack's). */
export const log = {
  info: (message: string): void => out(`●  ${message}`),
  step: (message: string): void => out(`◇  ${message}`),
  success: (message: string): void => out(`◆  ${message}`),
  message: (message: string): void => out(`│  ${message}`),
  warn: (message: string): void => void process.stderr.write(`▲  ${message}\n`),
  warning: (message: string): void => void process.stderr.write(`▲  ${message}\n`),
  error: (message: string): void => void process.stderr.write(`■  ${message}\n`),
};
