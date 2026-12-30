import { Deferred, Effect, FiberSet, Semaphore, type Scope } from "effect";
import { GXT_ERROR } from "#core/error-codes.js";
import { refusal, type Refusal } from "#core/refusal.js";
import { ProcService, type FsError, type FsService, type GitService } from "#git/services.js";
import { hostCageLock } from "./cage-host-git.js";
import { journalLeft, recoverCageJournalEffect, startCageAlone, resolveCageJournalDirEffect, writeCageJournalEffect, type CageJournal, type CageRecovery } from "./cage-journal.js";
import { type CageReport, cageScopeReport, cageStartSuffix } from "./cage-report.js";
import { buildCagePlanEffect, type CagePlan } from "./cage-rules.js";
import { assertCageScopeGitRoot, cageScopeIndex, type CageScopeIo } from "./cage-scope.js";
import { CAGE_DEFAULT_MAX_FILE_BYTES, CAGE_DEFAULT_MAX_TOTAL_BYTES, resolveCageRoot } from "./cage-run.js";
import { diffCageSnapshotsEffect, takeCageSnapshotEffect, type CageSnapshot, type CageSnapshotOptions } from "./cage-snapshot.js";
import { CAGE_DEFAULT_WATCH_INTERVAL_MS, logWatchError, openCageSessionLogEffect, type CageSessionLog } from "./cage-watch.js";
import {
  CAGE_DEFAULT_DECISION_TIMEOUT_S,
  CageDecisionEngine,
  type CageDecision,
  type CageDecisionAlert,
  type CageDecisionSummary,
} from "./cage-watch-decisions.js";

const CAGE_WATCH_SCHEMA = "gantry.cage-watch.v1" as const;

/** What `gantry cage watch` cannot do; printed with every report. */
export const CAGE_WATCH_LIMITS: readonly string[] = [
  "Restores after the fact: a change stays live until you answer or the decision timeout passes.",
  "Cannot tell which process changed a file: no halt and no push guard; wrap scripted agent runs with gantry cage -- <cmd>.",
  "Reads, network side effects and writes outside the protected set are not seen.",
  "Any process of your user can stop the watch; the next cage or watch run in this repo restores from the journal.",
  "Answers are only as private as this terminal: inside tmux or screen, or a terminal an agent can automate, keystrokes can be injected.",
];

const CTRL_C = "\u0003";
const BELL = "\x07";

/** Raw-mode terminal input: the only channel that can answer a decision. */
export interface CageWatchInput extends NodeJS.EventEmitter {
  isTTY?: boolean;
  setRawMode?(mode: boolean): unknown;
  resume(): unknown;
  pause(): unknown;
}

function notifier(opt: CageWatchRunOptions["notify"], desktop: (alert: CageDecisionAlert) => void): (alert: CageDecisionAlert) => void {
  if (typeof opt === "function") return opt;
  return opt === false ? () => undefined : desktop;
}

export interface CageWatchRunOptions {
  cwd?: string;
  decisionTimeoutS?: number;
  watchIntervalMs?: number;
  maxFileBytes?: number;
  /** `--lock-deps`: freeze lockfiles and dependency manifests whatever `.cage.yaml` says. */
  lockDeps?: boolean;
  /** `--allow-only <glob>`: everything git would track outside these globs is protected (with `.cage.yaml` `allow_only:`). */
  allowOnly?: readonly string[];
  /** `--allow-new <dir>`: under these folders a file that is not there at the start may be added. */
  allowNew?: readonly string[];
  /** Desktop notifications (default true); they only alert, they never answer. */
  notify?: boolean | ((alert: CageDecisionAlert) => void);
  /** Default `process.stdin`; must be a TTY. */
  input?: CageWatchInput;
  say?: (line: string) => void;
  bell?: () => void;
  onRecovery?: (recovery: CageRecovery) => void;
  /** Called in the moment the watch's own signal handlers are on; before that an interrupt ends the start and removes what it made. */
  onTrapped?: () => void;
}

