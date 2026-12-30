import { Effect, type Scope } from "effect";
import type { Refusal } from "#core/refusal.js";
import { type FsError, FsService, GitService, type ProcService } from "#git/services.js";
import { cageGit, hostCageLock, trustedCageGit } from "./cage-host-git.js";
import fs from "node:fs";
import path from "node:path";
import {
  CAGE_JOURNAL_PID_REFRESH_MIN_MS,
  recoverCageJournalEffect,
  resolveCageJournalDirEffect,
  writeCageJournalEffect,
  type CageJournal,
  type CageRecovery,
  journalLeft,
  keptNotice,
  startCageAlone,
} from "./cage-journal.js";
import { buildCageReport, type CageReport } from "./cage-report.js";
import { inTheWay, lastOutcome, resolveCageChangesEffect, restoredGitignore, type CageResolvedChange } from "./cage-revert.js";
import { buildCagePlanEffect, cageSyncStep, canonicalCageRoot, type CagePlan, type CageScope } from "./cage-rules.js";
import { assertCageScopeGitRoot, cageScopeIndex, type CageScopeIo } from "./cage-scope.js";
import {
  CAGE_MAX_SCAN_BYTES,
  CAGE_MAX_TARGETS,
  diffCageSnapshotsEffect,
  takeCageSnapshotEffect,
  type CageSnapshot,
  type CageSnapshotOptions,
} from "./cage-snapshot.js";
import { listProcesses, signalExitCode, startCaged, TRAPPED_SIGNALS, type CageProcessResult } from "./cage-process.js";
import { createCagePushGuard } from "./cage-push-guard.js";
import { CAGE_SESSION_ENV } from "./cage-suggest.js";
import {
  CAGE_CONTEST_LIMIT,
  CAGE_DEFAULT_WATCH_INTERVAL_MS,
  openCageSessionLogEffect,
  startCageWatch,
  type CageSessionLog,
  type CageWatchSummary,
} from "./cage-watch.js";

/** Per-file in-memory snapshot cap; a larger revert-rule file at baseline refuses to start (`GXT_CAGE_FILE_TOO_LARGE`). */
export const CAGE_DEFAULT_MAX_FILE_BYTES = 5 * 1024 * 1024;
/** Total in-memory snapshot budget across all revert-rule files; over it, cage refuses to start (`GXT_CAGE_SNAPSHOT_BUDGET_EXCEEDED`). */
export const CAGE_DEFAULT_MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** Time between SIGTERM and SIGKILL when the contested-file halt terminates the command. */
const CAGE_DEFAULT_HALT_GRACE_MS = 2000;

export interface CageRunOptions {
  command: readonly string[];
  /** Working directory for the command; the cage root is its git top-level, else this dir. */
  cwd?: string;
  reportOnly?: boolean;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  /** Live restore while the command runs (default true). */
  watch?: boolean;
  watchIntervalMs?: number;
  /** Session pre-push guard for git run by the caged command (default true inside a git work tree). */
  pushGuard?: boolean;
  /** Root-relative paths whose revert rules are downgraded to report for this run (`--allow-override`). */
  allowOverride?: readonly string[];
  /**
   * Live restores of one path before cage halts the command (`--contest-limit`). Overrides `.cage.yaml`
   * `contest_limit:`; default {@link CAGE_CONTEST_LIMIT}. 0 never halts: the path is contested after the
   * default limit and restored once at exit.
   */
  contestLimit?: number;
  /** `--lock-deps`: freeze lockfiles and dependency manifests for this run whatever `.cage.yaml` says. */
  lockDeps?: boolean;
  /** `--allow-only <glob>`: protect everything git would track outside these globs (with `.cage.yaml` `allow_only:`). */
  allowOnly?: readonly string[];
  /** `--allow-new <dir>`: under these folders a file that is not there at the start may be added. */
  allowNew?: readonly string[];
  haltGraceMs?: number;
  /** Ctrl-C semantics for a trapped SIGINT (see cage-process.ts); defaults to whether stdin is a TTY. */
  interactive?: boolean;
  /** Called when a journal left by an interrupted session was recovered before this run; default prints one stderr line. */
  onRecovery?: (recovery: CageRecovery) => void;
  /** Baseline caps; defaults {@link CAGE_MAX_TARGETS} and {@link CAGE_MAX_SCAN_BYTES}. */
  maxTargets?: number;
  maxScanBytes?: number;
  /** Called once before the command starts, e.g. to print where the session log is. */
  onStart?: (info: {
    sessionLog: string | null;
    protectedFiles: number;
    watch: boolean;
    overrides: string[];
    configCommitted: boolean | null;
    dependencies: "revert" | "report";
    scope: CageScope | null;
  }) => void;
  bell?: () => void;
  /** Called in the moment the cage's own signal traps are on; before that an interrupt ends the start and removes what it made. */
  onTrapped?: () => void;
}

