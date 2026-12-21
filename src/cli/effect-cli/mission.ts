// MSN-0476 (#400 S5.2, I6): `gantry mission validate|pin|unpin|changed`. `mission changed --json` keeps its payload.
import { Command, Flag } from "effect/cli";
import { handle, json, optionalArg, optionalString } from "./command.js";

const validate = Command.make("validate", { file: Flag.String("file").pipe(Flag.withDescription("Path to mission .md or .yaml")) }, (o) =>
  handle(false, async () => (await import("../commands/mission.js")).runMissionValidate(o.file)),
).pipe(Command.withDescription("Validate mission file (markdown or YAML) + schema"));

const pin = Command.make("pin", { file: optionalArg("file", "Mission file (.md or .yaml)") }, (o) => handle(false, async () => (await import("../commands/pin.js")).runPin({ mission: o.file }))).pipe(
  Command.withDescription("Pin the active mission for verify, runtime env and the IDE hooks (no argument = show the pin)"),
);

const unpin = Command.make("unpin", {}, () => handle(false, async () => (await import("../commands/pin.js")).runUnpin())).pipe(Command.withDescription("Clear the active mission pin"));

const changed = Command.make(
  "changed",
  {
    baseRef: optionalString("base-ref", "Base ref (default: origin/main, main, or HEAD~1)"),
    headRef: optionalString("head-ref", "Head ref (default: HEAD)"),
    json: json("Emit JSON payload"),
  },
  (o) => handle(o.json, async () => (await import("../commands/mission.js")).runMissionChanged(o)),
).pipe(Command.withDescription("List MSN-purity-filtered mission files changed vs a base ref"));

export const missionCommand = Command.make("mission").pipe(
  Command.withDescription("Mission validation, pin and change discovery"),
  Command.withSubcommands([validate, pin, unpin, changed]),
);