/** Digest-only exit report: paths, rules and hashes, never file bodies. */
export interface CageWatchReport {
  report_schema: typeof CAGE_WATCH_SCHEMA;
  status: "clean" | "restored";
  exit_code: 0 | 3;
  root: string;
  decision_timeout_s: number;
  /** `revert` when dependencies were frozen (`.cage.yaml` `dependencies: revert` or `--lock-deps`). */
  dependencies: "revert" | "report";
  /** Allowed-area globs and their sources; null without a scope. */
  scope: string[] | null;
  scope_sources: CageReport["scope_sources"];
  protected_files: number;
  decisions: CageDecision[];
  kept: CageDecisionSummary["kept"];
  contested: string[];
  trapped_signal: string | null;
  recovery: { previous_pid: number; started_at: string; restored: number } | null;
  session_log: string;
  limits: readonly string[];
}

/** Best-effort desktop alert naming path and rule only. Arguments are passed as argv, never interpolated into a script. */
export function desktopNotify(alert: CageDecisionAlert): Effect.Effect<void, never, ProcService | Scope.Scope> {
  const text = `${alert.path} changed (${alert.rule}); answer in the gantry cage watch terminal`;
  const cmd =
    process.platform === "darwin"
      ? ["osascript", "-e", "on run argv", "-e", 'display notification (item 1 of argv) with title "gantry cage watch"', "-e", "end run", text]
      : process.platform === "linux"
        ? ["notify-send", "--app-name=gantry", "gantry cage watch", text]
        : null;
  if (!cmd) return Effect.void;
  return Effect.flatMap(Effect.service(ProcService), (proc) =>
    proc.spawnScoped(cmd[0]!, cmd.slice(1), { stdio: ["ignore", "ignore", "ignore"], group: false }).pipe(
      Effect.flatMap((h) => h.exit),
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: no notifier installed; the bell and the terminal prompt still alert
      Effect.ignore,
    ),
  );
}

function requireTty(input: CageWatchInput): Effect.Effect<void, Refusal> {
  if (input.isTTY && typeof input.setRawMode === "function") return Effect.void;
  return Effect.fail(
    refusal(
      GXT_ERROR.CAGE_WATCH_NO_TTY,
      "cage watch: stdin is not a terminal; decisions can only be answered in the terminal that runs the watch",
      { hint: "Start gantry cage watch in its own terminal window. For scripted agent runs use gantry cage -- <cmd>.", exitCode: 2 },
    ),
  );
}

/**
 * `gantry cage watch` (MSN-0268): watch the protected set on disk, gitignored files included, without wrapping
 * any process. Every revert-rule change is a decision for the operator in this terminal; unanswered changes are
 * restored after the decision timeout. Shares the journal with the session cage, so the two never run at once
 * in one root and a kill -9 on either is recovered by the next run.
 */
export function runCageWatchEffect(opts: CageWatchRunOptions = {}): Effect.Effect<CageWatchReport, Refusal | FsError, ProcService | FsService | GitService> {
  return Effect.scoped(Effect.andThen(hostCageLock(opts.cwd ?? process.cwd()), watchSession(opts)));
}

type WatchEnv = ProcService | FsService | GitService | Scope.Scope;

function watchSession(opts: CageWatchRunOptions): Effect.Effect<CageWatchReport, Refusal | FsError, WatchEnv> {
  return Effect.gen(function* () {
    const input: CageWatchInput = opts.input ?? process.stdin;
    yield* requireTty(input);
    const root = yield* resolveCageRoot(opts.cwd ?? process.cwd());
    const snap: CageSnapshotOptions = {
      keepBytes: true,
      maxFileBytes: opts.maxFileBytes ?? CAGE_DEFAULT_MAX_FILE_BYTES,
      maxTotalBytes: CAGE_DEFAULT_MAX_TOTAL_BYTES,
    };
    const journalDir = yield* resolveCageJournalDirEffect(root);
    const watching = { on: false };
    const start = Effect.gen(function* () {
      const recovery = yield* recoverCageJournalEffect(root, journalDir, snap);
      if (recovery) opts.onRecovery?.(recovery);
      const plan = yield* buildCagePlanEffect(root, { lockDeps: opts.lockDeps, allowOnly: opts.allowOnly, allowNew: opts.allowNew });
      if (plan.scope) {
        yield* assertCageScopeGitRoot(root);
        snap.scopeIndex = yield* cageScopeIndex(root);
      }
      const baseline = yield* takeCageSnapshotEffect(plan, snap);
      // Opened before the journal is written: a session that cannot start leaves none.
      const log = yield* openCageSessionLogEffect();
      // Interrupted, or without a terminal, before anything was watched or decided: drop the journal rather than have a
      // later run restore this baseline over edits made since.
      const journal = yield* Effect.acquireRelease(
        writeCageJournalEffect(journalDir, root, baseline, plan, { lockDeps: opts.lockDeps, allowOnly: opts.allowOnly, allowNew: opts.allowNew }),
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the failure of the start itself still fails the watch; only the journal removal is best effort
        (j) => (watching.on ? Effect.void : Effect.ignore(j.dispose)),
      );
      return { watching, root, plan, snap, baseline, log, journal, recovery };
    });
    return yield* watchWithPlan(opts, input, yield* startCageAlone(journalDir, start));
  });
}