/** Zero-config root: the enclosing git work tree when there is one, otherwise the directory itself. */
export function resolveCageRoot(cwd: string): Effect.Effect<string, Refusal, GitService> {
  return Effect.gen(function* () {
    const host = yield* cageSyncStep(() => trustedCageGit(cwd));
    if (host) return host.root;
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a directory outside a repository is its own root
    return canonicalCageRoot(yield* Effect.orElseSucceed((yield* GitService).repoRoot(cwd), () => cwd));
  });
}

/** From the end of the command to the end of the restore: startCaged's traps go with its scope, and no signal may skip the restore. */
const hold = (): void => {};

function countRefusedPushes(log: CageSessionLog | null): number {
  try {
    return log && fs.statSync(log.path).isFile() ? fs.readFileSync(log.path, "utf8").split("\n").filter((l) => l.includes('"event":"push_refused"')).length : 0;
  } catch {
    return 0; // the command replaced its log: a folder, a link that leads nowhere or to itself
  }
}

/** Live-restored changes first, then the final diff; a path changed again at exit takes the exit outcome. */
function mergeChanges(live: CageWatchSummary | null, final: CageResolvedChange[]): CageResolvedChange[] {
  const byPath = new Map<string, CageResolvedChange>(live ? live.restored : []);
  for (const c of final) {
    const earlier = byPath.get(c.abs);
    byPath.set(c.abs, earlier ? { ...c, kind: earlier.kind, before: earlier.before } : c);
  }
  return [...byPath.values()].sort((a, b) => a.rel.localeCompare(b.rel));
}

interface CageSettings {
  cwd: string;
  root: string;
  reportOnly: boolean;
  watch: boolean;
  intervalMs: number;
  pushGuard: boolean;
  snap: CageSnapshotOptions;
}

function resolveSettings(opts: CageRunOptions, root: string): CageSettings {
  const cwd = path.resolve(opts.cwd ?? process.cwd());
  const reportOnly = opts.reportOnly === true;
  return {
    cwd,
    root,
    reportOnly,
    watch: opts.watch !== false && !reportOnly,
    intervalMs: opts.watchIntervalMs ?? CAGE_DEFAULT_WATCH_INTERVAL_MS,
    pushGuard: opts.pushGuard !== false,
    snap: {
      keepBytes: !reportOnly,
      maxFileBytes: opts.maxFileBytes ?? CAGE_DEFAULT_MAX_FILE_BYTES,
      maxTotalBytes: opts.maxTotalBytes ?? CAGE_DEFAULT_MAX_TOTAL_BYTES,
    },
  };
}

interface CageSessionResult {
  proc: CageProcessResult;
  trappedSignal: NodeJS.Signals | null;
  live: CageWatchSummary | null;
  log: CageSessionLog | null;
  guarded: boolean;
  contestLimit: number;
}

/**
 * The exit diff, restored. A restored `.gitignore` can un-hide files the scope never saw, so with a scope that pass
 * is followed by one more.
 */
