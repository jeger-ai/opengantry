import { errorMessage } from "#core/user-error.js";
import { Cause, Effect, Fiber, type Scope } from "effect";
import crypto from "node:crypto";
import os from "node:os";
import path from "node:path";
import { nowIso } from "#core/clock.js";
import { FsService, type FsError } from "#git/services.js";
import { resolveCageChangesEffect, type CageResolvedChange } from "./cage-revert.js";
import type { CagePlan, CageRuleId } from "./cage-rules.js";
import type { CageScopeIo } from "./cage-scope.js";
import type { CageDecisionStep } from "./cage-watch-decisions.js";
import {
  diffCageSnapshotsEffect,
  takeCageSnapshotEffect,
  type CageChange,
  type CageSnapshot,
  type CageSnapshotOptions,
} from "./cage-snapshot.js";

/** Default live-check interval while the caged command runs. */
export const CAGE_DEFAULT_WATCH_INTERVAL_MS = 1000;
/** Default live restores of one path before cage halts the command (or, with the halt off, stops fighting it). */
export const CAGE_CONTEST_LIMIT = 3;

const BELL = "\x07";

/** Append-only session event log in the OS temp dir: one JSON object per line, never file bodies. */
export interface CageSessionLog {
  path: string;
  append(event: Record<string, unknown>): Effect.Effect<void, FsError, FsService>;
}

/** Append `line` (0600, never through a symlink), opening and closing the file as appendFileSync did. */
function appendLine(file: string, line: string): Effect.Effect<void, FsError, FsService> {
  return Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* (yield* FsService).openAppendScoped(file, { mode: 0o600 });
      const data = Buffer.from(line);
      for (let offset = 0; offset < data.length; ) offset += yield* handle.write(data, offset);
    }),
  );
}

export function openCageSessionLogEffect(dir = os.tmpdir()): Effect.Effect<CageSessionLog, FsError, FsService> {
  const file = path.join(dir, `gantry-cage-${String(process.pid)}-${crypto.randomBytes(4).toString("hex")}.log`);
  return Effect.as(appendLine(file, ""), {
    path: file,
    append: (event) => Effect.flatMap(nowIso, (at) => appendLine(file, `${JSON.stringify({ at, ...event })}\n`)),
  });
}

const warned = new WeakSet<CageSessionLog>();
const warnOnStderr = (line: string): void => void process.stderr.write(`\r\n${line}\r\n`);

/** A step that failed or died is logged as `watch_error`, the first one also said, and the watch goes on. */
export function logWatchError(log: CageSessionLog, step: CageDecisionStep<void>, say = warnOnStderr): Effect.Effect<void, never, CageScopeIo> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: one failed tick or answer is logged and the watch goes on, as the catch was
  return Effect.catchCause(step, (cause) => {
    const err = Cause.squash(cause);
    if (!warned.has(log)) say(`cage: a check failed, so changes may stay unrestored until one works: ${errorMessage(err)} (later failures only in ${log.path})`);
    warned.add(log);
    // eslint-disable-next-line no-restricted-syntax -- refusal-ok: a log that cannot take the error line leaves nothing else to tell
    return Effect.ignore(log.append({ event: "watch_error", message: errorMessage(err) }));
  });
}

/** The path that tripped the contest limit and halted the command. */
export interface CageHaltInfo {
  path: string;
  rule: CageRuleId;
  liveRestores: number;
}

export interface CageWatchSummary {
  liveRestores: number;
  contested: string[];
  halt: CageHaltInfo | null;
  /** Live-resolved revert-rule changes, by path; the exit report merges these with the final diff. */
  restored: Map<string, CageResolvedChange>;
}

export interface CageWatcher {
  /** Stop the tick fiber (a tick in progress finishes first) and summarize. */
  stop: Effect.Effect<CageWatchSummary>;
}

export interface CageWatchInput {
  plan: CagePlan;
  baseline: CageSnapshot;
  snapshotOptions: CageSnapshotOptions;
  intervalMs: number;
  log: CageSessionLog;
  /** Live restores of one path before it is contested (or, with `onHalt`, before the command is halted). */
  contestLimit: number;
  /** Kill switch: when set, the first path rewritten past the limit is restored once more and this is called once. */
  onHalt?: (info: CageHaltInfo) => void;
  bell?: () => void;
}

interface WatchState {
  restoresByPath: Map<string, number>;
  contested: Set<string>;
  unrestorable: Set<string>;
  restored: Map<string, CageResolvedChange>;
  liveRestores: number;
  halt: CageHaltInfo | null;
}

