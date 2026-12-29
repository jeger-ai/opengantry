// MSN-0480 (#400 S5.6): `gantry cage -- <command>` with check, watch, suggest and policy, and the gantry-cage bin, on
// effect/cli. The command to run comes after `--`, verbatim (I4); argv.ts refuses one given without it (owner
// decision). A session and a watch end on their own signal handlers (exit 143), so they run ownSignals first.
import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { ownSignals } from "#git/cli-platform.js";
import { bool, json, optionalString, run } from "./command.js";
import { cageGuardCommand, readGuardCommand } from "./guards.js";

const commands = () => import("../commands/cage.js");

const LOCK_DEPS_HELP = "Freeze dependencies: lockfiles and dependency manifests (package.json, pyproject.toml, go.mod, ...) become revert-rule paths for this run";
const ALLOW_ONLY_HELP = "Scope: protect every file git would track outside <glob> (repeatable; a glob matching a directory covers it; intersected with .cage.yaml allow_only)";
const ALLOW_NEW_HELP = "Scope: files that are not there yet may be added under <dir>; existing ones stay protected (repeatable; combines with --allow-only)";

const many = (name: string, description: string) => Flag.String(name).pipe(Flag.withDescription(description), Flag.atLeast(0), Flag.map((v) => [...v]));
/** On unless `--no-<name>`. */
const on = (name: string, description: string) => Flag.Boolean(name).pipe(Flag.withDescription(description), Flag.withDefault(true));

const sessionInput = {
  json: json("Emit the digest-only cage report as JSON on stdout"),
  reportOnly: bool("report-only", "Detect and report protected changes without reverting them"),
  watch: on("watch", "Restore live while the command runs (--no-watch: check only once, after it exits)"),
  watchIntervalMs: optionalString("watch-interval-ms", "Live check interval while the command runs (default 1000)"),
  maxFileBytes: optionalString("max-file-bytes", "Per-file snapshot cap (default 5 MiB); a larger protected file stops cage before the command runs (exit 2)"),
  contestLimit: optionalString("contest-limit", "Live restores of one path before cage terminates the command (default 3, or .cage.yaml contest_limit; 0 never halts)"),
  allowOverride: many("allow-override", "Report instead of restore changes under <path> for this run (repeatable; never git hooks/config or .cage.yaml)"),
  lockDeps: bool("lock-deps", `${LOCK_DEPS_HELP} (or .cage.yaml dependencies: revert)`),
  allowOnly: many("allow-only", ALLOW_ONLY_HELP),
  allowNew: many("allow-new", ALLOW_NEW_HELP),
  command: Argument.String("command").pipe(Argument.withDescription("Command to run, after --"), Argument.variadic({ min: 1 })),
};

const CAGE_HELP =
  "Zero-config: run a command and restore changes to CI configs, test-runner config, .env secrets, git hooks/config, manifest forbidden zones and .cage.yaml protect entries while it runs and at exit (lockfiles reported, restored with --lock-deps); refuses git pushes of protected paths from inside the session";

/** The cage session under `name`: `gantry cage` and the gantry-cage bin are the same command. */
const session = <const Name extends string>(name: Name) =>
  Command.make(name, sessionInput, (o) => Effect.andThen(ownSignals, run(o.json, async () => (await commands()).runCageCommand({ ...o, command: [...o.command] })))).pipe(
    Command.withDescription(CAGE_HELP),
  );

const check = Command.make(
  "check",
  {
    base: Flag.String("base").pipe(Flag.withDescription("Base commit; its .cage.yaml and manifest forbidden_zones are the rules")),
    head: optionalString("head", "Head commit (default HEAD)"),
    lockDeps: bool("lock-deps", `${LOCK_DEPS_HELP} (adds to the base commit's rules)`),
    allowOnly: many("allow-only", `${ALLOW_ONLY_HELP} (narrows the base commit's scope)`),
    allowNew: many("allow-new", ALLOW_NEW_HELP),
    json: json("Emit the digest-only gantry.cage-check.v1 report on stdout"),
  },
  (o) => run(o.json, async () => (await commands()).runCageCheckCommand(o)),
).pipe(Command.withDescription("Check commits in base..head for protected-path changes, with the cage rules committed at base (pre-push, CI); exit 3 when there are any"));

const watch = Command.make(
  "watch",
  {
    decisionTimeout: optionalString("decision-timeout", "Seconds before an unanswered change is restored (default 20)"),
    watchIntervalMs: optionalString("watch-interval-ms", "Check interval (default 1000)"),
    maxFileBytes: optionalString("max-file-bytes", "Per-file snapshot cap (default 5 MiB); a larger protected file stops watch before it starts (exit 2)"),
    notify: on("notify", "Desktop notifications (--no-notify: none; the terminal bell and prompt still alert)"),
    lockDeps: bool("lock-deps", LOCK_DEPS_HELP),
    allowOnly: many("allow-only", ALLOW_ONLY_HELP),
    allowNew: many("allow-new", ALLOW_NEW_HELP),
    json: json("Emit the digest-only gantry.cage-watch.v1 report on stdout when the watch stops"),
  },
  (o) => Effect.andThen(ownSignals, run(o.json, async () => (await commands()).runCageWatchCommand(o))),
).pipe(Command.withDescription("Watch protected files on disk (gitignored .env and .git hooks included); you accept or reject every change in this terminal"));

const suggest = Command.make(
  "suggest",
  {
    write: bool("write", "Write .cage.yaml.suggested instead of printing (never writes .cage.yaml)"),
    force: bool("force", "Replace an existing .cage.yaml.suggested"),
    json: json("Emit suggestions as JSON on stdout"),
  },
  (o) => run(o.json, async () => (await commands()).runCageSuggestCommand(o)),
).pipe(Command.withDescription("Propose .cage.yaml protect entries for review (setup step; refused inside a cage session)"));

const policy = Command.make(
  "policy",
  {
    agent: optionalString("agent", "Agent whose settings to write: claude-code"),
    contract: optionalString("contract", "Also deny writes to this verify contract's forbidden_paths"),
    strictNetwork: bool("strict-network", "Add sandbox.network.strictAllowlist: deny hosts outside the allowlist instead of prompting (Claude Code reads it from user or managed settings only)"),
    out: optionalString("out", "Write the fragment to <file> instead of printing it"),
    force: bool("force", "Replace an existing --out file"),
    json: json("Emit { agent, written, settings } on stdout"),
  },
  (o) => run(o.json, async () => (await commands()).runCagePolicyCommand(o)),
).pipe(Command.withDescription("Print the agent's sandbox and permission settings built from the cage's rules, for review (setup step; refused inside a cage session)"));

export const cageCommand = session("cage").pipe(Command.withSubcommands([check, watch, suggest, policy]));

/** The gantry-cage bin: the session, and the two guards its hooks call. */
export const cageBinCommand = session("gantry-cage").pipe(Command.withSubcommands([cageGuardCommand, readGuardCommand]));