function finalChanges(plan: CagePlan, before: CageSnapshot, snap: CageSnapshotOptions, reportOnly: boolean): Effect.Effect<CageResolvedChange[], Refusal | FsError, CageScopeIo> {
  const pass = Effect.flatMap(takeCageSnapshotEffect(plan, { ...snap, keepBytes: false }), (now) =>
    // Without the scope the rules still hold: they are restored before the failure ends the run.
    Effect.tap(Effect.flatMap(diffCageSnapshotsEffect(before, now), (changes) => resolveCageChangesEffect(changes, { reportOnly })), () => now.scopeFailure),
  );
  return Effect.flatMap(pass, (first) => (!plan.scope || reportOnly || !first.some(restoredGitignore) ? Effect.succeed(first) : Effect.map(pass, (second) => lastOutcome(first, second))));
}

/** CLI flag, then `.cage.yaml`, then the built-in default. */
function resolveContestLimit(opts: CageRunOptions, plan: CagePlan): number {
  return opts.contestLimit ?? plan.contestLimit ?? CAGE_CONTEST_LIMIT;
}

function defaultRecoveryNotice(r: CageRecovery): void {
  process.stderr.write(
    `cage: recovered an interrupted session (pid ${String(r.previousPid)}, started ${r.startedAt}): restored ${String(r.restored.length)} protected path(s), killed ${String(r.orphansKilled.length)} orphan process(es)${keptNotice(r)}\n`,
  );
}

/** Two event-loop turns: a signal that came during synchronous work is delivered while it can still end the start (MSN-0549). */
const pendingSignals = Effect.andThen(Effect.yieldNow, Effect.yieldNow);

/**
 * Run the command with the session log, live watcher, push guard and pid journal, all in this scope: the push guard's
 * hooks dir, the watcher, the pid refresh and the command's process tree are released on success, failure and
 * interrupt (MSN-0468, A4.2). The session log is kept: the report names it.
 */
function runSession(
  opts: CageRunOptions,
  s: CageSettings,
  plan: CagePlan,
  before: CageSnapshot,
  journal: CageJournal,
  onSpawn: () => void,
): Effect.Effect<CageSessionResult, FsError, CageScopeIo | Scope.Scope> {
  return Effect.gen(function* () {
    const log = s.watch || s.pushGuard ? yield* openCageSessionLogEffect() : null;
    const guard = s.pushGuard
      ? yield* createCagePushGuard(plan, log?.path ?? null)
      : null;
    opts.onStart?.({
      sessionLog: log?.path ?? null,
      protectedFiles: before.entries.size,
      watch: s.watch,
      overrides: plan.overrides,
      configCommitted: plan.config.committed,
      dependencies: plan.dependencies,
      scope: plan.scope,
    });
    // The session marker lets setup-only commands (cage suggest) refuse to run inside the cage.
    const graceMs = opts.haltGraceMs ?? CAGE_DEFAULT_HALT_GRACE_MS;
    yield* pendingSignals;
    onSpawn();
    const child = yield* startCaged(opts.command, s.cwd, { ...guard?.env, [CAGE_SESSION_ENV]: "1" }, { graceMs, interactive: opts.interactive, onTrapped: opts.onTrapped });
    // Journal the command and its descendants so a kill -9 on the wrapper can be cleaned up next time.
    yield* journal.refreshPids(child.pid);
    const every = Math.max(s.intervalMs, CAGE_JOURNAL_PID_REFRESH_MIN_MS);
    yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(every), journal.refreshPids(child.pid))));
    const contestLimit = resolveContestLimit(opts, plan);
    const watcher =
      s.watch && log
        ? yield* startCageWatch({
            plan,
            baseline: before,
            snapshotOptions: s.snap,
            intervalMs: s.intervalMs,
            log,
            bell: opts.bell,
            contestLimit: contestLimit > 0 ? contestLimit : CAGE_CONTEST_LIMIT,
            onHalt: contestLimit > 0 ? () => void Effect.runFork(child.terminate(graceMs)) : undefined,
          })
        : null;
    const proc = yield* child.done;
    // After a halt or a trapped signal, wait for the whole tree to be gone before the exit diff.
    yield* child.settled;
    const live = watcher ? yield* watcher.stop : null;
    TRAPPED_SIGNALS.forEach((sig) => process.on(sig, hold));
    return { proc, trappedSignal: child.trappedSignal, live, log, guarded: guard !== null, contestLimit };
  });
}

