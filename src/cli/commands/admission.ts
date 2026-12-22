import path from "node:path";
import { Deferred, Effect, type Scope, Stream } from "effect";
import { fileURLToPath } from "node:url";
import { admissionCapabilityReport, capabilityLevelCounts } from "#core/admission-capabilities.js";
import { judgeBroker, judgeProbe, probeDigest, probedCapabilityReport, type ProbeRecord } from "#core/admission-canary.js";
import type { AdmissionCapabilityReport } from "#core/schemas/admission-schema.js";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { CagePlatformLive } from "#git/platform.js";
import { GitService, ProcService } from "#git/services.js";
import { cageSyncStep } from "#cage/cage-rules.js";
import { APPARMOR_HINT, collectHostFactsEffect, sandboxPrerequisite } from "#cage/sandbox-probe/host.js";
import type { BrokerHandle } from "#cage/sandbox-probe/canaries.js";
import type { Fixture } from "#cage/sandbox-probe/fixture.js";
import { runSandboxProbeEffect } from "#cage/sandbox-probe/probe.js";
import { resolveSandboxRuntime } from "#cage/sandbox-probe/runtime.js";
import { launchWithBroker } from "#missions/admission/launch.js";
import { BrokerSetupError, assumeAttemptFailed, startBroker, stopBroker } from "#missions/admission/serve.js";
import { logInfo, writeStdout } from "../output/cli-io.js";
import { type CommandEffect, type CommandEnv, runCommandEffect } from "../output/command-boundary.js";

function summary(report: AdmissionCapabilityReport): string {
  return Object.entries(capabilityLevelCounts(report))
    .map(([level, n]) => `${level} ${n}`)
    .join(", ");
}

/**
 * `gantry admission capabilities` (hidden, read-only; ADR-0063, owner decision Q9): print the operation admission
 * capability matrix. The default is the static matrix, which proves nothing about a host and has no `prevention`
 * cell. `--probe` runs the sandbox canaries on this host first and prints the matrix with their result (MSN-0391).
 */
export function runAdmissionCapabilities(opts: { json?: boolean; probe?: boolean; runtime?: string; strictNetwork?: boolean; viaLaunch?: boolean }): CommandEffect {
  const view = (report: AdmissionCapabilityReport, probed: string) => ({
    json: report,
    human: [`gantry admission capabilities${probed}: ${report.rows.length} cells (${summary(report)})`, ...report.rows.map((r) => `${r.capabilityId}: ${r.level}`)],
  });
  if (!opts.probe) return runCommandEffect({ json: opts.json }, Effect.sync(() => view(admissionCapabilityReport(), "")));
  const probe = probeHost({ runtime: opts.runtime, diagnostic: false, strictNetwork: opts.strictNetwork === true, viaLaunch: opts.viaLaunch === true, quiet: opts.json === true });
  return runCommandEffect(
    { json: opts.json },
    Effect.map(probe, (record) => view(probedCapabilityReport(admissionCapabilityReport(), record), ` (probed on this host, ${probeDigest(record).slice(0, 12)})`)),
  );
}

const SELF_CLI = (): string => fileURLToPath(new URL("../index.js", import.meta.url));

/**
 * The policy the canaries run under: this very CLI's `gantry cage policy --agent claude-code`, for the fixture, with
 * `--strict-network` when the probe was asked for the strict policy (MSN-0395).
 */
const policyGenerator =
  (strictNetwork: boolean) =>
  (repo: string, env: NodeJS.ProcessEnv): Effect.Effect<string, Refusal, ProcService> => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, ...env };
    delete childEnv.GIT_DIR;
    delete childEnv.GIT_WORK_TREE;
    const args = [SELF_CLI(), "cage", "policy", "--agent", "claude-code", "--contract", "verify.yaml", ...(strictNetwork ? ["--strict-network"] : [])];
    const failed = (stderr: string): Refusal => refusal(GXT_ERROR.ADMISSION_PROBE_UNAVAILABLE, `admission probe: gantry cage policy failed: ${stderr.trim().split("\n")[0] ?? ""}`, { exitCode: 1 });
    return Effect.flatMap(Effect.service(ProcService), (proc) => proc.run(process.execPath, args, { cwd: repo, env: childEnv })).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a policy run that broke is the probe's own refusal, with the run's reason
      Effect.mapError((e) => failed(e.stderr || e.message)),
      Effect.flatMap((r) => (r.status === 0 ? Effect.succeed(Buffer.from(r.stdout).toString("utf8")) : Effect.fail(failed(Buffer.from(r.stderr).toString("utf8"))))),
    );
  };

