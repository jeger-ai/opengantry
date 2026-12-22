// MSN-0478 (#400 S5.4): `gantry init`, `upgrade plan|apply` and `migrate <law-file>` on effect/cli, with commander's
// flags and handlers. --hooks/--no-hooks and --ci/--no-ci stay unset unless given. The F20 init flags with no caller
// are dropped (owner decision): --docs-path, --arch-source and --arch-location; the wizard still asks for those values.
import path from "node:path";
import { Command, Flag } from "effect/cli";
import { LAW_FILES, type LawFileId } from "#core/law-file.js";
import { bool, handle, json, optionalString, run } from "./command.js";

/** `--name` / `--no-name`, undefined when neither is given (commander's paired options). */
const tri = (name: string, description: string) =>
  Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.optional, Flag.map((o) => (o._tag === "Some" ? o.value : undefined)));

export const initCommand = Command.make(
  "init",
  {
    force: bool("force", "Overwrite managed assets on conflict without prompting"),
    yes: bool("yes", "Use default profile without interactive wizard"),
    dryRun: bool("dry-run", "Print planned writes without applying"),
    ides: optionalString("ides", "Comma-separated IDE keys (cursor, claude-code, …)"),
    skills: optionalString("skills", "Skills preset: minimal | specimen"),
    hooks: tri("hooks", "Install git hooks (--no-hooks: skip them)"),
    ci: tri("ci", "Install CI workflow (--no-ci: skip it)"),
    tutorial: bool("tutorial", "After init, run guided first mission graph (Planner stamp + verify walkthrough)"),
  },
  (o) => handle(false, async () => (await import("../commands/init.js")).runInit(Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined)))),
).pipe(Command.withDescription("Bootstrap OpenGantry substrate assets into current git repository"));

const upgrade = () => import("../commands/upgrade.js");

const plan = Command.make(
  "plan",
  {
    json: json("Emit stable structured JSON (schema_version 1)"),
    msn: optionalString("msn", "Mission id for the upgrade mission (default: next MSN in 9000-9099 band)"),
    stage: bool("stage", "Stage managed files under .gitagent/.upgrade-tmp/ and write the upgrade mission YAML"),
  },
  (o) => handle(o.json, async () => (await upgrade()).runUpgrade({ json: o.json, msn: o.msn, dryRun: !o.stage })),
).pipe(Command.withDescription("Preview upgrade file changes; with --stage, write the staging dir and draft the upgrade mission"));

const apply = Command.make(
  "apply",
  { json: json("Emit structured JSON"), mission: optionalString("mission", "Signed upgrade mission YAML (required unless pinned)") },
  (o) => handle(o.json, async () => (await upgrade()).runUpgrade({ ...o, apply: true })),
).pipe(Command.withDescription("Apply a Teacher-signed upgrade mission after hash verification"));

export const upgradeCommand = Command.make("upgrade").pipe(
  Command.withDescription("Plan or apply substrate upgrades from the installed gantry package (Tier-3)"),
  Command.withSubcommands([plan, apply]),
);

const migrateVerb = (id: LawFileId) =>
  Command.make(id, { dryRun: bool("dry-run", "Report what would change; write nothing"), json: json("Machine-readable result on stdout") }, (o) =>
    run(o.json, async () => (await import("../commands/migrate.js")).runMigrate(id, o)),
  ).pipe(Command.withDescription(`${LAW_FILES[id].json} (3.x) becomes ${path.posix.basename(LAW_FILES[id].yaml)}; the JSON form is removed`));

const [first, ...rest] = (Object.keys(LAW_FILES) as LawFileId[]).map(migrateVerb);

export const migrateCommand = Command.make("migrate").pipe(
  Command.withDescription("Deterministic format migrations of the law files (humans write YAML)"),
  Command.withSubcommands([first!, ...rest]),
);