/**
 * Snapshot the protected set, run the command (restoring protected changes live unless `watch: false`),
 * diff once more at exit, and restore what is left. Bytes stay in memory and, for the kill -9 case, in a
 * hash-verified journal under the git dir (or the OS temp dir) that a clean shutdown removes; the session
 * log and the temporary hooks dir live in the OS temp dir, never in the repository. An interrupt ends the
 * command's tree and restores as a trapped SIGTERM does (owner decision, MSN-0468), without a report.
 */
export function runCageEffect(opts: CageRunOptions): Effect.Effect<CageReport, Refusal | FsError, ProcService | FsService | GitService> {
  return Effect.scoped(Effect.andThen(hostCageLock(opts.cwd ?? process.cwd()), cageSession(opts)));
}

/** The commit checked out, "" when there is none; a trusted host's git is not asked. */
const headOf = (root: string): Effect.Effect<string, never, GitService> =>
  trustedCageGit(root) ? Effect.succeed("") : Effect.map(cageGit(root, ["rev-parse", "--verify", "-q", "HEAD"]), (r) => r.stdout.trim());

/**
 * HEAD moved (a commit, pull, merge or switch): name the restored files that HEAD has in another version, and how to
 * look and take it. It never says that a version is fine: an agent can commit its own edit, and write
 * `refs/remotes/*` too, so nothing in the repository proves where a commit came from (MSN-0532, ADR-0048).
 */
