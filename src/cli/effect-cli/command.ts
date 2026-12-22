// MSN-0476 (#400 S5.2): what every effect/cli command shares: the global --audience setting, the command boundary a
// handler runs in, and the flag shapes commander had (optional strings, --json).
import { Effect, Option } from "effect";
import { Argument, Command, Flag, GlobalFlag } from "effect/cli";
import { runCommandEffect, withCommandReporter } from "../output/command-boundary.js";

/** `--audience <role>` anywhere on the line, for the whole run (GANTRY_AUDIENCE when absent). */
export const Audience = GlobalFlag.Setting("audience")({
  flag: Flag.String("audience").pipe(Flag.optional, Flag.withDescription("Tailor stdout/stderr: executor|planner|verifier|platform (also GANTRY_AUDIENCE env)")),
});

/** A slim bin has no --audience flag: its command runs with GANTRY_AUDIENCE or the default. */
export const withoutAudience = <Name extends string, Input, ContextInput, E, R>(command: Command.Command<Name, Input, ContextInput, E, R>) => Command.provideSync(command, Audience, Option.none());

export type Handler = Effect.Effect<void, never, GlobalFlag.Setting.Identifier<"audience">>;

/**
 * A command body in the run's reporter and the command boundary. The module is loaded only when the command runs.
 * `output` is --json, or --json and --format where the command has one (the reporter's structured mode, MSN-0477).
 */
export function handle(output: boolean | { readonly json: boolean; readonly format?: string | undefined }, body: () => Promise<unknown>): Handler {
  const { json, format } = typeof output === "boolean" ? { json: output, format: undefined } : output;
  return Effect.flatMap(Audience, (audience) =>
    withCommandReporter({ audience: audience._tag === "Some" ? audience.value : undefined, json, format }, runCommandEffect({ json }, Effect.asVoid(Effect.promise(body)))),
  );
}

export const json = (description: string) => Flag.Boolean("json").pipe(Flag.withDescription(description), Flag.withDefault(false));
export const bool = (name: string, description: string) => Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(false));
/** An optional `--name <value>`, undefined when absent (commander's optional option). */
export const optionalString = (name: string, description: string) =>
  Flag.String(name).pipe(Flag.withDescription(description), Flag.optional, Flag.map((o) => (o._tag === "Some" ? o.value : undefined)));
/** An optional positional, undefined when absent (commander's `[arg]`). */
export const optionalArg = (name: string, description: string) =>
  Argument.String(name).pipe(Argument.withDescription(description), Argument.optional, Argument.map((o) => (o._tag === "Some" ? o.value : undefined)));