interface WatchSetup {
  /** Set once the terminal and the signal handlers are on. */
  watching: { on: boolean };
  root: string;
  plan: CagePlan;
  snap: CageSnapshotOptions;
  baseline: CageSnapshot;
  log: CageSessionLog;
  journal: CageJournal;
  recovery: CageRecovery | null;
}

/**
 * The terminal and the signal traps for the session's scope; `stopped` completes on Ctrl-C in the watch terminal (null)
 * or on SIGINT, SIGTERM or SIGHUP (the signal). Other keys go to `onKey`.
 */
function listen(input: CageWatchInput, stopped: Deferred.Deferred<string | null>, onKey: (key: string) => void, onTrapped?: () => void): Effect.Effect<void, never, Scope.Scope> {
  const finish = (signal: string | null): void => void Effect.runSync(Deferred.succeed(stopped, signal));
  const onData = (chunk: Buffer | string): void => {
    for (const key of chunk.toString()) {
      if (key === CTRL_C) finish(null);
      else onKey(key.toLowerCase());
    }
  };
  const handlers = (["SIGINT", "SIGTERM", "SIGHUP"] as const).map((sig) => [sig, () => finish(sig)] as const);
  return Effect.gen(function* () {
    yield* Effect.acquireRelease(
      Effect.sync(() => {
        input.on("data", onData);
        for (const [sig, h] of handlers) process.on(sig, h);
        onTrapped?.();
      }),
      () =>
        Effect.sync(() => {
          input.off("data", onData);
          for (const [sig, h] of handlers) process.off(sig, h);
          input.pause();
        }),
    );
    yield* Effect.acquireRelease(Effect.sync(() => void input.setRawMode!(true)), () => Effect.sync(() => void input.setRawMode!(false)));
    input.resume();
  });
}

