// MSN-0479 (#400 S5.5): `gantry arch pointer|fetch|check` and the nested `arch cred status|set|unset` on effect/cli,
// with commander's flags and handlers. Secrets come from stdin only.
import { Argument, Command, Flag } from "effect/cli";
import { EXIT_CODE } from "#core/exit-codes.js";
import { runBridgeSync } from "#core/run-bridge.js";
import { bridgePlatform } from "#git/bridge-platform.js";
import { parseArchitectureCredentialKind, type ArchitectureCredentialKind } from "#missions/arch/external/architecture-credential.js";
import { reportUserFacingError } from "../output/errors.js";
import { bool, handle, json, optionalString } from "./command.js";

const commands = () => import("../commands/arch.js");

const pointer = Command.make("pointer", {}, () => handle(false, async () => (await commands()).runArchPointer())).pipe(
  Command.withDescription("Print architecture pointer summary for agents"),
);

const fetch = Command.make("fetch", { json: json("Emit structured fetch result JSON") }, (o) => handle(o.json, async () => (await commands()).runArchFetch(o))).pipe(
  Command.withDescription("Fetch kind=external architecture docs (convenience; doctor stays offline)"),
);

const check = Command.make(
  "check",
  {
    files: Argument.String("files").pipe(Argument.withDescription("Repo-relative or absolute .ts paths"), Argument.variadic({ min: 0 })),
    json: json("Emit structured violation JSON"),
    ratchet: bool("ratchet", "Whole-tree run: write ARCH_BASELINE.json from the current counts (lower-only)"),
    allowRaise: bool("allow-raise", "With --ratchet: write even where a layer grew (Planner missions only)"),
  },
  (o) => handle(o.json, async () => (await commands()).runArchCheckCommand({ ...o, files: [...o.files] })),
).pipe(Command.withDescription("Evaluate TARGET_ARCHITECTURE.yaml import/layer rules for TypeScript paths"));

const slot = Flag.String("slot").pipe(Flag.withDescription("Credential slot"));

const credStatus = Command.make("status", { slot: optionalString("slot", "Credential slot (e.g. architecture/confluence)") }, (o) =>
  handle(false, async () => (await commands()).runArchCredStatus(o)),
).pipe(Command.withDescription("List stored credential slots (never prints secrets)"));

const credSet = Command.make("set", { slot, kind: Flag.String("kind").pipe(Flag.withDescription("bearer | api_key | basic | custom")) }, (o) =>
  handle(false, async () => {
    let kind: ArchitectureCredentialKind;
    try {
      kind = runBridgeSync(parseArchitectureCredentialKind(o.kind), bridgePlatform());
    } catch (e) {
      reportUserFacingError(e, EXIT_CODE.USAGE);
      return;
    }
    await (await commands()).runArchCredSet({ slot: o.slot, kind });
  }),
).pipe(Command.withDescription("Store credentials from stdin (pipe secrets; never use argv)"));

const credUnset = Command.make("unset", { slot }, (o) => handle(false, async () => (await commands()).runArchCredUnset(o))).pipe(
  Command.withDescription("Remove a stored credential slot"),
);

const cred = Command.make("cred").pipe(
  Command.withDescription("Git-ignored credential slots for authenticated architecture sources"),
  Command.withSubcommands([credStatus, credSet, credUnset]),
);

export const archCommand = Command.make("arch").pipe(
  Command.withDescription("Architecture pointer and secure local credentials"),
  Command.withSubcommands([pointer, fetch, check, cred]),
);