function sayHeadMoved(root: string, from: string, changes: readonly CageResolvedChange[]): Effect.Effect<void, never, GitService | FsService> {
  return Effect.gen(function* () {
    const restored = changes.filter((c) => (c.outcome === "reverted" || c.outcome === "removed") && !/^(?:\.\.|\.git)\//.test(c.rel)).map((c) => `:(literal)${c.rel}`);
    if (restored.length === 0) return;
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a comparison that failed is said, not taken for "no difference"
    const found = yield* Effect.catch(Effect.scoped(headDiffers(root, from, restored)), () => Effect.succeed(null));
    if (!found) return void process.stderr.write("cage: HEAD moved during the session, and git could not compare it with the files the cage put back: look at them before you commit\n");
    const { gone, other } = found;
    if (other.length === 0) return;
    const shown = other.slice(0, 10), clean = shown.filter((f) => !/\p{Cc}/u.test(path.join(root, f))), // a path with control characters stays out of the commands
      take = clean.filter((f) => !gone.includes(f)), // a file that became a folder, or the reverse: git replaces the one with the other
      replaced = gone.filter((f) => take.some((t) => t.startsWith(`${f}/`) || f.startsWith(`${t}/`))),
      drop = clean.filter((f) => gone.includes(f) && !replaced.includes(f)), left = other.filter((f) => !clean.includes(f) && !replaced.includes(f)).length;
    const quoted = (files: string[]): string => files.map((f) => `'${f.replace(/'/g, "'\\''")}'`).join(" ");
    const git = `git -C ${quoted([root])} --literal-pathspecs`; // the names are the repository's, wherever the reader stands
    const lines = ["cage: HEAD moved during the session. In HEAD these files are not what the cage put back:", ...shown.map((f) => `  ${f.replace(/\p{Cc}/gu, "?")}${gone.includes(f) ? " (not in HEAD)" : ""}`), ...(other.length > shown.length ? [`  and ${String(other.length - shown.length)} more`] : [])];
    if (clean.length > 0) lines.push(`cage: see who changed them:  ${git} log --oneline ${from ? `${from.slice(0, 12)}..` : ""}HEAD -- ${quoted(clean)}`);
    if (take.length > 0) lines.push(`cage: if they came from your team, take them:  ${git} checkout HEAD -- ${quoted(take)}`);
    if (replaced.length > 0) lines.push(`cage: the checkout removes what they replace:  ${quoted(replaced.slice(0, 10)).replace(/\p{Cc}/gu, "?")}${replaced.length > 10 ? ` and ${String(replaced.length - 10)} more` : ""}`);
    if (drop.length > 0) lines.push(`cage: if your team deleted those not in HEAD, remove them:  rm -- ${quoted(drop.map((f) => path.join(root, f)))}`);
    if (left > 0) lines.push(`cage: these commands leave out ${String(left)} file(s): not listed above, or a path with control characters`);
    process.stderr.write(`${lines.join("\n")}\ncage: do not commit before that: the commit would undo it\n`);
  });
}

/**
 * The restored files that HEAD moved to another version, and those it deleted. git reads through an index of its own (the user's
 * can be damaged or hide files) and runs no filter, hook or monitor: the command can have edited it, and nothing is restored later. */
function headDiffers(root: string, from: string, restored: readonly string[]) {
  return Effect.gen(function* () {
    const indexFile = path.join(yield* (yield* FsService).mkdtempScoped("gantry-cage-head-"), "index");
    const named = yield* cageGit(root, ["config", "-z", "--name-only", "--get-regexp", "^filter\\."]); // exit 1: there is none
    const filters = named.stdout.split("\0").filter(Boolean).map((k) => k.slice(0, k.lastIndexOf(".")));
    if ((!named.ok && named.status !== 1) || filters.some((f) => f.includes("="))) return yield* Effect.fail("a filter that is not known, or that -c cannot name");
    const inert = ["core.fsmonitor=false", "core.hooksPath=/dev/null", ...[...new Set(filters)].flatMap((f) => [`${f}.clean=`, `${f}.process=`, `${f}.required=false`])].flatMap((c) => ["-c", c]);
    const git = (...args: string[]) => Effect.flatMap(Effect.flatMap(Effect.service(GitService), (g) => g.run(root, [...inert, ...args], { indexFile })), (r) => (r.ok ? Effect.succeed(r.stdout.split("\0").filter(Boolean)) : Effect.fail(r.stderr)));
    yield* git("read-tree", "--no-sparse-checkout", "HEAD");
    const listed = new Set(yield* git("ls-files", "-t", "-z", "--modified", "--others", "--", ...restored)); // "C name" differs, "? name" is not in HEAD
    const moved = from ? yield* git("diff-tree", "-r", "--name-only", "--no-renames", "-z", from, "HEAD", "--", ...restored) : [...listed].filter((l) => l.startsWith("C ")).map((l) => l.slice(2));
    return { gone: moved.filter((f) => listed.has(`? ${f}`)), other: moved.filter((f) => listed.has(`C ${f}`) || listed.has(`? ${f}`)).sort() };
  });
}

function cageSession(opts: CageRunOptions): Effect.Effect<CageReport, Refusal | FsError, ProcService | FsService | GitService | Scope.Scope> {
  return Effect.gen(function* () {
    const s = resolveSettings(opts, yield* resolveCageRoot(path.resolve(opts.cwd ?? process.cwd())));
    // A journal left by an interrupted session is recovered first: orphans killed, baseline restored,
    // journal cleared. A corrupt journal or a still-running session fails closed before anything spawns.
    const journalDir = yield* resolveCageJournalDirEffect(s.root);
    let spawned = false;
    const start = Effect.gen(function* () {
      const recovery = yield* recoverCageJournalEffect(s.root, journalDir, s.snap);
      if (recovery) (opts.onRecovery ?? defaultRecoveryNotice)(recovery);
      // Plan and baseline before spawning: an invalid manifest, .cage.yaml or override, a protected set over
      // the scan caps, or a revert-rule file over the per-file cap or the total budget, fails closed (exit 2)
      // and the command never runs; nothing is ever left detect-only.
      const plan = yield* buildCagePlanEffect(s.root, { overrides: opts.allowOverride, lockDeps: opts.lockDeps, allowOnly: opts.allowOnly, allowNew: opts.allowNew });
      const limits = { maxTargets: opts.maxTargets ?? CAGE_MAX_TARGETS, maxScanBytes: opts.maxScanBytes ?? CAGE_MAX_SCAN_BYTES };
      // A scope keeps one temporary index for the session, so each check only hashes what changed.
      if (plan.scope) yield* assertCageScopeGitRoot(s.root);
      const scopeIndex = plan.scope ? yield* cageScopeIndex(s.root) : undefined;
      const snap = { ...s.snap, scopeIndex };
      if (process.platform !== "win32" && (yield* listProcesses()) === null) process.stderr.write("cage: cannot list processes (no ps, no /proc): a child of the command can outlive the session and change files after it\n");
      const before = yield* takeCageSnapshotEffect(plan, { ...snap, limits });
      yield* before.scopeFailure; // a report-only baseline keeps no bytes, and must be whole all the same
      // A start that fails or is interrupted before the command ran changed nothing: drop the journal rather than have a
      // later run restore this baseline over edits made since.
      const journal = yield* Effect.acquireRelease(
        writeCageJournalEffect(journalDir, s.root, before, plan, { lockDeps: opts.lockDeps, allowOnly: opts.allowOnly, allowNew: opts.allowNew, reportOnly: s.reportOnly }),
        // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the failure of the start itself still fails the run; only the journal removal is best effort
        (j) => (spawned ? Effect.void : Effect.ignore(j.dispose)),
      );
      return { recovery, plan, snap, before, journal, head: yield* headOf(s.root) };
    });
    const { recovery, plan, snap, before, journal, head } = yield* startCageAlone(journalDir, start);
    // The journal goes when everything is restored; after a failed restore it holds the only copy of the old content.
    const settle = (live: CageWatchSummary | null) =>
      Effect.gen(function* () {
        const last = yield* finalChanges(plan, before, snap, s.reportOnly);
        const changes = mergeChanges(live, last);
        const unrestored = (c: CageResolvedChange): boolean => c.outcome === "revert_failed" || c.outcome === "detect_only";
        if (trustedCageGit(s.root) && changes.some(unrestored)) return yield* Effect.die(new Error("cage: required restore failed; host journal retained for recovery"));
        if (last.some(unrestored)) void (process.stderr.write(inTheWay(last, "cage: ", "\n")), journalLeft(journalDir, journal.startedAt));
        else yield* journal.dispose;
        return changes;
      });
    yield* Effect.addFinalizer(() => Effect.sync(() => TRAPPED_SIGNALS.forEach((sig) => process.off(sig, hold))));
    const session = yield* Effect.scoped(runSession(opts, { ...s, snap }, plan, before, journal, () => void (spawned = true))).pipe(
      // eslint-disable-next-line no-restricted-syntax -- refusal-ok: an interrupted session restores as a trapped signal does; a failed restore keeps the journal for recovery
      Effect.onInterrupt(() => (spawned ? Effect.ignore(settle(null)) : Effect.void)),
    );
    const changes = yield* Effect.onError(settle(session.live), () => Effect.sync(() => journalLeft(journalDir, journal.startedAt, s.reportOnly)));
    if (head !== (yield* headOf(s.root))) yield* sayHeadMoved(s.root, head, changes);
    const { proc, trappedSignal, live, log, guarded, contestLimit } = session;

    return buildCageReport({
      command: opts.command[0] ?? "",
      commandExitCode: proc.code,
      commandSignal: proc.signal,
      trappedSignal,
      runtimeError: proc.spawnError,
      recovery,
      root: s.root,
      reportOnly: s.reportOnly,
      maxFileBytes: s.snap.maxFileBytes,
      protectedFiles: before.entries.size,
      manifestZones: plan.manifestZoneCount,
      cageConfig: plan.config,
      dependencies: plan.dependencies,
      scope: plan.scope,
      overrides: plan.overrides,
      changes,
      watch: {
        enabled: s.watch,
        interval_ms: s.watch ? s.intervalMs : null,
        live_restores: live?.liveRestores ?? 0,
        contested: live?.contested ?? [],
        contest_limit: contestLimit,
        halt: live?.halt ? { path: live.halt.path, rule: live.halt.rule, live_restores: live.halt.liveRestores } : null,
        session_log: log?.path ?? null,
      },
      pushGuard: { enabled: guarded, refused_pushes: countRefusedPushes(log) },
      signalExitCode,
    });
  });
}