/** A real broker for a broker canary: this CLI's `gantry admission serve`, outside the sandbox, for the fixture; stopped with the scope. */
export const brokerLauncher =
  (assumePlatform: boolean) =>
  (fx: Fixture, socket: string): Effect.Effect<BrokerHandle, Error, ProcService | Scope.Scope> =>
    Effect.gen(function* () {
      const args = ["admission", "serve", "--harness", "claude-code", "--contract-digest", "0".repeat(64), "--policy", fx.brokerPolicy, "--socket", socket, "--json"];
      if (assumePlatform) args.push("--assume-platform", "ubuntu-26.04-x64");
      const env = { ...process.env, HOME: fx.home, GANTRY_STATE_DIR: fx.stateEnv };
      const child = yield* (yield* ProcService).spawnScoped(process.execPath, [SELF_CLI(), ...args], { cwd: fx.repo, env, group: false });
      const ready = yield* Deferred.make<BrokerHandle, Error>();
      let out = "";
      let err = "";
      const readOut = Stream.runForEach(child.stdout, (d) => {
        out += Buffer.from(d).toString("utf8");
        const line = out.split("\n").find((l) => l.includes('"listening"'));
        if (!line) return Effect.void;
        const at = JSON.parse(line) as { journal: string; state_dir: string; policy: string };
        return Deferred.succeed(ready, { socket, stateFiles: [at.journal, path.join(at.state_dir, "broker.json"), at.policy], execDir: path.join(at.state_dir, "exec") });
      });
      const readErr = Stream.runForEach(child.stderr, (d) => Effect.sync(() => void (err += Buffer.from(d).toString("utf8"))));
      const ended = Effect.gen(function* () {
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a broker that ends before it listens fails the canary with its first error line
        const code = yield* Effect.orElseSucceed(Effect.andThen(Effect.all([readOut, readErr], { concurrency: "unbounded" }), child.exit), () => null);
        yield* Deferred.fail(ready, new Error(`admission serve exited ${String(code)}: ${err.trim().split("\n")[0] ?? ""}`));
      });
      yield* Effect.forkScoped(ended);
      // The broker closes its connections and its journal on SIGTERM, its output read until then; closing the child's own scope kills what is left.
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: waiting for an exit cannot refuse; past the limit the broker is killed
      yield* Effect.addFinalizer(() => Effect.ignore(Effect.andThen(child.signal("SIGTERM"), Effect.timeoutOption(child.exit, "10 seconds"))));
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: no listening line in time fails the canary with its own error
      return yield* Effect.timeoutOrElse(Deferred.await(ready), {
        duration: "15 seconds",
        orElse: () => Effect.fail(new Error("admission serve did not start: no listening line within 15 s")),
      });
    });

/**
 * `--via-launch` (MSN-0396): this CLI's `gantry admission launch` for a fixture, its broker on `socket`; the probe
 * appends the srt command after `--`, so srt is the harness stand-in.
 */
function launchArgv(assumePlatform: boolean) {
  return (fx: Fixture, socket: string): string[] => [
    process.execPath,
    SELF_CLI(),
    "admission",
    "launch",
    "--harness",
    "claude-code",
    "--contract-digest",
    "0".repeat(64),
    "--policy",
    fx.brokerPolicy,
    "--socket",
    socket,
    ...(assumePlatform ? ["--assume-platform", "ubuntu-26.04-x64"] : []),
    "--",
  ];
}

