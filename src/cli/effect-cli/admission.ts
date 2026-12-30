// MSN-0479 (#400 S5.5): the hidden `gantry admission` group (ADR-0063) on effect/cli, with commander's flags and
// handlers. `serve` and `launch` end on their own signal handlers (the broker closes, the harness decides). `serve`
// drops runMain's when its own are on, so a signal during its start runs the finalizers; `launch` drops them first
// (ownSignals), because it installs its own before the broker starts.
import { Effect } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import { releaseSignals } from "#git/cli-platform.js";
import { bool, json, optionalString, run } from "./command.js";

const commands = () => import("../commands/admission.js");
/** One event-loop turn first delivers a signal still pending. */
const ownSignals = Effect.andThen(Effect.yieldNow, Effect.sync(releaseSignals));
const asJson = { json: json("JSON") };

const capabilities = Command.make(
  "capabilities",
  {
    ...asJson,
    probe: bool("probe", "Run the sandbox canaries on this host first and print the matrix with their result (MSN-0391)"),
    runtime: optionalString("runtime", "With --probe: the sandbox runtime's srt (default: srt on PATH)"),
    strictNetwork: bool("strict-network", "With --probe: probe the policy gantry cage policy --strict-network generates"),
    viaLaunch: bool("via-launch", "With --probe: start the canaries through gantry admission launch, as a real session does"),
  },
  (o) => run(o.json, async () => (await commands()).runAdmissionCapabilities(o)),
).pipe(Command.withDescription("Print the capability matrix: every platform x harness x family cell and its level"));

const probe = Command.make(
  "probe",
  {
    runtime: optionalString("runtime", "The sandbox runtime's srt (@anthropic-ai/sandbox-runtime; default: srt on PATH)"),
    diagnostic: bool("diagnostic", "Run without the runtime's seccomp helper, as Claude Code does where it is missing; never proves a cell"),
    strictNetwork: bool("strict-network", "Probe the policy gantry cage policy --strict-network generates (sandbox.network.strictAllowlist); network.connect can be proven only so"),
    viaLaunch: bool("via-launch", "Start the control and the inherited-fd canary through gantry admission launch, as a real session does; workspace.write can be proven only so"),
    ...asJson,
  },
  (o) => run(o.json, async () => (await commands()).runAdmissionProbe(o)),
).pipe(Command.withDescription("Run the sandbox canaries on this host with the generated Claude Code policy and print the cells they prove"));

const broker = {
  harness: Flag.String("harness").pipe(Flag.withDescription("Harness the broker serves: claude-code, cursor, codex-cli, headless or repository")),
  contractDigest: Flag.String("contract-digest").pipe(Flag.withDescription("sha256 of the accepted contract every request must bind")),
  policy: optionalString("policy", "Resolved admission policy (opengantry.admission-policy.v1), outside the work tree"),
  hostConfig: optionalString("host-config", "Host broker config (opengantry.admission-host.v1): enables git.publish and delivery.mutate with a GitHub App token"),
  socket: optionalString("socket", "Socket path (default $XDG_RUNTIME_DIR/opengantry/admission-<repo>.sock)"),
  assumePlatform: optionalString("assume-platform", "Select the Linux capability row on a host os-release does not name (selects a row, never raises a level)"),
};

const serve = Command.make("serve", { ...broker, ...asJson }, (o) => run(o.json, async () => (await commands()).runAdmissionServe({ ...o, onTrapped: releaseSignals }))).pipe(
  Command.withDescription("Run the admission broker on a Unix domain socket (Linux; no confinement, no prevention claim)"),
);

const launch = Command.make(
  "launch",
  { ...broker, command: Argument.String("command").pipe(Argument.withDescription("Harness command and its arguments, after --"), Argument.variadic({ min: 0 })) },
  ({ command, ...o }) => Effect.andThen(ownSignals, run(false, async () => (await commands()).runAdmissionLaunch([...command], o))),
).pipe(Command.withDescription("Run a harness with a broker for its session: GANTRY_BROKER_SOCKET for its MCP server; the broker stops when it exits"));

const stop = Command.make("stop", asJson, (o) => run(o.json, async () => (await commands()).runAdmissionStop(o))).pipe(
  Command.withDescription("Send SIGTERM to the admission broker recorded for this repository"),
);

const reconcile = Command.make(
  "reconcile",
  { assumeFailed: Flag.String("assume-failed").pipe(Flag.withDescription("<operationId/attemptId>: the unknown attempt to record as reconciled-failed by operator assertion")), ...asJson },
  (o) => run(o.json, async () => (await commands()).runAdmissionReconcile(o)),
).pipe(Command.withDescription("Operator only, with no broker running: assert that an unknown host attempt failed (journaled as an assertion, not evidence)"));

export const admissionCommand = Command.make("admission").pipe(
  Command.withDescription("Operation admission (ADR-0063): the capability matrix, the sandbox probe and the local broker"),
  Command.withSubcommands([capabilities, probe, serve, launch, stop, reconcile]),
  Command.unlisted,
);
