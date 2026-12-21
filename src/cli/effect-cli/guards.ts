// MSN-0479 (#400 S5.5): the guards other programs call, on effect/cli: the hidden `cage-guard pre-push` (the cage
// session's git hook) and `read-guard` (the agent hook, ADR-0056). gantry-cage runs both on commander until S5.6.
import { Command, Flag } from "effect/cli";
import { handle, optionalString } from "./command.js";

const commands = () => import("../commands/cage.js");

const prePush = Command.make(
  "pre-push",
  { root: Flag.String("root").pipe(Flag.withDescription("Cage root (git work tree)")), plan: optionalString("plan", "Session plan written by gantry cage") },
  (o) => handle(false, async () => (await commands()).runCageGuardPrePush(o)),
).pipe(Command.withDescription("Refuse a push whose outgoing commits change protected paths"));

export const cageGuardCommand = Command.make("cage-guard").pipe(
  Command.withDescription("Internal: checks run by the cage session git hooks"),
  Command.withSubcommands([prePush]),
  Command.unlisted,
);

export const readGuardCommand = Command.make("read-guard", {}, () => handle(false, async () => (await commands()).runReadGuardCommand())).pipe(
  Command.withDescription("Agent hook (Claude Code PreToolUse, Cursor beforeReadFile/beforeShellExecution): refuse tool calls that would read secret files"),
);