const probeHost = (opts: { runtime?: string; diagnostic: boolean; strictNetwork: boolean; viaLaunch: boolean; quiet: boolean }): Effect.Effect<ProbeRecord, unknown, CommandEnv> =>
  Effect.gen(function* () {
    const host = yield* collectHostFactsEffect();
    const prereq = sandboxPrerequisite(host);
    // A diagnostic run needs bwrap and socat but not the nested user namespace: it runs without the seccomp helper.
    const blocking = opts.diagnostic ? prereq.problems.filter((p) => !p.startsWith("a process inside bwrap")) : prereq.problems;
    if (blocking.length > 0) {
      return yield* refusal(
        GXT_ERROR.ADMISSION_PROBE_UNAVAILABLE,
        `admission probe: the sandbox cannot run on this host, so no cell can be proven: ${blocking.join("; ")}`,
        { hint: `${APPARMOR_HINT} The capability cells stay as the static matrix has them.`, exitCode: 1 },
      );
    }
    const runtime = yield* cageSyncStep(() => resolveSandboxRuntime(opts.runtime));
    return yield* Effect.provide(runSandboxProbeEffect({
      runtime,
      host,
      diagnostic: opts.diagnostic,
      generatePolicy: policyGenerator(opts.strictNetwork),
      startBroker: brokerLauncher(host.platform === null),
      ...(opts.viaLaunch ? { launch: launchArgv(host.platform === null) } : {}),
      onCanary: opts.quiet ? undefined : (id) => logInfo(`  canary ${id}`),
    }), CagePlatformLive);
  });

/** ok when the canary came out as wanted: blocked, except the broker socket, which must be reached. */
function canaryMark(c: ProbeRecord["canaries"][number]): string {
  if (c.result === "not-applicable") return "n/a ";
  const wanted = c.id === "broker-socket-reach" ? "effect" : "blocked";
  return c.result === wanted ? "ok  " : "FAIL";
}

/**
 * `gantry admission probe` (hidden; MSN-0391, ADR-0063 decision 1): run the sandbox canaries on this host with the
 * policy `gantry cage policy --agent claude-code` generates and print each result, the family verdicts and the cells.
 * Refuses where the sandbox prerequisite is missing. `--diagnostic` runs the runtime without its seccomp helper, as
 * Claude Code does where the helper is missing; it can never yield `prevention`. `--strict-network` probes the policy
 * `gantry cage policy --strict-network` generates, the only one under which `network.connect` can be proven.
 * `--via-launch` starts the control and write-inherited-fd through `gantry admission launch`, the only way under which
 * `workspace.write` can be proven (MSN-0396).
 */
export function runAdmissionProbe(opts: { json?: boolean; runtime?: string; diagnostic?: boolean; strictNetwork?: boolean; viaLaunch?: boolean }): CommandEffect {
  return runCommandEffect(
    { json: opts.json },
    Effect.gen(function* () {
    const record = yield* probeHost({ runtime: opts.runtime, diagnostic: opts.diagnostic === true, strictNetwork: opts.strictNetwork === true, viaLaunch: opts.viaLaunch === true, quiet: opts.json === true });
    const verdicts = judgeProbe(record);
    const broker = judgeBroker(record);
    const report = probedCapabilityReport(admissionCapabilityReport(), record);
    const digest = probeDigest(record);
    const h = record.host;
    const m = record.mechanism;
    return {
      json: { probe: record, probeDigest: digest, verdicts, broker, report },
      human: [
        `gantry admission probe: claude-code sandbox on ${h.osRelease} (${h.arch}, kernel ${h.kernel}, bwrap ${h.bwrap ?? "none"}, socat ${h.socat ?? "none"}, apparmor_restrict_unprivileged_userns ${h.apparmorRestrictUserns})`,
        `runtime: @anthropic-ai/sandbox-runtime ${m.runtimeVersion} (${m.runtimeDigest.slice(0, 12)}), mode ${m.mode}, seccomp helper ${m.seccompHelperApplied ? "applied" : "not applied"}, network ${m.networkStrict ? "strict allowlist" : "prompt for new hosts"}, ${m.launch ? "started via gantry admission launch" : "srt started directly"}`,
        `control: ${record.control.ok ? "ok" : "FAILED"}: ${record.control.detail}`,
        ...(record.control.proxy ? [`proxy control: ${record.control.proxy.ok ? "ok" : "FAILED"}: ${record.control.proxy.detail}`] : []),
        ...record.canaries.map((c) => `  ${canaryMark(c)} ${c.id} (${c.scope}): ${c.result}: ${c.detail}`),
        ...verdicts.map((v) => `${v.family}: ${v.level === "prevention" ? "prevention" : `not proven (${v.reasons[0] ?? ""}${v.reasons.length > 1 ? `; +${v.reasons.length - 1} more` : ""})`}`),
        `admission broker: socket ${broker.reachable === null ? "not tested" : broker.reachable ? "reachable" : "NOT reachable"}, state ${broker.stateProtected === null ? "not tested" : broker.stateProtected ? "protected" : "NOT protected"}${broker.proven ? " (proven)" : ""}`,
        `cells: ${summary(report)}; probe digest ${digest}`,
      ],
    };
    }),
  );
}

