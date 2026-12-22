// MSN-0477 (#400 S5.3): `gantry legislate`, `interrogate`, `contract check|propose|show` and `adapt` on effect/cli, with
// commander's flags, descriptions and handlers. The intent words are a variadic positional; stdin fills an empty one.
// Commander's `--path a b c` reaches here as repeated flags (argv.ts).
import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { GATE_ADAPTER_IDS } from "#core/gate-adapter.js";
import { PLAN_ADAPTERS } from "#verify/plan-adapters.js";
import { bool, handle, json, optionalString, run } from "./command.js";

const words = (name: string, description: string) => Argument.String(name).pipe(Argument.withDescription(description), Argument.variadic());
const many = (name: string, description: string) => Flag.String(name).pipe(Flag.withDescription(description), Flag.atLeast(0));
/** commander's options object: unset flags are left out (undefined), as commander leaves them. */
const defined = <T extends Record<string, unknown>>(o: T): Partial<T> => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined && v !== false)) as Partial<T>;

const legislate = Command.make(
  "legislate",
  {
    intent: words("intent", "One-line Planner intent summary"),
    msn: Flag.String("msn").pipe(Flag.withDescription("Explicit mission id (must match MSN-0007)")),
    skillKey: optionalString("skill-key", "Override the manifest-derived skill_key when triage escalates"),
    allowDuplicate: bool("allow-duplicate", "Allow duplicate msn_id only for intentional branch migrations"),
    out: optionalString("out", "Output path (.gitagent/missions/…); defaults to MSN.slug.yaml"),
    gateCommand: optionalString("gate-command", "Deterministic gate command (quote the full shell string if it contains spaces)"),
    gateSuccessSubstring: optionalString("gate-success-substring", "Optional substring required in combined gate stdout/stderr"),
    gateAdapter: Flag.Literals("gate-adapter", GATE_ADAPTER_IDS).pipe(
      Flag.withDescription("Explicit gate output parser: generic (default) | eslint (gate must emit --format json) | tsc"),
      Flag.optional,
      Flag.map((v) => (v._tag === "Some" ? v.value : undefined)),
    ),
    path: many("path", "Declared paths for gap analysis (repeatable)"),
    interrogationFile: optionalString("interrogation-file", "JSON file with interrogation answers (token-less path)"),
    fromIntent: bool("from-intent", "Propose a mission contract from intent + repo, then prompt for approval"),
    yes: bool("yes", "Approve the proposed contract without a TTY prompt (required for non-TTY --from-intent)"),
    contractFile: optionalString("contract-file", "YAML file with a contract: block (skips propose prompt)"),
  },
  ({ intent, ...o }) =>
    handle(false, async () => {
      const { runLegislateCli } = await import("../flows/cli-options.js");
      await runLegislateCli([...intent], { ...defined(o), msn: o.msn, path: o.path.length > 0 ? [...o.path] : undefined });
    }),
).pipe(Command.withDescription("Scaffold YAML mission under .gitagent/missions/ using explicit MSN (Planner still commits)"));

const interrogate = Command.make(
  "interrogate",
  {
    intent: words("intent", "Planner intent summary"),
    msn: optionalString("msn", "Mission id (advisory label)"),
    skillKey: optionalString("skill-key", "Manifest skill_key"),
    gateCommand: optionalString("gate-command", "Proposed gate command"),
    gateSuccessSubstring: optionalString("gate-success-substring", "Proposed gate success substring"),
    path: many("path", "Declared paths for boundary analysis"),
    answers: optionalString("answers", "JSON file with accumulated interrogation answers"),
    json: json("Structured JSON output"),
  },
  ({ intent, path, answers, ...o }) =>
    run(o.json, async () => {
      const [{ intentText }, { runInterrogateCommand }] = await Promise.all([import("../flows/cli-options.js"), import("../commands/interrogate.js")]);
      const text = await intentText([...intent], "interrogate");
      return text ? runInterrogateCommand({ ...defined(o), intent: text, paths: [...path], answersFile: answers }) : Effect.void;
    }),
).pipe(Command.withDescription("Deterministic gap analysis before legislation (one question at a time)"));

const contracts = () => import("../commands/contract.js");
const missionFlag = optionalString("mission", "Mission path; defaults to pinned mission");

const contractCheck = Command.make(
  "check",
  { mission: missionFlag, file: many("file", "Restrict the import scan to these repo-relative files"), json: json("Emit result as JSON on stdout") },
  (o) => handle(o.json, async () => (await contracts()).runContractCheck({ mission: o.mission, json: o.json, files: o.file.length > 0 ? [...o.file] : undefined })),
).pipe(Command.withDescription("Resolve the effective cage for a mission and scan import sites against it (read-only)"));

const contractPropose = Command.make(
  "propose",
  { intent: words("intent", "Planner intent summary"), skillKey: optionalString("skill-key", "Manifest skill_key"), path: many("path", "Declared paths for TMVC hints"), json: json("Emit result as JSON on stdout") },
  (o) =>
    handle(o.json, async () =>
      (await contracts()).runContractPropose({ intent: o.intent.join(" ").trim(), skillKey: o.skillKey, paths: o.path.length > 0 ? [...o.path] : undefined, json: o.json }),
    ),
).pipe(Command.withDescription("Deterministically propose a mission contract from intent + repo (mission YAML is not written)"));

const contractShow = Command.make("show", { mission: missionFlag, json: json("Emit result as JSON on stdout") }, (o) => handle(o.json, async () => (await contracts()).runContractShow(o))).pipe(
  Command.withDescription("Print the sealed contract block for a mission"),
);

export const contractCommand = Command.make("contract").pipe(
  Command.withDescription("Mission contract (Planner-sealed cage) tools"),
  Command.withSubcommands([contractCheck, contractPropose, contractShow]),
);

export const adaptCommand = Command.make(
  "adapt",
  {
    plan: Argument.String("plan").pipe(Argument.withDescription("The plan file")),
    from: Flag.String("from").pipe(Flag.withDescription(`Plan format: ${PLAN_ADAPTERS.map((a) => a.id).join(", ")}`)),
    step: optionalString("step", "Only this step's files (default: every step)"),
    allowNew: many("allow-new", "Folder the step may add files under, e.g. when it splits a file (repeatable)"),
    check: many("check", "Command the change must pass, added to checks (repeatable)"),
    out: optionalString("out", "Write verify.yaml here instead of stdout"),
    json: json("Print the scope, the verify.yaml text and the cage flags as JSON"),
  },
  ({ plan, ...o }) => run(o.json, async () => (await import("../commands/adapt.js")).runAdaptCommand(plan, { ...o, allowNew: [...o.allowNew], check: [...o.check] })),
).pipe(Command.withDescription("Turn another framework's plan into a verify.yaml and the cage scope for its step (deterministic, no model)"));

export { legislate as legislateCommand, interrogate as interrogateCommand };