/** Log one event and ring the bell. A log that cannot be written must not stop a restore, a count or the halt. */
function noteEvent(log: CageSessionLog, bell: () => void, event: Record<string, unknown>): Effect.Effect<void, never, FsService> {
  // eslint-disable-next-line no-restricted-syntax -- refusal-ok: the report still names every restore; only the live log misses the line, and stderr says so
  return Effect.andThen(Effect.catch(log.append(event), (e) => Effect.sync(() => void process.stderr.write(`cage: cannot write the session log (${e.message}): ${String(event.event)} ${String(event.path)}\n`))), Effect.sync(bell));
}

function handleLiveChange(change: CageResolvedChange, state: WatchState, log: CageSessionLog, bell: () => void): Effect.Effect<void, never, FsService> {
  const base = { path: change.rel, kind: change.kind, rule: change.rule };
  if (change.outcome === "reverted" || change.outcome === "removed") {
    state.liveRestores += 1;
    state.restored.set(change.abs, change);
    return noteEvent(log, bell, { event: "restored", ...base, outcome: change.outcome });
  }
  if (state.unrestorable.has(change.abs)) return Effect.void;
  state.unrestorable.add(change.abs);
  return noteEvent(log, bell, { event: change.outcome, ...base, error_code: change.errorCode });
}

/** Whether a changed path is restored this tick; past the limit it either trips the halt or is contested. */
function shouldRestore(c: CageChange, input: CageWatchInput, state: WatchState, bell: () => void): Effect.Effect<boolean, never, FsService> {
  if (c.mode !== "revert" || state.contested.has(c.abs)) return Effect.succeed(false);
  const count = state.restoresByPath.get(c.abs) ?? 0;
  if (count < input.contestLimit) return Effect.succeed(true);
  if (input.onHalt) {
    // Keep restoring until the command is dead; the halt itself fires once, after this tick's restore.
    state.halt ??= { path: c.rel, rule: c.rule, liveRestores: count };
    return Effect.succeed(true);
  }
  state.contested.add(c.abs);
  return Effect.as(noteEvent(input.log, bell, { event: "contested", path: c.rel, rule: c.rule, live_restores: count }), false);
}

function tick(input: CageWatchInput, state: WatchState, bell: () => void): CageDecisionStep<void> {
  return Effect.gen(function* () {
    const current = yield* takeCageSnapshotEffect(input.plan, { ...input.snapshotOptions, keepBytes: false });
    const halted = state.halt !== null;
    const pending = yield* Effect.filter(yield* diffCageSnapshotsEffect(input.baseline, current), (c) => shouldRestore(c, input, state, bell));
    for (const change of yield* resolveCageChangesEffect(pending, { reportOnly: false })) {
      if (change.outcome === "reverted" || change.outcome === "removed") {
        state.restoresByPath.set(change.abs, (state.restoresByPath.get(change.abs) ?? 0) + 1);
      }
      yield* handleLiveChange(change, state, input.log, bell);
    }
    if (state.halt && !halted) {
      yield* noteEvent(input.log, bell, { event: "halt", path: state.halt.path, rule: state.halt.rule, live_restores: state.halt.liveRestores });
      input.onHalt?.(state.halt);
    }
    yield* current.scopeFailure;
  });
}

/**
 * Re-snapshot the protected set on an interval while the command runs and restore revert-rule changes
 * from the baseline bytes. Lockfiles stay report-only and are left for the exit report. A path restored
 * `contestLimit` times and rewritten again trips `onHalt` (the command is terminated) or, without a
 * halt, is marked contested and restored only at exit.
 */
export function startCageWatch(input: CageWatchInput): Effect.Effect<CageWatcher, never, CageScopeIo | Scope.Scope> {
  return Effect.gen(function* () {
    const bell = input.bell ?? (() => process.stderr.write(BELL));
    const state: WatchState = {
      restoresByPath: new Map(),
      contested: new Set(),
      unrestorable: new Set(),
      restored: new Map(),
      liveRestores: 0,
      halt: null,
    };
    // A tick is never cut short: stopping the watcher waits for the restore in progress.
    const step = Effect.uninterruptible(logWatchError(input.log, tick(input, state, bell)));
    const fiber = yield* Effect.forkScoped(Effect.forever(Effect.andThen(Effect.sleep(input.intervalMs), step)));
    const rel = (abs: string): string => state.restored.get(abs)?.rel ?? path.relative(input.plan.root, abs).split(path.sep).join("/");
    return {
      stop: Effect.map(Fiber.interrupt(fiber), () => ({
        liveRestores: state.liveRestores,
        contested: [...state.contested].map(rel).sort(),
        halt: state.halt,
        restored: state.restored,
      })),
    };
  });
}