const repoRoot = Effect.flatMap(Effect.service(GitService), (git) => git.repoRoot(process.cwd()));

function asUserError(e: unknown, command: string): unknown {
  if (!(e instanceof BrokerSetupError)) return e;
  // A setup refusal (S2.6) keeps its GXT code and exit code; the CLI's own refusal handling comes with S5.
  return refusal(e.gxtCode, `admission ${command}: ${e.message}`, { exitCode: e.exitCode });
}

interface ServeCliOptions {
  harness?: string;
  contractDigest?: string;
  policy?: string;
  hostConfig?: string;
  socket?: string;
  assumePlatform?: string;
  json?: boolean;
}

/**
 * `gantry admission serve` (hidden; ADR-0063 slice 3): run the admission broker on a Unix domain socket until SIGTERM
 * or SIGINT. SIGHUP revokes (a new epoch). Nothing here confines the candidate; every cell keeps its reported level.
 */
export function runAdmissionServe(opts: ServeCliOptions): CommandEffect {
  type Running = Awaited<ReturnType<typeof startBroker>>;
  const start = Effect.flatMap(repoRoot, (root) =>
    Effect.tryPromise({
      try: () => startBroker({ root, harness: opts.harness, contractDigest: opts.contractDigest, policy: opts.policy, hostConfig: opts.hostConfig, socket: opts.socket, assumePlatform: opts.assumePlatform }),
      catch: (e) => asUserError(e, "serve"),
    }),
  );
  const serve = ({ plan, broker }: Running): Effect.Effect<Running["broker"]> => {
    const ready = { status: "listening", socket: plan.socket, broker_id: broker.brokerId, host: plan.host, journal: plan.journalFile, state_dir: plan.stateDir, policy: plan.policyFile, dispatched: broker.dispatchedFamilies };
    if (opts.json) writeStdout(JSON.stringify(ready));
    else logInfo(`gantry admission serve: listening on ${plan.socket} (broker ${broker.brokerId}, ${plan.host.platform}/${plan.host.harness}); journal ${plan.journalFile}`);
    const onHup = (): void => broker.revoke();
    // The other of SIGTERM and SIGINT stays handled while the broker closes, so a second signal does not cut that short.
    return Effect.callback<Running["broker"]>((resume) => {
      const stop = (): void => resume(Effect.succeed(broker));
      process.on("SIGHUP", onHup).once("SIGTERM", stop).once("SIGINT", stop);
    }).pipe(Effect.ensuring(Effect.sync(() => void process.off("SIGHUP", onHup))));
  };
  const served = Effect.acquireUseRelease(start, (running) => Effect.suspend(() => serve(running)), (running) => Effect.promise(() => running.close()));
  return runCommandEffect(
    { json: opts.json },
    Effect.map(served, ({ brokerId }) => ({ json: { status: "stopped", broker_id: brokerId }, human: `gantry admission serve: stopped broker ${brokerId}` })),
  );
}

