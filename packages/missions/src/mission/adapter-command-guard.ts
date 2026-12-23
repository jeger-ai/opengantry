/**
 * YAML-law check (ADR-0041): typed adapters parse one tool's stdout.
 * Compound `gate_command` (`&&` / `||` / `;`) is rejected before spawn.
 * Routing is never inferred from the command string.
 */
import { CLI_NAME } from "#core/constants.js";
import { Effect } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type RefusalOf } from "#core/refusal.js";
import { hintTypedAdapterCompoundCommand } from "../fix-hints.js";
import { isTypedGateAdapterId, type GateAdapterId } from "#core/gate-adapter.js";

/**
 * True when command contains an unquoted `&&`, `||`, `;`, or line break.
 * A lone `|` is not a combinator (stdout pipes remain valid). Backslash-escaped
 * characters (including `\`-newline continuations) and trailing whitespace are ignored.
 */
export function hasUnquotedShellCombinator(rawCommand: string): boolean {
  const command = rawCommand.trimEnd();
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    const next = command[i + 1];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (c === "\\" && next !== undefined) {
        i += 1;
        continue;
      }
      if (c === '"') quote = null;
      continue;
    }
    if (c === "\\" && next !== undefined) {
      i += 1;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    if (c === "\n" || c === "\r") return true;
    if (c === "&" && next === "&") return true;
    if (c === "|" && next === "|") return true;
    if (c === ";") return true;
  }
  return false;
}

export function typedAdapterCommandError(
  adapter: GateAdapterId | undefined,
  command: string,
): string | null {
  if (!isTypedGateAdapterId(adapter) || !hasUnquotedShellCombinator(command)) return null;
  return (
    `${CLI_NAME}: GATE_ADAPTER_COMPOUND_COMMAND — gate_adapter ${adapter} requires a single command ` +
    `(no unquoted &&, ||, ;, or line break). Wrap sequences in a script or use gate_adapter: generic.`
  );
}

/** A typed adapter with a compound command refuses GXT_GATE_ADAPTER_MISCONFIG (exit 1, as before; MSN-0458). */
export function assertTypedAdapterSingleCommand(
  adapter: GateAdapterId | undefined,
  command: string,
): Effect.Effect<void, RefusalOf<typeof GXT_ERROR.GATE_ADAPTER_MISCONFIG>> {
  const message = typedAdapterCommandError(adapter, command);
  if (message === null) return Effect.void;
  return Effect.fail(refusal(GXT_ERROR.GATE_ADAPTER_MISCONFIG, message, { hint: hintTypedAdapterCompoundCommand() }));
}