function watchWithPlan(opts: CageWatchRunOptions, input: CageWatchInput, w: WatchSetup): Effect.Effect<CageWatchReport, Refusal | FsError, WatchEnv> {
  return Effect.gen(function* () {
    const { root, plan, baseline, log, journal } = w;
    const clock = yield* Effect.clockWith(Effect.succeed);
    const timeoutS = opts.decisionTimeoutS ?? CAGE_DEFAULT_DECISION_TIMEOUT_S;
    const say = opts.say ?? ((line: string) => process.stderr.write(`${line}\r\n`));
    // Answers, notifiers and ticks run in this set and one at a time, as the single-threaded loop ran them.
    const fibers = yield* FiberSet.make();
    const run = yield* FiberSet.runtime(fibers)<CageScopeIo>();
    const lock = yield* Semaphore.make(1);
    const step = (effect: Effect.Effect<void, Refusal | FsError, CageScopeIo>) => Effect.uninterruptible(lock.withPermits(1)(logWatchError(log, effect, say)));
    const engine = new CageDecisionEngine({
      plan,
      baseline,
      snapshotOptions: w.snap,
      decisionTimeoutMs: timeoutS * 1000,
      log,
      journal,
      now: () => clock.currentTimeMillisUnsafe(),
      say,
      notify: notifier(opts.notify, (alert) => void run(Effect.scoped(desktopNotify(alert)))),
      bell: opts.bell ?? (() => process.stderr.write(BELL)),
    });
    say(
      `cage watch: watching ${String(baseline.entries.size)} protected file(s) in ${root}${cageStartSuffix(plan.dependencies, plan.scope)}; answer prompts here with a or r (unanswered: restored after ${String(timeoutS)}s); Ctrl-C stops; live events: ${log.path}`,
    );
    const stopped = yield* Deferred.make<string | null>();
    const finish = Effect.gen(function* () {
      const summary = yield* lock.withPermits(1)(engine.stopEffect());
      // A failure in the list may have been put right since: what counts is what still differs.
      const now = summary.decisions.some((d) => d.error_code) ? yield* takeCageSnapshotEffect(plan, { ...w.snap, keepBytes: false }) : baseline;
      yield* now.scopeFailure;
      if ((yield* diffCageSnapshotsEffect(baseline, now)).some((c) => c.mode === "revert")) journalLeft(journal.dir, journal.startedAt);
      else yield* journal.dispose;
      return summary;
    });
    const trapped = yield* Effect.scoped(
      Effect.gen(function* () {
        yield* listen(input, stopped, (key) => void run(step(engine.answerEffect(key))), opts.onTrapped);
        w.watching.on = true;
        const every = opts.watchIntervalMs ?? CAGE_DEFAULT_WATCH_INTERVAL_MS;
        yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(every), step(engine.tickEffect()))));
        return yield* Deferred.await(stopped);
      }),
    ).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an interrupted watch restores as Ctrl-C does; a failed restore keeps the journal for recovery
      Effect.onInterrupt(() => (w.watching.on ? Effect.ignore(finish) : Effect.void)),
    );
    // If the final restore fails, the journal stays on disk on purpose: the next cage or watch run recovers from it.
    const summary = yield* Effect.onError(finish, () => Effect.sync(() => journalLeft(journal.dir, journal.startedAt)));
    return watchReport(w, log, timeoutS, summary, trapped);
  });
}

function watchReport(w: WatchSetup, log: CageSessionLog, timeoutS: number, summary: CageDecisionSummary, trapped: string | null): CageWatchReport {
  const restoredAny = summary.decisions.some((d) => d.outcome !== "accepted");
  const recovery = w.recovery;
  return {
    report_schema: CAGE_WATCH_SCHEMA,
    status: restoredAny ? "restored" : "clean",
    exit_code: restoredAny ? 3 : 0,
    root: w.root,
    decision_timeout_s: timeoutS,
    dependencies: w.plan.dependencies,
    ...cageScopeReport(w.plan.scope),
    protected_files: w.baseline.entries.size,
    decisions: summary.decisions,
    kept: summary.kept,
    contested: summary.contested,
    trapped_signal: trapped,
    recovery: recovery ? { previous_pid: recovery.previousPid, started_at: recovery.startedAt, restored: recovery.restored.length } : null,
    session_log: log.path,
    limits: CAGE_WATCH_LIMITS,
  };
}

/** Human summary for stderr. */
export function formatCageWatchReport(r: CageWatchReport): string[] {
  const kept = r.decisions.filter((d) => d.outcome === "accepted");
  const restored = r.decisions.filter((d) => d.outcome !== "accepted" && !d.error_code);
  const failed = r.decisions.filter((d) => d.error_code);
  const failedPart = failed.length > 0 ? `, restore failed ${String(failed.length)}` : "";
  const lines = [`cage watch: stopped${r.trapped_signal ? ` (${r.trapped_signal})` : ""}; kept ${String(kept.length)}, restored ${String(restored.length)}${failedPart}`];
  for (const d of r.decisions) {
    const failed = d.error_code ? `  (restore failed: ${d.error_code}; still on disk)` : "";
    lines.push(`  ${d.path}  ${d.rule}  ${d.outcome.replace(/_/g, " ")}${failed}`);
  }
  if (r.kept.length > 0) lines.push("cage watch: reported only (kept):", ...r.kept.map((k) => `  ${k.path}  ${k.rule}`));
  if (r.contested.length > 0) lines.push(`cage watch: restored without asking after repeated rejections: ${r.contested.join(", ")}`);
  lines.push(`cage watch: session log: ${r.session_log}`, "cage watch: limits:", ...r.limits.map((l) => `  - ${l}`));
  return lines;
}
