// MSN-0478 (#400 S5.4): `gantry runtime env|exec` and `gantry context-request` on effect/cli. `runtime exec` takes the
// executor command from the words after `--`, verbatim (I4), and returns its exit code or 128+N on signal N. The F20
// exec flags with no caller are dropped (owner decision): --cwd, --executor-log and --append.
import { Argument, Command, Flag } from "effect/cli";
import { bool, handle, json, optionalString } from "./command.js";

const runtime = () => import("../commands/runtime.js");

const env = Command.make(
  "env",
  {
    mission: optionalString("mission", "Mission path (.md or .yaml); defaults to pinned mission"),
    json: json("Emit JSON payload instead of shell exports"),
    format: Flag.String("format").pipe(Flag.withDescription("`shell` (default POSIX exports) or `text` KEY=value lines"), Flag.withDefault("shell")),
    aider: bool("aider", "Write .gitagent/tmp/aider-tmvc-scope.md and patch an existing .aider.conf.yml read: list"),
  },
  (o) => handle(o.json, async () => (await runtime()).runRuntimeEnv({ ...o, format: o.format as "shell" | "text" })),
).pipe(Command.withDescription("Print exportable env for executors (skill TMVC roots, EXECUTOR_LOG path)"));

const exec = Command.make(
  "exec",
  {
    mission: Flag.String("mission").pipe(Flag.withDescription("Mission path (.md or .yaml)")),
    timeoutMs: optionalString("timeout-ms", "Kill executor after N milliseconds"),
    stream: Flag.Boolean("stream").pipe(Flag.withDescription("Mirror executor output to this terminal (--no-stream: do not)"), Flag.withDefault(true)),
    json: json("Emit final result as JSON"),
    workerCommand: Argument.String("workerCommand").pipe(Argument.withDescription("Executor command to execute after --"), Argument.variadic({ min: 1 })),
  },
  (o) => handle(o.json, async () => (await runtime()).runRuntimeExecCommand({ ...o, workerCommand: [...o.workerCommand] })),
).pipe(Command.withDescription("Run executor command with mission env + telemetry capture"));

export const runtimeCommand = Command.make("runtime").pipe(
  Command.withDescription("Executor Runtime Contract bootstrap (`.gitagent/planner/RUNTIME.md`)"),
  Command.withSubcommands([env, exec]),
);

const many = (name: string, description: string) => Flag.String(name).pipe(Flag.withDescription(description), Flag.atLeast(0));

export const contextRequestCommand = Command.make(
  "context-request",
  {
    reason: Flag.String("reason").pipe(Flag.withDescription("Why access outside TMVC is needed")),
    mission: optionalString("mission", "Mission path (.md or .yaml); defaults to pinned mission"),
    path: many("path", "Repo-relative path(s) requiring expansion"),
    proposed: many("proposed", "Proposed file(s) to touch after approval"),
    stageWorkerLog: bool("stage-worker-log", "Stage EXECUTOR_LOG.md after append (opt-in)"),
    executorLog: optionalString("executor-log", "Override EXECUTOR_LOG.md path"),
    json: json("Emit result as JSON on stdout"),
  },
  (o) =>
    handle(o.json, async () =>
      (await import("../commands/context-request.js")).runContextRequest({
        reason: o.reason,
        mission: o.mission,
        paths: [...o.path],
        ...(o.proposed.length > 0 ? { proposed: [...o.proposed] } : {}),
        stageExecutorLog: o.stageWorkerLog,
        executorLog: o.executorLog,
        json: o.json,
      }),
    ),
).pipe(Command.withDescription("Append a PENDING Context Request to EXECUTOR_LOG.md (RULES §4 TMVC expansion)"));