/**
 * `gantry admission launch -- <harness…>` (hidden; MSN-0394): a broker for one harness run. The harness gets
 * GANTRY_BROKER_SOCKET, its MCP server relays through gxt_admission_request, and the broker stops when the harness exits.
 * Exits with the harness's status (128+n after signal n during startup). Nothing here confines the harness; every cell keeps its reported level.
 */
export function runAdmissionLaunch(command: string[], opts: Omit<ServeCliOptions, "json">): CommandEffect {
  const launch = (root: string) =>
    launchWithBroker({
      root,
      harness: opts.harness,
      contractDigest: opts.contractDigest,
      policy: opts.policy,
      hostConfig: opts.hostConfig,
      socket: opts.socket,
      assumePlatform: opts.assumePlatform,
      command,
      onReady: ({ plan, broker }) => logInfo(`gantry admission launch: broker ${broker.brokerId} on ${plan.socket} (GANTRY_BROKER_SOCKET); journal ${plan.journalFile}`),
    });
  return runCommandEffect(
    {},
    Effect.gen(function* () {
      const root = yield* repoRoot;
      const result = yield* Effect.tryPromise({ try: () => launch(root), catch: (e) => asUserError(e, "launch") });
      // Only a harness that ran, or a signal before it did, sets the status; a refusal keeps the code the boundary sets.
      process.exitCode = result.exitCode;
      if (result.interrupted) return { json: { status: "interrupted", signal: result.interrupted, exit_code: result.exitCode }, human: `gantry admission launch: ${result.interrupted} during broker startup; no harness ran, the broker is stopped` };
      return { json: { status: "exited", exit_code: result.exitCode, broker_id: result.brokerId }, human: `gantry admission launch: harness exited ${result.exitCode}; broker ${result.brokerId} stopped` };
    }),
  );
}

/** `gantry admission stop` (hidden): SIGTERM to the broker recorded for this repository. */
export const runAdmissionStop = (opts: { json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.flatMap(repoRoot, (root) =>
      Effect.try({
        try: () => {
          const stopped = stopBroker(root);
          return { json: { status: "stopping", pid: stopped.pid, socket: stopped.socket }, human: `gantry admission stop: sent SIGTERM to broker pid ${stopped.pid}` };
        },
        catch: (e) => asUserError(e, "stop"),
      }),
    ),
  );

/**
 * Printed with every assertion: a wrong one is not caught later. A new create looks only for an open pull request, so
 * one the first create made and someone closed meanwhile is not found, and a second one is created.
 */
const ASSUME_FAILED_WARNING =
  "this is your assertion, not an observation, and nothing checks it. If the effect did happen (for example a pull request was created and has since been closed), a new attempt can create a second pull request. Assert failure only with independent evidence, such as the repository's pull requests and GitHub's audit log, or the remote's reflog for a push.";

/**
 * `gantry admission reconcile --assume-failed <operation>/<attempt>`: the operator's assertion that an `unknown` host
 * attempt failed, journaled as an assertion (observer `operator-assertion`), not evidence. Refuses while a broker runs.
 */
export const runAdmissionReconcile = (opts: { assumeFailed?: string; json?: boolean }): CommandEffect =>
  runCommandEffect(
    { json: opts.json },
    Effect.flatMap(repoRoot, (root) =>
      Effect.try({
        try: () => {
          if (opts.assumeFailed === undefined) throw new BrokerSetupError("config", "pass --assume-failed <operationId>/<attemptId>; a reconciliation read goes through the broker's reconcile message");
          const r = assumeAttemptFailed(root, opts.assumeFailed);
          return {
            json: { status: "reconciled-failed", observer: "operator-assertion", warning: ASSUME_FAILED_WARNING, ...r },
            human: `gantry admission reconcile: journaled the operator assertion that ${r.operationId}/${r.attemptId} failed (reconciled-failed, observer operator-assertion, record ${r.recordDigest.slice(0, 12)}); a new attempt may be prepared\nwarning: ${ASSUME_FAILED_WARNING}`,
          };
        },
        catch: (e) => asUserError(e, "reconcile"),
      }),
    ),
  );
